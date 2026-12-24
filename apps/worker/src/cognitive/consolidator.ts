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
import {
  buildExtractionUnits,
  type ExtractionUnit,
  unitRawText,
  unitText,
} from "./contextPrep";
import {
  type DreamChunk,
  type FilterResult,
  filterChunks,
  type NoiseGateDeps,
} from "./noiseGate";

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
  error?: string;
}

export interface DreamOutcome {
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

/**
 * Locates each claim's verbatim excerpt inside its declared chunk.
 * If missing there, auto-repairs only when exactly one chunk in the unit holds
 * an exact match; missing or ambiguous excerpts remain unresolved (`chunkId: null`).
 */
export function resolveEvidence(
  claims: CognitiveExtractionResult["claims"],
  chunks: DreamChunk[],
): ResolvedEvidence[] {
  const byIndex = new Map<number, DreamChunk>(chunks.map((c) => [c.index, c]));
  const out: ResolvedEvidence[] = [];

  for (const claim of claims) {
    for (const ev of claim.evidence) {
      const find = (c: DreamChunk) =>
        ev.excerpt ? c.text.indexOf(ev.excerpt) : -1;
      const declared = byIndex.get(ev.chunkIndex);
      const declaredFound = declared ? find(declared) : -1;

      let chunk: DreamChunk | null = null;
      let found = -1;
      if (declared && declaredFound !== -1) {
        chunk = declared;
        found = declaredFound;
      } else if (ev.excerpt) {
        const matches = chunks.filter((c) => find(c) !== -1);
        if (matches.length === 1) {
          chunk = matches[0] as DreamChunk;
          found = find(chunk);
        }
      }

      const start = chunk && found !== -1 ? found + (chunk.offset ?? 0) : null;
      out.push({
        claimTempId: claim.tempId,
        excerpt: ev.excerpt,
        chunkId: chunk ? (chunk.chunkId ?? chunk.id) : null,
        startOffset: start,
        endOffset: start === null ? null : start + ev.excerpt.length,
      });
    }
  }
  return out;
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
      model: config.consolidation.model,
      temperature: config.consolidation.temperature,
      maxOutputTokens: config.consolidation.maxOutputTokens,
      promptVariant: config.consolidation.promptVariant,
      prevContext: unit.prevContext?.text ?? null,
      now: deps.now ?? new Date(),
      onUsage: (u) => {
        usage = u;
      },
    });
    return {
      unit,
      candidates,
      result,
      evidence: resolveEvidence(result.claims, unit.chunks),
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
  input: { chunks: DreamChunk[] },
  config: DreamingConfig,
  deps: DreamDeps,
): Promise<DreamOutcome> {
  const start = performance.now();
  const filter = await filterChunks(input, config.filter, deps);
  const units = buildExtractionUnits(
    { ...input, decisions: filter.decisions },
    config.context,
  );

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

  return { filter, units: outcomes, latencyMs: performance.now() - start };
}
