import type {
  CandidateClaim,
  CognitiveExtractionResult,
  DreamingConfig,
  ModelUsage,
} from "@whimsync/core";
import {
  type ExtractionOptions,
  executeStructuredExtraction,
} from "../services/llmService";
import { type ExtractionUnit, unitRawText, unitText } from "./contextPrep";
import { evidenceMatcher } from "./evidenceMatcher";
import type { DreamChunk, FilterResult, NoiseGateDeps } from "./noiseGate";
import { prepareRun } from "./prepareRun";
import type { Analysis, Summarize } from "./sourceAnalysis";

/**
 * Stage 4 orchestration: filter (4a) -> context prep (4b) -> prior-claim
 * retrieval (4c) -> one structured LLM call per extraction unit (4d).
 *
 * Pure apart from the injected `retrieve` and model calls: the consolidation
 * consumer passes a Postgres retriever, whimsync-evals an in-memory one.
 * Persistence (pending_review + atomic mutation commit) happens after this.
 */

export interface ResolvedEvidence {
  claimTempId: string;
  excerpt: string;
  /** Chunk containing the excerpt, or null when it is not verbatim in any unit chunk. */
  // Offsets index that chunk row's text (`DreamChunk.offset` applied)
  chunkId: string | null;
  startOffset: number | null;
  endOffset: number | null;
}

export interface UnitOutcome {
  unit: ExtractionUnit;
  candidates: CandidateClaim[];
  result: CognitiveExtractionResult | null;
  evidence: ResolvedEvidence[];
  usage: ModelUsage | null;
  latencyMs: number;
  diagnostics?: IngestionStats[];
  droppedClaims?: number;
  error?: string;
}

export interface DreamOutcome {
  analysis: Analysis;
  filter: FilterResult;
  units: UnitOutcome[];
  latencyMs: number;
}

export type CandidateRetriever = (
  unit: ExtractionUnit,
  queryText: string,
) => Promise<CandidateClaim[]>;

export type Extract = (
  text: string,
  candidates: CandidateClaim[],
  options: ExtractionOptions,
) => Promise<CognitiveExtractionResult>;

export interface DreamDeps extends NoiseGateDeps {
  summarize?: Summarize;
  retrieve: CandidateRetriever;
  extract?: Extract;
  now?: Date;
  /**
   * Units run concurrently up to this limit (default 1: sequential, so a
   * unit's candidates can include claims committed by an earlier unit when
   * the retriever reads live state).
   */
  concurrency?: number;
}

export function ingestionStats(ingestionId: string, contentType?: string) {
  return {
    ingestionId,
    contentType: contentType ?? "unknown",
    proposedClaims: 0,
    acceptedClaims: 0,
    duplicateClaims: 0,
    unsupportedClaims: 0,
    emptyClaims: 0,
    evidence: {
      exact: 0,
      whitespaceNormalized: 0,
      markdownNormalized: 0,
      chunkFallback: 0,
      unresolved: 0,
    },
  };
}
export type IngestionStats = ReturnType<typeof ingestionStats>;

const ELLIPSIS_RE = /\s*(?:\.\.\.|…)\s*/;
const MIN_ELLIPSIS_SEGMENT_CHARS = 12;
const MAX_ELLIPSIS_SEGMENTS = 6;

function resolveExcerpt(
  match: ReturnType<typeof evidenceMatcher>,
  chunks: DreamChunk[],
  claimTempId: string,
  ev: { chunkIndex: number; excerpt: string },
) {
  const direct = match(ev.chunkIndex, ev.excerpt);
  if (direct || !ELLIPSIS_RE.test(ev.excerpt)) {
    const chunk = direct?.chunk;
    const start = direct ? (direct.chunk.offset ?? 0) + direct.start : null;
    return [
      {
        resolved: {
          claimTempId,
          excerpt: direct
            ? direct.chunk.text.slice(direct.start, direct.end)
            : ev.excerpt,
          chunkId: chunk?.chunkId ?? chunk?.id ?? null,
          startOffset: start,
          endOffset: direct ? (direct.chunk.offset ?? 0) + direct.end : null,
        } satisfies ResolvedEvidence,
        chunk: chunk ?? chunks.find((c) => c.index === ev.chunkIndex),
        method: direct?.method ?? ("unresolved" as const),
      },
    ];
  }
  // Models sometimes shorten multi-sentence verbatim quotes with `...`.
  // Recover only when every non-empty segment meets the minimum length and matches uniquely.
  const parts = ev.excerpt
    .split(ELLIPSIS_RE)
    .map((p) => p.trim())
    .filter(Boolean);
  if (
    parts.length >= 2 &&
    parts.length <= MAX_ELLIPSIS_SEGMENTS &&
    parts.every((p) => p.length >= MIN_ELLIPSIS_SEGMENT_CHARS)
  ) {
    const recovered = parts.flatMap((part) => {
      const hit = match(ev.chunkIndex, part);
      if (!hit) return [];
      const start = (hit.chunk.offset ?? 0) + hit.start;
      return [
        {
          resolved: {
            claimTempId,
            excerpt: hit.chunk.text.slice(hit.start, hit.end),
            chunkId: hit.chunk.chunkId ?? hit.chunk.id,
            startOffset: start,
            endOffset: (hit.chunk.offset ?? 0) + hit.end,
          } satisfies ResolvedEvidence,
          chunk: hit.chunk,
          method: hit.method,
        },
      ];
    });
    if (recovered.length === parts.length) return recovered;
  }
  return [
    {
      resolved: {
        claimTempId,
        excerpt: ev.excerpt,
        chunkId: null,
        startOffset: null,
        endOffset: null,
      } satisfies ResolvedEvidence,
      chunk: chunks.find((c) => c.index === ev.chunkIndex),
      method: "unresolved" as const,
    },
  ];
}

function resolveClaims(
  claims: CognitiveExtractionResult["claims"],
  chunks: DreamChunk[],
) {
  const match = evidenceMatcher(chunks);
  return claims.map((claim) => ({
    claim,
    citations: claim.evidence.flatMap((ev) =>
      resolveExcerpt(match, chunks, claim.tempId, ev),
    ),
  }));
}

export function resolveEvidence(
  claims: CognitiveExtractionResult["claims"],
  chunks: DreamChunk[],
): ResolvedEvidence[] {
  return resolveClaims(claims, chunks).flatMap((c) =>
    c.citations.map((e) => e.resolved),
  );
}

/**
 * Clears `occurredAt` when the model echoes `processing_time`'s calendar date
 * for content whose text, summary, and read-only previous context never mention that year.
 */
function sanitizeOccurredAt(
  occurredAt: string | null,
  now: Date | undefined,
  dateSourceText: string,
): string | null {
  if (!occurredAt || !now) return occurredAt;
  const isoDay = now.toISOString().slice(0, 10);
  const year = isoDay.slice(0, 4);
  if (occurredAt.slice(0, 10) !== isoDay) return occurredAt;
  if (dateSourceText.includes(year)) return occurredAt;
  return null;
}

export function groundedResult(
  result: CognitiveExtractionResult,
  chunks: DreamChunk[],
  now?: Date,
  prevContext?: string | null,
) {
  const seen = new Set<string>();
  const ids = new Set<string>();
  const all = new Set(result.claims.map((c) => c.tempId));
  if (all.size !== result.claims.length) throw Error("Duplicate claim tempId");
  const dateSourceText = [
    ...chunks.map((c) => `${c.text}\n${c.context?.summary ?? ""}`),
    prevContext ?? "",
  ].join("\n");
  const stats = new Map<string, IngestionStats>();
  const single =
    new Set(chunks.map((c) => c.ingestionId)).size === 1
      ? chunks[0]
      : undefined;
  function bucket(chunk?: DreamChunk) {
    const id = chunk?.ingestionId ?? "unattributed";
    const row =
      stats.get(id) ?? ingestionStats(id, chunk?.context?.contentType);
    stats.set(id, row);
    return row;
  }
  const byIndex = new Map(chunks.map((c) => [c.index, c]));
  const claims: CognitiveExtractionResult["claims"] = [];
  const evidence: ResolvedEvidence[] = [];
  for (const { claim, citations } of resolveClaims(result.claims, chunks)) {
    const resolved = citations.filter((e) => e.resolved.chunkId);
    // Option B hybrid fallback: when no excerpt matched verbatim (e.g. slight
    // paraphrase or pronoun shift), preserve the claim and link it to the real
    // in-unit chunk (null offsets) rather than silently dropping it. Reject
    // fabricated ellipsis splices and chunkIndex values absent from `passages`.
    const fallback = resolved.length
      ? []
      : claim.evidence.flatMap((ev) => {
          const excerpt = ev.excerpt.trim();
          const chunk = byIndex.get(ev.chunkIndex);
          if (!chunk || !excerpt || ELLIPSIS_RE.test(excerpt)) return [];
          return [
            {
              resolved: {
                claimTempId: claim.tempId,
                excerpt,
                chunkId: chunk.chunkId ?? chunk.id,
                startOffset: null,
                endOffset: null,
              } satisfies ResolvedEvidence,
              chunk,
              method: "chunkFallback" as const,
            },
          ];
        });
    const valid = resolved.length ? resolved : fallback;
    // Assign a cross-turn claim once, to its first resolved span. Count each
    // excerpt against its own span. Never guess between unrelated ingestions.
    const row = bucket(valid[0]?.chunk ?? citations[0]?.chunk ?? single);
    row.proposedClaims++;
    const counted = fallback.length ? fallback : citations;
    for (const e of counted) bucket(e.chunk ?? single).evidence[e.method]++;
    const key = claim.content.trim().replace(/\s+/g, " ");
    if (!key) {
      row.emptyClaims++;
      continue;
    }
    if (!valid.length) {
      row.unsupportedClaims++;
      continue;
    }
    if (seen.has(key)) {
      row.duplicateClaims++;
      continue;
    }
    seen.add(key);
    ids.add(claim.tempId);
    row.acceptedClaims++;
    claims.push({
      ...claim,
      occurredAt: sanitizeOccurredAt(claim.occurredAt, now, dateSourceText),
      evidence: valid.map((e) => ({
        chunkIndex: e.chunk?.index ?? 0,
        excerpt: e.resolved.excerpt,
      })),
    });
    evidence.push(...valid.map((e) => e.resolved));
  }
  return {
    diagnostics: [...stats.values()],
    evidence,
    result: {
      claims,
      memoryRelationships: result.memoryRelationships.filter(
        (r) =>
          ids.has(r.sourceTempId) &&
          (!all.has(r.targetIdOrTempId) || ids.has(r.targetIdOrTempId)),
      ),
      entityRelationships: result.entityRelationships.filter((r) =>
        ids.has(r.sourceTempId),
      ),
      mutations: result.mutations.filter((m) => {
        if (m.action !== "update") {
          console.warn(
            `[Consolidator] Dropping non-update mutation (${m.action}) targeting ${m.targetClaimId}.`,
          );
          return false;
        }
        return !!m.replacementTempId && ids.has(m.replacementTempId);
      }),
    },
  };
}

export async function consolidateUnit(
  unit: ExtractionUnit,
  config: DreamingConfig,
  deps: DreamDeps,
): Promise<UnitOutcome> {
  const start = performance.now();
  const episodeText = unitText(unit);
  const queryText = unitRawText(unit);
  let candidates: CandidateClaim[] = [];
  let usage: ModelUsage | null = null;
  try {
    candidates =
      config.retrieval.topK === 0 ? [] : await deps.retrieve(unit, queryText);
    const extract = deps.extract ?? executeStructuredExtraction;
    const now = deps.now ?? new Date();
    const result = await extract(episodeText, candidates, {
      provider: config.consolidation.provider,
      reasoning: config.consolidation.reasoning,
      thinkingBudget: config.consolidation.thinkingBudget,
      model: config.consolidation.model,
      temperature: config.consolidation.temperature,
      maxOutputTokens: config.consolidation.maxOutputTokens,
      sourceContexts: unit.chunks.flatMap((c) =>
        c.context ? [{ index: c.index, ...c.context }] : [],
      ),
      prevContext: unit.prevContext?.text ?? null,
      now,
      onUsage: (u) => {
        usage = u;
      },
    });
    const grounded = groundedResult(
      result,
      unit.chunks,
      now,
      unit.prevContext?.text,
    );
    return {
      unit,
      candidates,
      droppedClaims: result.claims.length - grounded.result.claims.length,
      ...grounded,
      usage,
      latencyMs: performance.now() - start,
    };
  } catch (err) {
    return {
      unit,
      candidates,
      result: null,
      evidence: [],
      usage,
      latencyMs: performance.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runDreamPipeline(
  input: Parameters<typeof prepareRun>[0],
  config: DreamingConfig,
  deps: DreamDeps,
): Promise<DreamOutcome> {
  const start = performance.now();
  const { units, analysis, filter } = await prepareRun(input, config, deps);

  const outcomes: UnitOutcome[] = new Array(units.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, deps.concurrency ?? 1), units.length) },
    async () => {
      while (next < units.length) {
        const i = next++;
        outcomes[i] = await consolidateUnit(
          units[i] as ExtractionUnit,
          config,
          deps,
        );
      }
    },
  );
  await Promise.all(workers);

  return {
    analysis,
    filter,
    units: outcomes,
    latencyMs: performance.now() - start,
  };
}
