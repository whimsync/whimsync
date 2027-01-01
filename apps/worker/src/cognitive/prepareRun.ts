import type { DreamingConfig } from "@whimsync/core";
import { buildExtractionUnits } from "./contextPrep";
import { type DreamChunk, filterChunks, type NoiseGateDeps } from "./noiseGate";
import {
  type Analysis,
  type EntryContext,
  type Summarize,
  summarizeIngestion,
} from "./sourceAnalysis";

export function joinSummaryParts(parts: string[]): string {
  const perItem = Math.max(1, Math.floor(6000 / Math.max(1, parts.length)));
  return parts.map((p) => p.slice(0, perItem)).join("\n\n");
}

/**
 * Resolves the rolling inline baseline without dropping older pre-rolling summaries.
 * Legacy sources stored every ingestion summary concatenated in `sources.summary`;
 * rolling sources store only the latest inline summary plus independent file summaries.
 */
export function resolvePreviousInlineSummary(
  history: { type: string; summary: string | null }[],
  sourceSummary: string | null | undefined,
): { previousSummary: string; isLegacy: boolean } {
  const inlineSummaries = history
    .filter((h) => h.type === "inline_text" && h.summary)
    .map((h) => h.summary as string);
  if (inlineSummaries.length === 0) {
    return { previousSummary: "", isLegacy: false };
  }
  if (inlineSummaries.length === 1) {
    return {
      previousSummary: (inlineSummaries[0] ?? "").slice(0, 3500),
      isLegacy: false,
    };
  }
  const fileSummaries = history
    .filter((h) => h.type !== "inline_text" && h.summary)
    .map((h) => h.summary as string);
  if (sourceSummary) {
    // Prefer the inline summary currently reflected in `sources.summary` so a
    // newer cumulative summary saved onto an older retried row is never lost.
    for (let i = inlineSummaries.length - 1; i >= 0; i--) {
      const candidate = inlineSummaries[i] as string;
      if (sourceSummary === joinSummaryParts([candidate, ...fileSummaries])) {
        return {
          previousSummary: candidate.slice(0, 3500),
          isLegacy: false,
        };
      }
    }
  }
  const allSummaries = history
    .filter((h) => h.summary)
    .map((h) => h.summary as string);
  const isLegacy =
    Boolean(sourceSummary) && sourceSummary === joinSummaryParts(allSummaries);
  if (!isLegacy) {
    return {
      previousSummary: (inlineSummaries.at(-1) ?? "").slice(0, 3500),
      isLegacy: false,
    };
  }
  const combined = inlineSummaries.join("\n\n");
  if (combined.length <= 3500) {
    return { previousSummary: combined, isLegacy: true };
  }
  const perItem = Math.max(
    1,
    Math.floor(
      (3500 - 2 * (inlineSummaries.length - 1)) / inlineSummaries.length,
    ),
  );
  return {
    previousSummary: inlineSummaries
      .map((s) => s.slice(0, perItem))
      .join("\n\n")
      .slice(0, 3500),
    isLegacy: true,
  };
}

export async function prepareRun(
  input: {
    chunks: DreamChunk[];
    previousSummary?: string | null;
    cached?: Map<string, EntryContext>;
    inlineIds?: Set<string>;
    save?: (updates: Map<string, EntryContext>) => Promise<void>;
  },
  config: DreamingConfig,
  deps: NoiseGateDeps & { summarize?: Summarize },
) {
  const started = performance.now();
  const analysis: Analysis = {
    summaries: new Map(),
    usage: [],
    failedIngestions: 0,
    preparationMs: 0,
  };
  const groups = new Map<string, DreamChunk[]>();
  for (const c of [...input.chunks].sort((a, b) => a.index - b.index)) {
    const id = c.ingestionId ?? "input";
    const group = groups.get(id) ?? [];
    group.push({ ...c });
    groups.set(id, group);
  }
  let prior = (input.previousSummary ?? "").slice(0, 3500);
  const hasPriorBaseline = Boolean(prior);
  for (const [id, group] of groups) {
    if (!config.summary.enabled) break;
    const inline = input.inlineIds?.has(id) ?? id === "input";
    const cached = input.cached?.get(id);
    const context =
      cached ??
      (await summarizeIngestion(
        group.map((c) => c.text).join("\n\n"),
        config.summary,
        analysis,
        deps.summarize,
        inline && prior ? prior : undefined,
      ));
    if (context && !cached) analysis.summaries.set(id, context);
    if (inline) {
      const summary = context?.summary ?? prior;
      if (summary)
        for (const c of group)
          c.context = { ...context, summary, inline: true };
      if (context?.summary && (!cached || !hasPriorBaseline))
        prior = context.summary.slice(0, 3500);
    } else if (context?.summary) {
      for (const c of group) c.context = { ...context };
    }
  }
  if (analysis.summaries.size) await input.save?.(analysis.summaries);
  analysis.preparationMs = Math.round(performance.now() - started);
  // Jev is the only gate. Keep inline turns together, isolate unrelated files.
  const batches: DreamChunk[][] = [];
  let conversation: DreamChunk[] = [];
  for (const [id, group] of groups) {
    if (!(input.inlineIds?.has(id) ?? id === "input")) {
      batches.push(group);
      conversation = [];
    } else {
      if (!conversation.length) batches.push(conversation);
      conversation.push(...group);
    }
  }
  const filter = {
    decisions: [],
    errors: [],
    usage: [],
    latencyMs: 0,
  } as Awaited<ReturnType<typeof filterChunks>>;
  const units: ReturnType<typeof buildExtractionUnits> = [];
  for (const chunks of batches) {
    const result = await filterChunks({ chunks }, config.filter, deps);
    filter.decisions.push(...result.decisions);
    filter.errors.push(...result.errors);
    filter.usage.push(...result.usage);
    filter.latencyMs += result.latencyMs;
    units.push(
      ...buildExtractionUnits(
        { chunks, decisions: result.decisions },
        config.context,
      ),
    );
  }
  const kept = new Set(
    filter.decisions.filter((d) => d.kept).map((d) => d.chunkId),
  );
  const ingestions = Array.from(groups, ([ingestionId, entries]) => ({
    ingestionId,
    contentType: entries[0]?.context?.contentType ?? "unknown",
    chunks: entries.length,
    filtered: entries.filter((c) => !kept.has(c.id)).length,
  }));
  return { analysis, filter, units, ingestions };
}
