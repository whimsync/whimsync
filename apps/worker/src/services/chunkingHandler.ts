import type {
  ChunkingJobData,
  ConsolidationJobData,
  DreamingConfig,
  IngestionJobScope,
} from "@whimsync/core";
import type { Job } from "bullmq";
import {
  isCoalescable,
  normalizeContent,
  sourceContentHash,
  splitForTail,
} from "../chunking/appendPlan";
import {
  type AppendContext,
  CHUNK_SIZE,
  type ChunkItem,
  type InsertedChunkRecord,
  type TailChunk,
  type TailUpdate,
} from "../chunking/types";
import type { ConsolidationQueueLike } from "./dreamScheduler";
import { isFinalAttempt } from "./jobAttempts";

export interface ChunkerRepoLike {
  getIngestionSettings(ingestionId: string): Promise<{
    status: string;
    operation: "create" | "append" | "replace";
    taskType: "memory" | "only_rag";
    dreaming: "dynamic" | "instant";
  }>;
  loadIngestionChunks(
    ingestionId: string,
  ): Promise<{ id: string; rawText: string }[]>;
  markStatusChunking(ingestionId: string): Promise<void>;
  markCompletedEmpty(ingestionId: string): Promise<void>;
  buildRecords(
    scope: IngestionJobScope,
    chunks: ChunkItem[],
  ): InsertedChunkRecord[];
  persistIndexedChunks(params: {
    scope: IngestionJobScope;
    records: { id: string; embedding: number[] }[];
    insert?: InsertedChunkRecord[];
    taskType: "memory" | "only_rag";
    contentHash?: string | null;
    tail?: TailUpdate;
    expected?: { contentHash: string | null; tail: TailChunk | null };
  }): Promise<boolean>;
  getAppendContext(sourceId: string): Promise<AppendContext>;
  completeDuplicate(params: {
    scope: IngestionJobScope;
    contentHash: string;
    taskType: "memory" | "only_rag";
  }): Promise<boolean>;
  markFailed(ingestionId: string, errorMessage: string): Promise<void>;
  markDreamingScheduleFailed(
    ingestionId: string,
    errorMessage: string,
  ): Promise<void>;
}

export interface ChunkingHandlerDeps {
  repo: ChunkerRepoLike;
  getObjectAsString: (key: string) => Promise<string>;
  split: (
    text: string,
    options: { fileExtension?: string },
  ) => Promise<ChunkItem[]>;
  embedBatch: (texts: string[]) => Promise<number[][]>;
  schedule: (
    queue: ConsolidationQueueLike,
    data: ConsolidationJobData,
    schedule: DreamingConfig["schedule"],
  ) => Promise<{ delayMs: number; scheduled: boolean }>;
  queue: ConsolidationQueueLike;
  scheduleConfig: DreamingConfig["schedule"];
}

// Each retry means another writer changed the source while we embedded
const MAX_APPEND_ATTEMPTS = 10;

/**
 * Indexes an `append`: skips content the source already holds, otherwise fills
 * the last chunk up to `CHUNK_SIZE` before adding new ones. Planned and
 * embedded outside the transaction, which rejects a stale plan.
 */
async function indexAppend(
  params: {
    scope: IngestionJobScope;
    sourceText: string;
    fileExtension?: string;
    taskType: "memory" | "only_rag";
  },
  deps: ChunkingHandlerDeps,
): Promise<void> {
  const { scope, sourceText, fileExtension, taskType } = params;
  const incoming = normalizeContent(sourceText);

  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    const context = await deps.repo.getAppendContext(scope.sourceId);
    const { tail } = context;
    if (context.contentHash === sourceContentHash([sourceText])) {
      const done = await deps.repo.completeDuplicate({
        scope,
        contentHash: context.contentHash,
        taskType,
      });
      if (done) return;
      continue;
    }

    const earlier = await Promise.all(
      context.contributions.map((c) =>
        c.rawText !== null
          ? c.rawText
          : deps.getObjectAsString(c.storageKey as string),
      ),
    );

    let head = "";
    let rest = sourceText;
    let chunks = await deps.split(sourceText, { fileExtension });
    if (
      tail?.status === "completed" &&
      tail.headingPath === null &&
      tail.rawText.length < CHUNK_SIZE &&
      isCoalescable(fileExtension) &&
      chunks.every((c) => !c.headingPath)
    ) {
      const parts = splitForTail(tail.rawText.length, incoming);
      if (parts.head) {
        head = parts.head;
        rest = parts.rest;
        chunks = rest ? await deps.split(rest, { fileExtension }) : [];
      }
    }

    // Offsets of overflow chunks are positions in this ingestion's document
    const shift = head ? Math.max(0, sourceText.lastIndexOf(rest)) : 0;
    const records = deps.repo.buildRecords(
      scope,
      chunks.map((c) => ({
        ...c,
        chunkStartOffset:
          c.chunkStartOffset == null ? null : c.chunkStartOffset + shift,
        chunkEndOffset:
          c.chunkEndOffset == null ? null : c.chunkEndOffset + shift,
      })),
    );
    const tailText = head && tail ? `${tail.rawText}\n${head}` : null;
    const embeddings = await deps.embedBatch([
      ...(tailText ? [tailText] : []),
      ...records.map((r) => r.rawText),
    ]);

    const persisted = await deps.repo.persistIndexedChunks({
      scope,
      taskType,
      insert: records,
      records: records.map((r, i) => ({
        id: r.id,
        embedding: embeddings[i + (tailText ? 1 : 0)] as number[],
      })),
      tail:
        tailText && tail
          ? {
              id: tail.id,
              rawText: tailText,
              chunkEndOffset: tail.chunkEndOffset + head.length + 1,
              offsetsApproximate:
                tail.offsetsApproximate || !sourceText.includes(head),
              embedding: embeddings[0] as number[],
              sliceStart: tail.rawText.length + 1,
            }
          : undefined,
      contentHash: sourceContentHash([...earlier, sourceText]),
      expected: { contentHash: context.contentHash, tail },
    });
    if (persisted) return;
  }
  throw new Error(`Source ${scope.sourceId} kept changing during an append`);
}

/**
 * Handles one Stage 3 chunking & immediate indexing job.
 *
 * Skips splitting/embedding/inserting if the ingestion is already `completed`
 * so retries after a transient Stage 4 scheduling error never re-insert chunks.
 */
export async function handleChunkingJob(
  job: Pick<Job<ChunkingJobData>, "id" | "data" | "attemptsMade" | "opts">,
  deps: ChunkingHandlerDeps,
): Promise<void> {
  const {
    orgId,
    workspaceId,
    sourceId,
    ingestionId,
    sourceType,
    storageKey,
    rawTextInline,
    fileExtension,
    preChunked,
  } = job.data;
  const scope = { orgId, workspaceId, sourceId, ingestionId };

  console.log(
    `[ChunkerConsumer] Received job ${job.id} | ingestion=${ingestionId} | org=${orgId} | workspace=${workspaceId} | source=${sourceType} | ext=${fileExtension || "none"}${preChunked ? " | pre-chunked" : ""}`,
  );

  let indexed = false;

  try {
    const settings = await deps.repo.getIngestionSettings(ingestionId);
    indexed = settings.status === "completed";

    if (!indexed) {
      if (preChunked) {
        const existing = await deps.repo.loadIngestionChunks(ingestionId);
        if (existing.length === 0) {
          throw new Error("Pre-chunked ingestion has no existing chunks");
        }
        const embeddings = await deps.embedBatch(
          existing.map((c) => c.rawText),
        );
        await deps.repo.persistIndexedChunks({
          scope,
          records: existing.map((c, i) => ({
            id: c.id,
            embedding: embeddings[i] as number[],
          })),
          taskType: settings.taskType,
          // An append's earlier content is unknown here, so leave it unset
          contentHash:
            settings.operation === "append"
              ? null
              : sourceContentHash(existing.map((c) => c.rawText)),
        });
      } else {
        await deps.repo.markStatusChunking(ingestionId);

        let sourceText = "";
        if (sourceType === "inline_text") {
          if (typeof rawTextInline !== "string") {
            throw new Error("Inline ingestion is missing raw text");
          }
          sourceText = rawTextInline;
        } else if (storageKey) {
          sourceText = await deps.getObjectAsString(storageKey);
        } else {
          throw new Error("File ingestion is missing a storage key");
        }

        if (!sourceText.trim()) {
          console.log(
            `[ChunkerConsumer] Ingestion ${ingestionId} is empty. Marking completed with 0 chunks.`,
          );
          await deps.repo.markCompletedEmpty(ingestionId);
          return;
        }

        if (settings.operation === "append") {
          await indexAppend(
            {
              scope,
              sourceText,
              fileExtension,
              taskType: settings.taskType,
            },
            deps,
          );
        } else {
          const chunks = await deps.split(sourceText, { fileExtension });
          console.log(
            `[ChunkerConsumer] Split ${sourceText.length} characters into ${chunks.length} chunks for ingestion ${ingestionId}`,
          );
          if (chunks.length === 0) {
            await deps.repo.markCompletedEmpty(ingestionId);
            return;
          }

          const records = deps.repo.buildRecords(scope, chunks);
          const embeddings = await deps.embedBatch(
            records.map((r) => r.rawText),
          );
          await deps.repo.persistIndexedChunks({
            scope,
            insert: records,
            records: records.map((r, i) => ({
              id: r.id,
              embedding: embeddings[i] as number[],
            })),
            taskType: settings.taskType,
            contentHash: sourceContentHash([sourceText]),
          });
        }
      }
      indexed = true;
    }

    if (settings.taskType === "memory") {
      const { delayMs } = await deps.schedule(
        deps.queue,
        { orgId, workspaceId, sourceId, ingestionId, mode: settings.dreaming },
        deps.scheduleConfig,
      );
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed; ${settings.dreaming} consolidation scheduled in ${delayMs}ms.`,
      );
    } else {
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed (only_rag, no dreaming).`,
      );
    }
  } catch (err) {
    console.error(
      `[ChunkerConsumer] Chunking failed for ingestion ${ingestionId} (attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1}):`,
      err,
    );
    if (!isFinalAttempt(job, err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (indexed) {
      await deps.repo
        .markDreamingScheduleFailed(ingestionId, message)
        .catch((dbErr) => {
          console.error(
            `[ChunkerConsumer] Failed to mark dreaming failed for ingestion ${ingestionId}:`,
            dbErr,
          );
        });
    } else {
      await deps.repo.markFailed(ingestionId, message).catch((dbErr) => {
        console.error(
          `[ChunkerConsumer] Failed to update ingestion ${ingestionId} to 'failed':`,
          dbErr,
        );
      });
    }
    throw err;
  }
}
