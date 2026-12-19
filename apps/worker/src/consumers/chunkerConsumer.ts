import {
  CHUNKING_QUEUE,
  type ChunkingJobData,
  resolveDreamingConfig,
} from "@whimsync/core";
import { storageService } from "@whimsync/core/services";
import { DelayedError, Worker } from "bullmq";
import { chunkerEngine, chunkerRepository } from "../chunking";
import { consolidationQueue } from "../config/queues";
import { redisConnection } from "../config/redis";
import { handleChunkingJob } from "../services/chunkingHandler";
import {
  getPendingDreamStats,
  markDreamingQueued,
} from "../services/dreamProgress";
import { scheduleConsolidation } from "../services/dreamScheduler";
import { generateTextEmbeddingsBatch } from "../services/embeddingService";

// How often a waiting append looks again
const APPEND_WAIT_MS = 1000;

/**
 * BullMQ Worker instance for Chunking Queue.
 */
export const chunkerWorker = new Worker<ChunkingJobData, void, string>(
  CHUNKING_QUEUE,
  (job, token) =>
    handleChunkingJob(job, {
      repo: chunkerRepository,
      getObjectAsString: (key) => storageService.getObjectAsString(key),
      split: (text, opts) => chunkerEngine.process(text, opts),
      embedBatch: generateTextEmbeddingsBatch,
      schedule: (queue, data, schedule) =>
        scheduleConsolidation(queue, data, schedule, {
          getPendingStats: getPendingDreamStats,
          markQueued: markDreamingQueued,
        }),
      queue: consolidationQueue,
      scheduleConfig: resolveDreamingConfig(process.env).schedule,
      // Delaying this way does not use up one of the job's attempts
      defer: async () => {
        await job.moveToDelayed(Date.now() + APPEND_WAIT_MS, token);
        throw new DelayedError();
      },
    }),
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    concurrency: 5,
  },
);

chunkerWorker.on("active", (job) => {
  console.log(
    `[ChunkerWorker] Job active: ${job.id} (ingestion: ${job.data.ingestionId})`,
  );
});

chunkerWorker.on("completed", (job) => {
  console.log(
    `[ChunkerWorker] Job completed: ${job?.id} (ingestion: ${job?.data?.ingestionId})`,
  );
});

chunkerWorker.on("failed", (job, err) => {
  console.error(
    `[ChunkerWorker] Job failed: ${job?.id} (ingestion: ${job?.data?.ingestionId}):`,
    err,
  );
});

chunkerWorker.on("error", (err) => {
  console.error("[ChunkerWorker] Worker connection error:", err);
});

export async function closeChunkerWorker(): Promise<void> {
  console.log("[ChunkerWorker] Closing worker connection...");
  await chunkerWorker.close();
  console.log("[ChunkerWorker] Worker closed cleanly.");
}
