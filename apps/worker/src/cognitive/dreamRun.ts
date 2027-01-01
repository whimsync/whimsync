import {
  type CognitiveExtractionPayload,
  type ConsolidationJobData,
  ContentKind,
  type DreamingConfig,
  resolveDreamingConfig,
} from "@whimsync/core";
import { and, asc, db, eq, isNotNull, schema } from "@whimsync/db";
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
  ingestionStats,
  type UnitOutcome,
} from "./consolidator";
import type { DreamChunk } from "./noiseGate";
import {
  joinSummaryParts,
  prepareRun,
  resolvePreviousInlineSummary,
} from "./prepareRun";
import { bm25QueryTextFromChunks } from "./retrieval";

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

/** Postgres retriever for one unit, querying each Stage 3 chunk embedding independently. */
export function postgresRetriever(
  data: Pick<ConsolidationJobData, "workspaceId" | "sourceId">,
  retrieval: DreamingConfig["retrieval"],
): DreamDeps["retrieve"] {
  return async (unit, queryText) => {
    const chunkEmbeddings = unit.chunks.every(
      (c) => Array.isArray(c.embedding) && c.embedding.length > 0,
    )
      ? unit.chunks.map((c) => c.embedding as number[])
      : null;
    const queryEmbedding = chunkEmbeddings
      ? undefined
      : await generateTextEmbedding(queryText);
    return fetchCandidateClaims({
      workspaceId: data.workspaceId,
      sourceId: data.sourceId,
      queryText,
      passages: unit.chunks.map((c) => c.text),
      bm25Query: bm25QueryTextFromChunks(unit.chunks.map((c) => c.text)),
      queryEmbedding,
      queryEmbeddings: chunkEmbeddings ?? undefined,
      retrieval,
    });
  };
}

async function commitUnit(
  data: ConsolidationJobData,
  sourceMetadata: Record<string, unknown>,
  outcome: UnitOutcome,
  policy: DreamingConfig["retrieval"]["candidatePolicy"],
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
    allowPastDue: policy === "history" || policy === "history_metadata",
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
  const scope = and(
    eq(schema.sources.id, data.sourceId),
    eq(schema.sources.workspaceId, data.workspaceId),
    eq(schema.sources.orgId, data.orgId),
  );
  const [exists] = await db
    .select({ id: schema.sources.id })
    .from(schema.sources)
    .where(scope)
    .limit(1);
  if (!exists) {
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
  const firstSpan = claimed[0];
  if (!firstSpan) return summary;

  // Source order across ingestions -> one global index for the pipeline
  const rawChunks: DreamChunk[] = claimed.map((c, index) => ({
    id: c.id,
    ingestionId: c.ingestionId,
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
    // Read after claiming so a replace between scheduling and claiming cannot
    // attach the old summary to the new content.
    const ingestionScope = and(
      eq(schema.ingestions.id, firstSpan.ingestionId),
      eq(schema.ingestions.sourceId, data.sourceId),
      eq(schema.ingestions.workspaceId, data.workspaceId),
    );
    const [source] = await db
      .select({
        metadata: schema.sources.metadata,
        summary: schema.sources.summary,
      })
      .from(schema.sources)
      .innerJoin(
        schema.ingestions,
        eq(schema.ingestions.sourceId, schema.sources.id),
      )
      .where(and(scope, ingestionScope));
    if (!source) return summary;
    const history = await db
      .select({
        id: schema.ingestions.id,
        type: schema.ingestions.sourceType,
        summary: schema.ingestions.memorySummary,
        contentType: schema.ingestions.memoryContentType,
      })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.sourceId, data.sourceId),
          eq(schema.ingestions.workspaceId, data.workspaceId),
          eq(schema.ingestions.orgId, data.orgId),
          isNotNull(schema.ingestions.memorySummary),
        ),
      )
      .orderBy(asc(schema.ingestions.createdAt), asc(schema.ingestions.id));
    const cached = new Map(
      history.map((h) => [
        h.id,
        {
          summary: h.summary ?? "",
          contentType: ContentKind.safeParse(h.contentType).data,
        },
      ]),
    );
    const inlineIds = new Set(
      claimed
        .filter((c) => c.sourceType === "inline_text")
        .map((c) => c.ingestionId),
    );
    const { previousSummary } = resolvePreviousInlineSummary(
      history,
      source.summary,
    );
    const { units, analysis, filter, ingestions } = await prepareRun(
      {
        chunks: rawChunks,
        previousSummary,
        cached,
        inlineIds,
        save: async (updates) => {
          await db.transaction(async (tx) => {
            const [current] = await tx
              .select({ summary: schema.sources.summary })
              .from(schema.sources)
              .where(scope)
              .for("update");
            if (!current || current.summary !== source.summary) return;
            const [live] = await tx
              .select({ id: schema.ingestions.id })
              .from(schema.ingestions)
              .where(ingestionScope);
            if (!live) return;
            for (const [id, context] of updates) {
              await tx
                .update(schema.ingestions)
                .set({
                  memorySummary: context.summary,
                  memoryContentType: context.contentType ?? null,
                })
                .where(
                  and(
                    eq(schema.ingestions.id, id),
                    eq(schema.ingestions.sourceId, data.sourceId),
                    eq(schema.ingestions.workspaceId, data.workspaceId),
                  ),
                );
            }
            const typeById = new Map(
              history.map((h) => [h.id, h.type as string]),
            );
            for (const c of claimed) typeById.set(c.ingestionId, c.sourceType);
            const merged = new Map<string, string>();
            for (const [id, ctx] of cached) merged.set(id, ctx.summary);
            for (const [id, ctx] of updates) merged.set(id, ctx.summary);
            const fileSummaries: string[] = [];
            let latestUpdatedInline: string | null = null;
            for (const [id, text] of merged) {
              if (typeById.get(id) !== "inline_text") {
                fileSummaries.push(text);
              }
            }
            for (const [id, ctx] of updates) {
              if (typeById.get(id) === "inline_text") {
                latestUpdatedInline = ctx.summary;
              }
            }
            // Keep the baseline resolved from `sources.summary` when this save
            // only adds file summaries so neither legacy nor retried-row baselines regress.
            const inlineSummary =
              latestUpdatedInline ?? (previousSummary || null);
            const parts = [
              ...(inlineSummary ? [inlineSummary] : []),
              ...fileSummaries,
            ];
            await tx
              .update(schema.sources)
              .set({
                summary: joinSummaryParts(parts),
              })
              .where(scope);
          });
        },
      },
      config,
      options.deps ?? {},
    );
    summary.filtered = filter.decisions.filter((d) => !d.kept).length;
    await recordFilterDecisions(filter.decisions);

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
        await commitUnit(
          data,
          source.metadata,
          outcome,
          config.retrieval.candidatePolicy,
        );
        summary.committedUnits++;
      } catch (err) {
        summary.failedUnits++;
        firstError ??= err instanceof Error ? err.message : String(err);
        failedSpanIds.push(...unit.chunks.map((c) => c.id));
      }
    }

    const stats = new Map(
      ingestions.map((row) => [
        row.ingestionId,
        { ...ingestionStats(row.ingestionId), ...row },
      ]),
    );
    for (const unit of unitOutcomes) {
      for (const counts of unit.diagnostics ?? []) {
        const total = stats.get(counts.ingestionId) ?? {
          ...ingestionStats(counts.ingestionId),
          chunks: 0,
          filtered: 0,
        };
        for (const key of [
          "proposedClaims",
          "acceptedClaims",
          "unsupportedClaims",
          "duplicateClaims",
          "emptyClaims",
        ] as const)
          total[key] += counts[key];
        for (const key of [
          "exact",
          "whitespaceNormalized",
          "markdownNormalized",
          "unresolved",
        ] as const)
          total.evidence[key] += counts.evidence[key];
        stats.set(counts.ingestionId, total);
      }
    }
    for (const row of stats.values())
      console.log("[DreamRun] Ingestion diagnostics", {
        sourceId: data.sourceId,
        ...row,
      });
    summary.outcome = {
      analysis,
      filter,
      units: unitOutcomes,
      latencyMs: performance.now() - pipelineStart,
    };
  } catch (err) {
    // Filter failed with fail-open off or decision recording failed: release everything
    firstError ??= err instanceof Error ? err.message : String(err);
    failedSpanIds.push(...rawChunks.map((c) => c.id));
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
