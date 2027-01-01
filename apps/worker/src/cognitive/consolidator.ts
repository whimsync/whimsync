import type {
  CandidateClaim,
  CognitiveExtractionResult,
  DreamingConfig,
  DroppedClaim,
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
  /** The dropped claims whose ingestion is known. */
  dropped?: DroppedClaim[];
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
      unresolved: 0,
    },
  };
}
export type IngestionStats = ReturnType<typeof ingestionStats>;

function resolveClaims(
  claims: CognitiveExtractionResult["claims"],
  chunks: DreamChunk[],
) {
  const match = evidenceMatcher(chunks);
  return claims.map((claim) => ({
    claim,
    citations: claim.evidence.map((ev) => {
      const hit = match(ev.chunkIndex, ev.excerpt);
      const chunk = hit?.chunk;
      const start = hit ? (hit.chunk.offset ?? 0) + hit.start : null;
      const resolved: ResolvedEvidence = {
        claimTempId: claim.tempId,
        excerpt: hit ? hit.chunk.text.slice(hit.start, hit.end) : ev.excerpt,
        chunkId: chunk?.chunkId ?? chunk?.id ?? null,
        startOffset: start,
        endOffset: hit ? (hit.chunk.offset ?? 0) + hit.end : null,
      };
      return {
        resolved,
        chunk: chunk ?? chunks.find((c) => c.index === ev.chunkIndex),
        method: hit?.method ?? ("unresolved" as const),
      };
    }),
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

export function groundedResult(
  result: CognitiveExtractionResult,
  chunks: DreamChunk[],
) {
  const seen = new Set<string>();
  const ids = new Set<string>();
  const all = new Set(result.claims.map((c) => c.tempId));
  if (all.size !== result.claims.length) throw Error("Duplicate claim tempId");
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
  const claims: CognitiveExtractionResult["claims"] = [];
  const dropped: DroppedClaim[] = [];
  const evidence: ResolvedEvidence[] = [];
  for (const { claim, citations } of resolveClaims(result.claims, chunks)) {
    const valid = citations.filter((e) => e.resolved.chunkId);
    // Assign a cross-turn claim once, to its first resolved span. Count each
    // excerpt against its own span. Never guess between unrelated ingestions.
    const chunk = valid[0]?.chunk ?? citations[0]?.chunk;
    const row = bucket(chunk ?? single);
    const drop = (reason: DroppedClaim["reason"]) => {
      const ingestionId = (chunk ?? single)?.ingestionId;
      if (!ingestionId) return;
      dropped.push({
        content: claim.content,
        kind: claim.kind,
        reason,
        ingestionId,
        spanId:
          (chunk ?? (chunks.length === 1 ? single : undefined))?.id ?? null,
      });
    };
    row.proposedClaims++;
    for (const e of citations) bucket(e.chunk ?? single).evidence[e.method]++;
    const key = claim.content.trim().replace(/\s+/g, " ");
    if (!key) {
      row.emptyClaims++;
      continue;
    }
    if (!valid.length) {
      row.unsupportedClaims++;
      drop("unsupported");
      continue;
    }
    if (seen.has(key)) {
      row.duplicateClaims++;
      drop("duplicate");
      continue;
    }
    seen.add(key);
    ids.add(claim.tempId);
    row.acceptedClaims++;
    claims.push({
      ...claim,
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
    dropped,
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
      mutations: result.mutations.filter((m) =>
        m.action === "update"
          ? !!m.replacementTempId && ids.has(m.replacementTempId)
          : claims.length === result.claims.length && !m.replacementTempId,
      ),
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
    const result = await extract(episodeText, candidates, {
      provider: config.consolidation.provider,
      reasoning: config.consolidation.reasoning,
      model: config.consolidation.model,
      temperature: config.consolidation.temperature,
      maxOutputTokens: config.consolidation.maxOutputTokens,
      sourceContexts: unit.chunks.flatMap((c) =>
        c.context ? [{ index: c.index, ...c.context }] : [],
      ),
      prevContext: unit.prevContext?.text ?? null,
      now: deps.now ?? new Date(),
      onUsage: (u) => {
        usage = u;
      },
    });
    const grounded = groundedResult(result, unit.chunks);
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
