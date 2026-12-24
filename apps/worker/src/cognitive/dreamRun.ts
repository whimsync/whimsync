import {
  type CognitiveExtractionPayload,
  type ConsolidationJobData,
  type DreamingConfig,
  resolveDreamingConfig,
} from "@whimsync/core";
import { db, eq, schema } from "@whimsync/db";
import { evaluateAndApplyMutations } from "../mutations/mutationEngine";
import {
  discardPendingClaims,
  fetchCandidateClaims,
  persistPendingClaims,
} from "../services/claimPersistence";
import {
  claimPendingSpans,
  recordFilterDecisions,
  releaseQueuedSpans,
  settleDreaming,
} from "../services/dreamProgress";
import { generateTextEmbedding } from "../services/embeddingService";
import {
  consolidateUnit,
  type DreamDeps,
  type DreamOutcome,
  type UnitOutcome,
} from "./consolidator";
import { buildExtractionUnits } from "./contextPrep";
import { type DreamChunk, filterChunks } from "./noiseGate";
import { bm25QueryTextFromChunks, meanPoolNormalized } from "./retrieval";

/**
 * One consolidation run for a source (Stage 4, DB side):
 * claim pending slices -> runDreamPipeline (filter, context, Postgres
 * retrieval, single-call extraction) -> per unit: pending_review buffer +
 * atomic mutation commit -> settle each ingestion's dreaming_status.
 *
 * Slices of a unit that failed are released (pending on retry, failed on the
 * final attempt) and the run throws so BullMQ retries only those.
 */

export interface DreamRunSummary {
  claimed: number;
  filtered: number;
  units: number;
  committedUnits: number;
  failedUnits: number;
  outcome: DreamOutcome | null;
}

export class DreamRunError extends Error {}

/** Postgres retriever for one unit, reusing Stage 3 `chunks.embedding` when present. */
export function postgresRetriever(
  data: Pick<ConsolidationJobData, "workspaceId" | "sourceId">,
  retrieval: DreamingConfig["retrieval"],
): DreamDeps["retrieve"] {
  return async (unit, queryText) => {
    // A partial slice has no embedding of its own: embed the unit's text
    const pooled = unit.chunks.every((c) => c.embedding)
      ? meanPoolNormalized(unit.chunks.map((c) => c.embedding))
      : null;
    const queryEmbedding = pooled ?? (await generateTextEmbedding(queryText));
    return fetchCandidateClaims({
      workspaceId: data.workspaceId,
      sourceId: data.sourceId,
      queryText,
      bm25Query: bm25QueryTextFromChunks(unit.chunks.map((c) => c.text)),
      queryEmbedding,
      retrieval,
    });
  };
}

async function commitUnit(
  data: ConsolidationJobData,
  sourceMetadata: Record<string, unknown>,
  outcome: UnitOutcome,
): Promise<void> {
  const result = outcome.result;
  if (!result) throw new DreamRunError(outcome.error ?? "unit failed");
  const extractedClaims = await persistPendingClaims({
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    claims: result.claims,
  });
  const evidence = outcome.evidence.flatMap((ev) => {
    // Never attach unresolved excerpts to an arbitrary chunk.
    if (!ev.chunkId) {
      console.warn(
        `[DreamRun] Dropping unresolved evidence excerpt for ${ev.claimTempId} in source ${data.sourceId}.`,
      );
      return [];
    }
    return [
      {
        claimTempId: ev.claimTempId,
        excerpt: ev.excerpt,
        chunkId: ev.chunkId,
        startOffset: ev.startOffset,
        endOffset: ev.endOffset,
      },
    ];
  });
  const payload: CognitiveExtractionPayload = {
    orgId: data.orgId,
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    spanIds: outcome.unit.chunks.map((c) => c.id),
    sourceMetadata,
    candidateClaims: outcome.candidates,
    extractedClaims,
    memoryRelationships: result.memoryRelationships,
    entityRelationships: result.entityRelationships,
    mutations: result.mutations,
    evidence,
  };
  try {
    await evaluateAndApplyMutations(payload);
  } catch (err) {
    // The mutation transaction rolled back: drop this attempt's pending_review
    // rows so the retry, which re-extracts the unit, does not orphan them
    await discardPendingClaims({
      sourceId: data.sourceId,
      claimIds: extractedClaims.map((c) => c.id),
    }).catch((cleanupErr) =>
      console.error(
        `[DreamRun] Could not discard pending claims of source ${data.sourceId}:`,
        cleanupErr,
      ),
    );
    throw err;
  }
}

export async function runConsolidation(
  data: ConsolidationJobData,
  options: {
    finalAttempt: boolean;
    config?: DreamingConfig;
    deps?: Partial<DreamDeps>;
  },
): Promise<DreamRunSummary> {
  const config = options.config ?? resolveDreamingConfig(process.env);
  const [source] = await db
    .select({ metadata: schema.sources.metadata })
    .from(schema.sources)
    .where(eq(schema.sources.id, data.sourceId))
    .limit(1);
  if (!source) {
    // Source deleted after scheduling: nothing left to consolidate
    return {
      claimed: 0,
      filtered: 0,
      units: 0,
      committedUnits: 0,
      failedUnits: 0,
      outcome: null,
    };
  }

  const claimed = await claimPendingSpans(data.workspaceId, data.sourceId);
  const ingestionIds = [...new Set(claimed.map((c) => c.ingestionId))];
  const summary: DreamRunSummary = {
    claimed: claimed.length,
    filtered: 0,
    units: 0,
    committedUnits: 0,
    failedUnits: 0,
    outcome: null,
  };
  if (claimed.length === 0) return summary;

  // Source order across ingestions -> one global index for the pipeline
  const chunks: DreamChunk[] = claimed.map((c, index) => ({
    id: c.id,
    chunkId: c.chunkId,
    offset: c.startOffset,
    precedingText: c.precedingText,
    index,
    text: c.text,
    embedding: c.embedding,
  }));
  const pipelineStart = performance.now();
  const unitOutcomes: UnitOutcome[] = [];
  const failedSpanIds: string[] = [];
  let firstError: string | undefined;

  try {
    const filter = await filterChunks({ chunks }, config.filter, options.deps);
    summary.filtered = filter.decisions.filter((d) => !d.kept).length;
    await recordFilterDecisions(filter.decisions);

    const units = buildExtractionUnits(
      { chunks, decisions: filter.decisions },
      config.context,
    );
    summary.units = units.length;

    const unitDeps: DreamDeps = {
      retrieve:
        options.deps?.retrieve ?? postgresRetriever(data, config.retrieval),
      extract: options.deps?.extract,
      now: options.deps?.now,
    };

    // Retrieve, extract and commit each unit before the next so unit N+1 sees unit N's claims
    for (const unit of units) {
      const outcome = await consolidateUnit(unit, config, unitDeps);
      unitOutcomes.push(outcome);
      try {
        await commitUnit(data, source.metadata, outcome);
        summary.committedUnits++;
      } catch (err) {
        summary.failedUnits++;
        firstError ??= err instanceof Error ? err.message : String(err);
        failedSpanIds.push(...unit.chunks.map((c) => c.id));
      }
    }

    summary.outcome = {
      filter,
      units: unitOutcomes,
      latencyMs: performance.now() - pipelineStart,
    };
  } catch (err) {
    // Filter failed with fail-open off or decision recording failed: release everything
    firstError ??= err instanceof Error ? err.message : String(err);
    failedSpanIds.push(...chunks.map((c) => c.id));
  }

  if (failedSpanIds.length) {
    await releaseQueuedSpans(
      failedSpanIds,
      options.finalAttempt ? "failed" : "pending",
    );
  }
  await settleDreaming(db, ingestionIds);

  if (firstError) {
    throw new DreamRunError(
      `${summary.failedUnits || "all"} unit(s) failed for source ${data.sourceId}: ${firstError}`,
    );
  }
  return summary;
}
