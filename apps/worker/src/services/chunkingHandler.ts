import type {
  ChunkingJobData,
  ConsolidationJobData,
  DreamingConfig,
  IngestionJobScope,
} from "@whimsync/core";
import { DelayedError, type Job } from "bullmq";
import {
  isCoalescable,
  joinedContent,
  normalizeContent,
  sourceContentHash,
  splitForTail,
} from "../chunking/appendPlan";
import { routeOf } from "../chunking/chunkerEngine";
import {
  type AppendContext,
  CHUNK_SIZE,
  type ChunkItem,
  type Contribution,
  type ExpectedSource,
  type InsertedChunkRecord,
  type ReusableChunk,
  type SourceContent,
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
  } | null>;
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
    content?: SourceContent;
    tail?: TailUpdate;
    expected?: ExpectedSource;
  }): Promise<boolean>;
  loadReusableChunks(
    ingestionId: string,
    workspaceId: string,
  ): Promise<ReusableChunk[] | null>;
  upgradeIngestion(ingestionId: string): Promise<void>;
  getAppendContext(sourceId: string): Promise<AppendContext>;
  getContributions(sourceId: string): Promise<Contribution[]>;
  completeDuplicate(params: {
    scope: IngestionJobScope;
    expected: ExpectedSource;
    content: SourceContent;
  }): Promise<"completed" | "stale" | "missing">;
  revertUpgrade(ingestionId: string, errorMessage: string): Promise<void>;
  hasEarlierInFlight(sourceId: string, ingestionId: string): Promise<boolean>;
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
  /** Puts the job back on the queue for later. Never returns. */
  defer: () => Promise<never>;
}

const describeContent = (text: string): SourceContent => ({
  length: normalizeContent(text).length,
  hash: sourceContentHash([text]),
});

// Each retry means another writer changed the source while we embedded
const MAX_APPEND_ATTEMPTS = 10;

/**
 * Only prose is merged into the tail: JSON and code are split along their
 * structure, which a cut at the tail would break, and a missing heading path
 * does not by itself mean plain text.
 */
const isProse = (chunks: ChunkItem[]) =>
  chunks.every(
    (c) =>
      c.route === "plain_text" || (c.route === "markdown" && !c.headingPath),
  );

/**
 * Indexes an `append`: skips content the source already holds, otherwise fills
 * the last chunk up to `CHUNK_SIZE` before adding new ones. Planned and
 * embedded outside the transaction, which rejects a stale plan. Returns
 * `missing` if the ingestion was deleted meanwhile (by a `replace`).
 */
async function indexAppend(
  params: {
    scope: IngestionJobScope;
    sourceText: string;
    fileExtension?: string;
  },
  deps: ChunkingHandlerDeps,
): Promise<"indexed" | "missing"> {
  const { scope, sourceText, fileExtension } = params;
  const incoming = normalizeContent(sourceText);
  // Untrimmed line endings are kept, so chunk offsets match the document
  const body = sourceText.trim();

  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    const context = await deps.repo.getAppendContext(scope.sourceId);
    const { tail } = context;
    const expected = { contentLength: context.contentLength, tail };

    // Earlier content is only read back when it could equal the incoming text
    // (an unknown or identical length) and no hash is cached
    let { contentLength, contentHash } = context;
    let earlier: string[] | null = null;
    if (contentLength === null || contentLength === incoming.length) {
      if (contentLength === null || contentHash === null) {
        const contributions = await deps.repo.getContributions(scope.sourceId);
        earlier = await Promise.all(
          contributions.map((c) =>
            c.rawText !== null
              ? c.rawText
              : deps.getObjectAsString(c.storageKey as string),
          ),
        );
        contentLength = joinedContent(earlier).length;
        contentHash = earlier.length ? sourceContentHash(earlier) : null;
      }
      if (contentHash === sourceContentHash([sourceText])) {
        const outcome = await deps.repo.completeDuplicate({
          scope,
          expected,
          content: { length: contentLength, hash: contentHash },
        });
        if (outcome === "stale") continue;
        return outcome === "missing" ? "missing" : "indexed";
      }
    }
    let head = "";
    let rest = sourceText;
    let chunks = await deps.split(sourceText, { fileExtension });
    if (
      tail?.status === "completed" &&
      tail.headingPath === null &&
      tail.rawText.length < CHUNK_SIZE &&
      tail.coalescable &&
      isCoalescable(fileExtension) &&
      isProse(chunks)
    ) {
      const parts = splitForTail(tail.rawText.length, body);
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
      // The new hash needs every earlier text: known if they were just read
      // back, otherwise left for a later append that needs it
      content: {
        length: contentLength
          ? contentLength + 1 + incoming.length
          : incoming.length,
        hash: !contentLength
          ? sourceContentHash([sourceText])
          : earlier
            ? sourceContentHash([...earlier, sourceText])
            : null,
      },
      expected,
    });
    if (persisted) return "indexed";
  }
  throw new Error(`Source ${scope.sourceId} kept changing during an append`);
}

/**
 * Splitting and embedding that answer from `cached` where they can: the whole
 * document splits into the cached chunks, and their texts keep their vectors.
 */
function withCachedChunks(
  deps: ChunkingHandlerDeps,
  sourceText: string,
  cached: ReusableChunk[],
): ChunkingHandlerDeps {
  const vectors = new Map(cached.map((c) => [c.text, c.embedding]));
  return {
    ...deps,
    split: async (text, options) => {
      if (text !== sourceText) return deps.split(text, options);
      // Stored chunks do not record their route; it follows from the text
      const { route } = routeOf(sourceText, options.fileExtension);
      return cached.map(({ embedding: _, ...chunk }) => ({ ...chunk, route }));
    },
    embedBatch: async (texts) => {
      const missing = texts.filter((t) => !vectors.has(t));
      const fresh = missing.length ? await deps.embedBatch(missing) : [];
      let next = 0;
      return texts.map((t) => vectors.get(t) ?? (fresh[next++] as number[]));
    },
  };
}

/**
 * Whether a job failed because its ingestion is gone, so there is nothing to
 * retry. A failed lookup is no proof of that.
 */
async function isDeleted(
  deps: ChunkingHandlerDeps,
  ingestionId: string,
): Promise<boolean> {
  try {
    return (await deps.repo.getIngestionSettings(ingestionId)) === null;
  } catch {
    return false;
  }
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
    cachedIngestionId,
    upgradeToMemory,
  } = job.data;
  const scope = { orgId, workspaceId, sourceId, ingestionId };

  console.log(
    `[ChunkerConsumer] Received job ${job.id} | ingestion=${ingestionId} | org=${orgId} | workspace=${workspaceId} | source=${sourceType} | ext=${fileExtension || "none"}${preChunked ? " | pre-chunked" : ""}`,
  );

  let indexed = false;
  let indexedNow = false;
  let upgraded = false;

  try {
    const settings = await deps.repo.getIngestionSettings(ingestionId);
    if (!settings) {
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} was deleted; skipping job ${job.id}.`,
      );
      return;
    }
    indexed = settings.status === "completed";

    // Appends take their place in the source in the order they were received
    if (
      !indexed &&
      !preChunked &&
      settings.operation === "append" &&
      (await deps.repo.hasEarlierInFlight(sourceId, ingestionId))
    ) {
      await deps.defer();
    }

    if (upgradeToMemory) {
      await deps.repo.upgradeIngestion(ingestionId);
      upgraded = true;
    } else if (!indexed) {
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
          // An append's earlier content is unknown here, so leave it unset
          content:
            settings.operation === "append"
              ? { length: null, hash: null }
              : describeContent(existing.map((c) => c.rawText).join("\n")),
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

        const cached = cachedIngestionId
          ? await deps.repo.loadReusableChunks(cachedIngestionId, workspaceId)
          : null;
        const indexing = cached
          ? withCachedChunks(deps, sourceText, cached)
          : deps;

        if (settings.operation === "append") {
          const outcome = await indexAppend(
            { scope, sourceText, fileExtension },
            indexing,
          );
          if (outcome === "missing") {
            console.log(
              `[ChunkerConsumer] Ingestion ${ingestionId} was replaced while indexing; nothing to schedule.`,
            );
            return;
          }
        } else {
          const chunks = await indexing.split(sourceText, { fileExtension });
          console.log(
            `[ChunkerConsumer] Split ${sourceText.length} characters into ${chunks.length} chunks for ingestion ${ingestionId}`,
          );
          if (chunks.length === 0) {
            await deps.repo.markCompletedEmpty(ingestionId);
            return;
          }

          const records = deps.repo.buildRecords(scope, chunks);
          const embeddings = await indexing.embedBatch(
            records.map((r) => r.rawText),
          );
          await deps.repo.persistIndexedChunks({
            scope,
            insert: records,
            records: records.map((r, i) => ({
              id: r.id,
              embedding: embeddings[i] as number[],
            })),
            content: describeContent(sourceText),
          });
        }
      }
      indexed = true;
      indexedNow = true;
    }

    // An upload may have switched the task type while this job ran
    // (and with it the dreaming mode)
    const latest = indexedNow
      ? await deps.repo.getIngestionSettings(ingestionId)
      : settings;
    // Deleted once indexed: nothing is left to dream about
    if (!latest) return;
    const { taskType, dreaming } = latest;
    if (taskType === "memory") {
      const { delayMs } = await deps.schedule(
        deps.queue,
        { orgId, workspaceId, sourceId, ingestionId, mode: dreaming },
        deps.scheduleConfig,
      );
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed; ${dreaming} consolidation scheduled in ${delayMs}ms.`,
      );
    } else {
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} indexed (only_rag, no dreaming).`,
      );
    }
  } catch (err) {
    if (err instanceof DelayedError) throw err;
    if (await isDeleted(deps, ingestionId)) {
      console.log(
        `[ChunkerConsumer] Ingestion ${ingestionId} was deleted while job ${job.id} ran; stopping.`,
      );
      return;
    }
    console.error(
      `[ChunkerConsumer] Chunking failed for ingestion ${ingestionId} (attempt ${job.attemptsMade + 1}/${job.opts.attempts ?? 1}):`,
      err,
    );
    if (!isFinalAttempt(job, err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (upgradeToMemory && !upgraded) {
      await deps.repo.revertUpgrade(ingestionId, message).catch((dbErr) => {
        console.error(
          `[ChunkerConsumer] Failed to revert upgrade of ingestion ${ingestionId}:`,
          dbErr,
        );
      });
    } else if (indexed) {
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
