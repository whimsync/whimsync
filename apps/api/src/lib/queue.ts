import {
  CHUNKING_QUEUE,
  type ChunkingJobData,
  DOCUMENT_PARSING_QUEUE,
  type DocumentParsingJobData,
  EXPORT_QUEUE,
  type ExportJobData,
  PIPELINE_JOB_OPTIONS,
} from "@whimsync/core";
import { Queue } from "bullmq";
import type Redis from "ioredis";
import { QUEUE_READY_TIMEOUT_MS } from "../config/constants";
import { redisConnection } from "../config/redis";

/**
 * Queue that requests add pipeline jobs to. `add` rejects when Redis is not
 * reachable in time, where a plain BullMQ queue would wait for it indefinitely.
 */
export class PipelineQueue<Data> extends Queue<Data, void, string> {
  constructor(name: string, connection: Redis) {
    super(name, {
      // biome-ignore lint/suspicious/noExplicitAny: Required for BullMQ connection options compatibility
      connection: connection as any,
      defaultJobOptions: PIPELINE_JOB_OPTIONS,
    });
  }

  override async add(...args: Parameters<Queue<Data, void, string>["add"]>) {
    // Only the wait is timed, never the add itself: an add that lost a race
    // would still enqueue its job later, after the ingestion was marked failed
    await this.waitForRedis();
    return super.add(...args);
  }

  private async waitForRedis(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Redis not ready for queue '${this.name}'`)),
        QUEUE_READY_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([this.waitUntilReady(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export const documentParsingQueue = new PipelineQueue<DocumentParsingJobData>(
  DOCUMENT_PARSING_QUEUE,
  redisConnection,
);

export const chunkingQueue = new PipelineQueue<ChunkingJobData>(
  CHUNKING_QUEUE,
  redisConnection,
);

export const exportQueue = new PipelineQueue<ExportJobData>(
  EXPORT_QUEUE,
  redisConnection,
);
