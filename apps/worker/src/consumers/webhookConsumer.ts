import { WEBHOOK_QUEUE } from "@whimsync/core";
import { Queue, Worker } from "bullmq";
import { redisConnection } from "../config/redis";
import {
  deliverDue,
  pruneDeliveries,
  queueMemoryEvents,
} from "../webhooks/webhookDelivery";

const deliverJob = "deliver";
const pruneJob = "prune";
const DELIVER_EVERY_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

const webhookQueue = new Queue(WEBHOOK_QUEUE, {
  // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
  connection: redisConnection as any,
  defaultJobOptions: {
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
});

/**
 * Sends webhooks on a short schedule, from the deliveries stored in Postgres.
 * It has its own queue, so a slow receiver never delays ingestion.
 */
export const webhookWorker = new Worker(
  WEBHOOK_QUEUE,
  async (job) => {
    if (job.name === pruneJob) return pruneDeliveries();
    await queueMemoryEvents();
    await deliverDue();
  },
  {
    // biome-ignore lint/suspicious/noExplicitAny: BullMQ Redis connection typing
    connection: redisConnection as any,
    concurrency: 1,
  },
);

webhookWorker.on("failed", (job, err) => {
  console.error(`[Webhooks] Job ${job?.id} failed:`, err);
});

webhookWorker.on("error", (err) => {
  console.error("[Webhooks] Worker connection error:", err);
});

/** Registers the repeating jobs, once per cluster whoever calls it. */
export async function scheduleWebhooks(): Promise<void> {
  await webhookQueue.upsertJobScheduler(
    deliverJob,
    { every: DELIVER_EVERY_MS },
    { name: deliverJob },
  );
  await webhookQueue.upsertJobScheduler(
    pruneJob,
    { every: DAY_MS },
    { name: pruneJob },
  );
}

export async function closeWebhookWorker(): Promise<void> {
  await webhookWorker.close();
  await webhookQueue.close();
}
