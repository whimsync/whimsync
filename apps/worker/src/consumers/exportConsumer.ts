import { EXPORT_QUEUE, type ExportJobData } from "@whimsync/core";
import { storageService } from "@whimsync/core/services";
import { Queue, Worker } from "bullmq";
import { redisConnection } from "../config/redis";
import { cleanUpExports, failExport, runExport } from "../exports/memoryExport";
import { isFinalAttempt } from "../services/jobAttempts";

const cleanupJob = "clean-up";
const HOUR_MS = 60 * 60 * 1000;

const exportQueue = new Queue(EXPORT_QUEUE, {
  // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
  connection: redisConnection as any,
  defaultJobOptions: {
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
});

/** Writes memory exports, and deletes their files once they expire. */
export const exportWorker = new Worker<ExportJobData>(
  EXPORT_QUEUE,
  async (job) => {
    if (job.name === cleanupJob) {
      const count = await cleanUpExports(storageService);
      if (count) console.log("[Exports] Deleted", count, "files");
      return;
    }
    const { exportId } = job.data;
    try {
      await runExport(exportId, storageService);
    } catch (err) {
      if (isFinalAttempt(job, err)) await failExport(exportId);
      throw err;
    }
  },
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    concurrency: 2,
  },
);

exportWorker.on("failed", (job, err) => {
  console.error(`[Exports] Job ${job?.id} failed:`, err);
});

exportWorker.on("error", (err) => {
  console.error("[Exports] Worker connection error:", err);
});

/** Registers the repeating cleanup, once per cluster whoever calls it. */
export async function scheduleExportCleanup(): Promise<void> {
  await exportQueue.upsertJobScheduler(
    cleanupJob,
    { every: HOUR_MS },
    { name: cleanupJob },
  );
}

export async function closeExportWorker(): Promise<void> {
  await exportWorker.close();
  await exportQueue.close();
}
