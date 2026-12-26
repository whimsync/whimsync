import {
  type ConsolidationJobData,
  consolidationJobId,
  type DreamingConfig,
} from "@whimsync/core";
import { DelayedError, type Job } from "bullmq";
import type { DreamRunSummary } from "../cognitive/dreamRun";
import type { PendingDreamStats } from "./dreamProgress";
import type { ConsolidationQueueLike, ScheduleDeps } from "./dreamScheduler";
import { isFinalAttempt } from "./jobAttempts";

export const CONSOLIDATION_LOCK_DURATION_MS = 300_000;
export const LOCK_CONTENTION_DELAY_MS = 5_000;

export type ConsolidationJobLike = Pick<
  Job<ConsolidationJobData>,
  "id" | "data" | "attemptsMade" | "opts" | "moveToDelayed"
>;

export interface ConsolidationHandlerDeps {
  acquireLock: (
    workspaceId: string,
    sourceId: string,
    ttlMs: number,
  ) => Promise<(() => Promise<void>) | null>;
  run: (
    data: ConsolidationJobData,
    options: { finalAttempt: boolean; config?: DreamingConfig },
  ) => Promise<DreamRunSummary>;
  getPendingStats: (
    workspaceId: string,
    sourceId: string,
  ) => Promise<PendingDreamStats>;
  schedule: (
    queue: ConsolidationQueueLike,
    data: ConsolidationJobData,
    schedule: DreamingConfig["schedule"],
    deps: ScheduleDeps,
  ) => Promise<{ delayMs: number; scheduled: boolean }>;
  queue: ConsolidationQueueLike;
  config: DreamingConfig;
}

/**
 * Handles one Stage 4 consolidation job for a source.
 *
 * A Redis per-source lease serializes runs on the same source without blocking
 * worker slots (`moveToDelayed` + `DelayedError` on contention). After finishing
 * (or permanently failing on the final attempt), any pending chunks that arrived
 * mid-run are scheduled using their DB-derived mode (`hasInstant`).
 */
export async function handleConsolidationJob(
  job: ConsolidationJobLike,
  token: string | undefined,
  deps: ConsolidationHandlerDeps,
): Promise<void> {
  const { workspaceId, sourceId, mode } = job.data;

  const releaseLock = await deps.acquireLock(
    workspaceId,
    sourceId,
    CONSOLIDATION_LOCK_DURATION_MS,
  );
  if (!releaseLock) {
    console.log(
      `[ConsolidationConsumer] Source ${sourceId} busy; delaying job ${job.id} by ${LOCK_CONTENTION_DELAY_MS}ms.`,
    );
    await job.moveToDelayed(Date.now() + LOCK_CONTENTION_DELAY_MS, token);
    throw new DelayedError();
  }

  const finalAttempt = isFinalAttempt(job);
  let runError: unknown = null;

  try {
    console.log(
      `[ConsolidationConsumer] Job ${job.id} | source=${sourceId} | workspace=${workspaceId} | mode=${mode}`,
    );
    const summary = await deps.run(job.data, {
      finalAttempt,
      config: deps.config,
    });
    const analysis = summary.outcome?.analysis;
    if (analysis) {
      const usage = analysis.usage;
      console.log("[ConsolidationConsumer] Source analysis", {
        sourceId,
        model: deps.config.summary.model,
        calls: usage.length,
        summaries: analysis.summaries.size,
        preparationMs: analysis.preparationMs,
        totalMs: Math.round(summary.outcome?.latencyMs ?? 0),
        droppedClaims: summary.outcome?.units.reduce(
          (n, u) => n + (u.droppedClaims ?? 0),
          0,
        ),
        inputTokens: usage.reduce((n, u) => n + u.inputTokens, 0),
        outputTokens: usage.reduce((n, u) => n + u.outputTokens, 0),
        failedIngestions: analysis.failedIngestions,
      });
    }
    console.log(
      `[ConsolidationConsumer] Source ${sourceId}: claimed=${summary.claimed} filtered=${summary.filtered} units=${summary.units} committed=${summary.committedUnits}`,
    );
  } catch (err) {
    runError = err;
  } finally {
    await releaseLock();
  }

  if (!runError || finalAttempt) {
    const reschedule = async () => {
      const dedupId = consolidationJobId(workspaceId, sourceId);
      const currentDedupJobId = await deps.queue.getDeduplicationJobId(dedupId);
      if (job.id && currentDedupJobId === job.id) {
        await deps.queue.removeDeduplicationKey(dedupId);
      }
      const pending = await deps.getPendingStats(workspaceId, sourceId);
      if (pending.count > 0) {
        await deps.schedule(
          deps.queue,
          {
            orgId: job.data.orgId,
            workspaceId,
            sourceId,
            mode: pending.hasInstant ? "instant" : "dynamic",
          },
          deps.config.schedule,
          {
            getPendingStats: async () => pending,
            markQueued: async () => {},
          },
        );
      }
    };

    if (runError) {
      await reschedule().catch((err) => {
        console.warn(
          `[ConsolidationConsumer] Failed to reschedule remaining chunks for source ${sourceId}:`,
          err,
        );
      });
    } else {
      await reschedule();
    }
  }

  if (runError) throw runError;
}
