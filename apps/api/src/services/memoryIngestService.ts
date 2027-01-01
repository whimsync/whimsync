import {
  BINARY_EXTENSIONS,
  CHUNKING_QUEUE,
  type ChunkingJobData,
  DOCUMENT_PARSING_QUEUE,
  type DocumentParsingJobData,
  type IngestionJobScope,
} from "@whimsync/core";
import { type Database, db, lockNextChunkIndex, schema } from "@whimsync/db";
import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { FAST_PATH_CHAR_LIMIT } from "../config/constants";
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "../lib/errors";
import { getExtension } from "../lib/fileValidation";
import { chunkingQueue, documentParsingQueue } from "../lib/queue";
import { recordDeletedMemories } from "./memoryChangeService";
import {
  discardUploads,
  type ReleasedIngestion,
  releaseIngestionArtifacts,
} from "./storageCleanup";
import { storageService } from "./storageService";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Source = typeof schema.sources.$inferSelect;
type IngestionOperation = "create" | "append" | "replace";
type ParsingTier = "balanced" | "max";

const ENQUEUE_FAILED_MESSAGE =
  "The ingestion could not be queued for processing. Please try again.";

interface ResolvedSource {
  source: Source;
  operation: IngestionOperation;
  // Ingestions deleted by `replace`, whose storage artifacts are released after commit
  released: ReleasedIngestion[];
  // Memories deleted by `replace`, logged at the end of the transaction
  removed: { id: string; status: string }[];
}

/**
 * The workspace parse-cache row chosen before the transaction disappeared
 * (its ingestion was deleted) before the new ingestion could reference it.
 */
class ParseCacheGoneError extends Error {}

/** Where an ingestion lands: an existing source, a custom ID, or a new source. */
export interface SourceTarget {
  orgId: string;
  workspaceId: string;
  userId: string;
  sourceId?: string;
  customId?: string;
  mode: "append" | "replace";
  title?: string;
  metadata?: Record<string, unknown>;
  // Stage 4 behaviour, persisted on the ingestion (defaults: memory, dynamic)
  taskType?: "memory" | "only_rag";
  dreaming?: "dynamic" | "instant";
}

export interface IngestTextInput extends SourceTarget {
  text: string;
}

export interface IngestFilesInput extends SourceTarget {
  files: File[];
  tier?: "balanced" | "max";
}

export interface FileIngestResult {
  fileName: string;
  sourceId: string;
  ingestionId: string;
  // `failed`: stored but not queued; uploading the file again starts a new run
  // `existing` may still start Stage 4, when a `memory` upload matches bytes
  // indexed as `only_rag`
  status: "processing" | "existing" | "failed";
  // True when Stage 2 artifacts of identical bytes were reused from the workspace
  parseCacheHit: boolean;
}

export interface IngestTextResult {
  sourceId: string;
  ingestionId: string;
  chunkId?: string;
}

/** Outcome of one text of a batch. The ids are null when it was not stored. */
export interface BatchItemResult {
  sourceId: string | null;
  ingestionId: string | null;
  status: "accepted" | "failed";
  error: { code: string; message: string } | null;
}

/** `DELETE /v1/sources/:id` committed between finding the source and using it. */
class SourceDeletedError extends ConflictError {
  constructor() {
    super("The source was deleted during this request. Try again.");
  }
}

export class MemoryIngestService {
  /**
   * Ingest plain text into a source. Enforces the fast-path threshold:
   * - <= FAST_PATH_CHAR_LIMIT chars: one chunk inserted here; the chunker
   *   only embeds it and schedules dreaming (`preChunked`)
   * - longer text, and every append: sent to the chunker
   */
  async ingestText(input: IngestTextInput): Promise<IngestTextResult> {
    const { enqueued, ...result } = await this.storeText(input);
    if (!enqueued) {
      throw new ServiceUnavailableError(ENQUEUE_FAILED_MESSAGE);
    }
    return result;
  }

  /**
   * Ingests texts in order, with one result each. Targets that cannot work are
   * rejected before anything is stored. Later failures are reported per item,
   * and the request fails (503) only when no item was accepted.
   */
  async ingestTexts(
    scope: Pick<SourceTarget, "orgId" | "workspaceId" | "userId">,
    items: Omit<IngestTextInput, keyof typeof scope>[],
  ): Promise<BatchItemResult[]> {
    await this.checkBatchTargets(scope.workspaceId, items);
    const results: BatchItemResult[] = [];
    const failed = (error: BatchItemResult["error"]): BatchItemResult => ({
      sourceId: null,
      ingestionId: null,
      status: "failed",
      error,
    });
    const queueDown = {
      code: "SERVICE_UNAVAILABLE",
      message: ENQUEUE_FAILED_MESSAGE,
    };
    let queueFailed = false;
    for (const item of items) {
      // Each try waits for the queue's timeout, so one failure is enough. The
      // rest is not stored.
      if (queueFailed) {
        results.push(failed(queueDown));
        continue;
      }
      try {
        const { sourceId, ingestionId, enqueued } = await this.storeText({
          ...item,
          ...scope,
        });
        queueFailed = !enqueued;
        results.push({
          sourceId,
          ingestionId,
          status: enqueued ? "accepted" : "failed",
          error: enqueued ? null : queueDown,
        });
      } catch (err) {
        // The items before this one are already accepted, so report it
        if (!(err instanceof AppError)) {
          console.error("[MemoryIngest] Batch item failed:", err);
        }
        results.push(
          failed(
            err instanceof AppError
              ? { code: err.code, message: err.message }
              : {
                  code: "INTERNAL_ERROR",
                  message: "An unexpected error occurred.",
                },
          ),
        );
      }
    }
    if (queueFailed && results.every((result) => result.status === "failed")) {
      throw new ServiceUnavailableError(ENQUEUE_FAILED_MESSAGE);
    }
    return results;
  }

  /**
   * Every `sourceId` must exist, and `replace` cannot share its source with
   * another item: it would delete what the request itself just added.
   */
  private async checkBatchTargets(
    workspaceId: string,
    items: Pick<IngestTextInput, "sourceId" | "customId" | "mode">[],
  ): Promise<void> {
    const ids = [...new Set(items.flatMap((item) => item.sourceId ?? []))];
    const customIds = new Map<string, string | null>();
    if (ids.length > 0) {
      const rows = await db
        .select({ id: schema.sources.id, customId: schema.sources.customId })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.workspaceId, workspaceId),
            inArray(schema.sources.id, ids),
          ),
        );
      for (const row of rows) customIds.set(row.id, row.customId);
    }
    const uses = new Map<string, { count: number; replace: boolean }>();
    for (const [index, item] of items.entries()) {
      if (item.sourceId && !customIds.has(item.sourceId)) {
        throw new NotFoundError(`Source '${item.sourceId}' of item ${index}`);
      }
      // A source can be named by either ID
      const customId =
        item.customId ?? (item.sourceId && customIds.get(item.sourceId));
      const target = customId ? `custom:${customId}` : item.sourceId;
      if (!target) continue;
      const use = uses.get(target) ?? { count: 0, replace: false };
      use.count++;
      use.replace ||= item.mode === "replace";
      uses.set(target, use);
      if (use.replace && use.count > 1) {
        throw new ValidationError(
          `Item ${index} shares its source with another item, and one of them has mode "replace"`,
        );
      }
    }
  }

  /** Stores one text and queues it. `enqueued` is false if the queue is down. */
  private async storeText(
    input: IngestTextInput,
  ): Promise<IngestTextResult & { enqueued: boolean }> {
    const { scope, chunkId, released } = await this.withSource(
      input,
      async (tx, resolved) => {
        const { source, operation, released } = resolved;

        // Appends always go to the chunker, which may merge them into the
        // source's last chunk or drop them as duplicates
        const isFastPath =
          operation !== "append" && input.text.length <= FAST_PATH_CHAR_LIMIT;

        const [ingestion] = await tx
          .insert(schema.ingestions)
          .values({
            sourceId: source.id,
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            createdByUserId: input.userId,
            operation,
            sourceType: "inline_text",
            rawText: input.text,
            status: isFastPath ? "indexing" : "queued",
            totalChunks: isFastPath ? 1 : 0,
            taskType: input.taskType ?? "memory",
            dreaming: input.dreaming ?? "dynamic",
          })
          .returning({ id: schema.ingestions.id });

        const scope: IngestionJobScope = {
          orgId: input.orgId,
          workspaceId: input.workspaceId,
          sourceId: source.id,
          ingestionId: ingestion.id,
        };

        if (!isFastPath) {
          return { scope, chunkId: undefined, released };
        }

        const [chunk] = await tx
          .insert(schema.chunks)
          .values({
            orgId: scope.orgId,
            workspaceId: scope.workspaceId,
            sourceId: scope.sourceId,
            chunkIndex: await lockNextChunkIndex(tx, source.id),
            chunkStartOffset: 0,
            chunkEndOffset: input.text.length,
            rawText: input.text,
          })
          .returning({ id: schema.chunks.id });
        await tx.insert(schema.ingestionChunks).values({
          sourceId: scope.sourceId,
          ingestionId: scope.ingestionId,
          chunkId: chunk.id,
          chunkStartOffset: 0,
          chunkEndOffset: input.text.length,
          taskType: input.taskType ?? "memory",
          // Not dreamable until the chunker has indexed it and set the task's
          // dream status, so a running consolidation cannot claim it early
          dreamStatus: "skipped",
        });

        return { scope, chunkId: chunk.id, released };
      },
    );

    await releaseIngestionArtifacts(released);

    // Jobs are enqueued only after the rows they reference are committed
    const jobPayload: ChunkingJobData = chunkId
      ? { ...scope, sourceType: "inline_text", preChunked: true }
      : {
          ...scope,
          sourceType: "inline_text",
          rawTextInline: input.text,
          fileExtension: ".txt",
        };
    const enqueued = await this.enqueueOrFail(scope.ingestionId, () =>
      chunkingQueue.add(CHUNKING_QUEUE, jobPayload),
    );
    return {
      sourceId: scope.sourceId,
      ingestionId: scope.ingestionId,
      chunkId,
      enqueued,
    };
  }

  /**
   * Ingest file uploads. Without a source target, each file becomes its own
   * source. With `sourceId`/`customId`, every file is an ingestion of that one
   * source (the first file applies `mode`, later files append).
   *
   * Identical bytes already in the source are reported as `existing`.
   * Identical bytes elsewhere in the workspace reuse the stored raw file and,
   * for binary documents, the parsed Markdown, so Stage 2 is not paid twice.
   *
   * A file that cannot be queued is reported as `failed` next to the accepted
   * ones; the request itself fails (503) only when no file was accepted.
   */
  async ingestFiles(input: IngestFilesInput): Promise<FileIngestResult[]> {
    const results: FileIngestResult[] = [];
    const sharedTarget = Boolean(input.sourceId || input.customId);
    let sharedSourceId: string | undefined;

    for (const [index, file] of input.files.entries()) {
      const buffer = await file.arrayBuffer();
      const fileHash = await sha256Hex(buffer);
      const ext = getExtension(file.name);
      const isBinary = ext in BINARY_EXTENSIONS;

      const target: SourceTarget = sharedTarget
        ? {
            ...input,
            sourceId: sharedSourceId ?? input.sourceId,
            customId: sharedSourceId ? undefined : input.customId,
            mode: index === 0 ? input.mode : "append",
          }
        : {
            ...input,
            title: input.files.length === 1 ? input.title : undefined,
          };
      const tier: ParsingTier | null = isBinary
        ? (input.tier ?? "balanced")
        : null;

      const prepared = await this.prepareFileIngestion({
        input,
        target,
        file,
        buffer,
        fileHash,
        ext,
        isBinary,
        tier,
      });

      sharedSourceId = sharedTarget ? prepared.source.id : undefined;

      if (prepared.kind === "existing") {
        const enqueued =
          !prepared.upgrade ||
          (await this.enqueueUpgrade(
            {
              orgId: input.orgId,
              workspaceId: input.workspaceId,
              sourceId: prepared.source.id,
              ingestionId: prepared.ingestionId,
            },
            prepared.switched,
          ));
        results.push({
          fileName: file.name,
          sourceId: prepared.source.id,
          ingestionId: prepared.ingestionId,
          status: enqueued ? "existing" : "failed",
          parseCacheHit: false,
        });
        continue;
      }

      const scope: IngestionJobScope = {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        sourceId: prepared.source.id,
        ingestionId: prepared.ingestionId,
      };

      const enqueued = await this.enqueueOrFail(scope.ingestionId, () => {
        if (isBinary && !prepared.markdownStorageKey) {
          const jobPayload: DocumentParsingJobData = {
            ...scope,
            storageKey: prepared.rawStorageKey,
            fileName: file.name,
            fileExtension: ext,
            tier: input.tier ?? "balanced",
          };
          return documentParsingQueue.add(DOCUMENT_PARSING_QUEUE, jobPayload);
        }
        // Text file, or parse cache hit: chunk the stored Markdown directly
        const jobPayload: ChunkingJobData = {
          ...scope,
          sourceType: "text_file",
          storageKey: prepared.markdownStorageKey ?? prepared.rawStorageKey,
          fileName: file.name,
          fileExtension: prepared.markdownStorageKey ? ".md" : ext,
          cachedIngestionId: prepared.cachedIngestionId,
        };
        return chunkingQueue.add(CHUNKING_QUEUE, jobPayload);
      });

      results.push({
        fileName: file.name,
        sourceId: prepared.source.id,
        ingestionId: prepared.ingestionId,
        status: enqueued ? "processing" : "failed",
        parseCacheHit: Boolean(prepared.markdownStorageKey),
      });
    }

    if (results.every((result) => result.status === "failed")) {
      throw new ServiceUnavailableError(ENQUEUE_FAILED_MESSAGE);
    }
    return results;
  }

  /**
   * Enqueues the job of a committed ingestion. If the queue is unreachable the
   * ingestion is marked `failed` and false is returned: an in-flight row without
   * a job would never finish, and would make a retried upload look `existing`.
   */
  private async enqueueOrFail(
    ingestionId: string,
    enqueue: () => Promise<unknown>,
  ): Promise<boolean> {
    try {
      await enqueue();
      return true;
    } catch (err) {
      console.error(
        `[MemoryIngest] Failed to enqueue ingestion ${ingestionId}:`,
        err,
      );
      const now = new Date();
      await db
        .update(schema.ingestions)
        .set({
          status: "failed",
          errorMessage: ENQUEUE_FAILED_MESSAGE,
          completedAt: now,
          updatedAt: now,
        })
        .where(eq(schema.ingestions.id, ingestionId));
      return false;
    }
  }

  /**
   * Queues Stage 4 for an indexed ingestion that was just switched to
   * `memory` (`switched`), or whose earlier upgrade failed to schedule
   * dreaming. If that fails, a switch is undone so a retry can redo it, and
   * false is returned: like `enqueueOrFail`, the file is reported `failed`
   * and the rest of the batch goes on.
   */
  private async enqueueUpgrade(
    scope: IngestionJobScope,
    switched: boolean,
  ): Promise<boolean> {
    try {
      await chunkingQueue.add(CHUNKING_QUEUE, {
        ...scope,
        sourceType: "text_file",
        upgradeToMemory: true,
      });
      return true;
    } catch (err) {
      console.error(
        `[MemoryIngest] Failed to enqueue upgrade of ${scope.ingestionId}:`,
        err,
      );
      if (switched) {
        await db
          .update(schema.ingestions)
          .set({ taskType: "only_rag", updatedAt: new Date() })
          .where(eq(schema.ingestions.id, scope.ingestionId));
      }
      return false;
    }
  }

  /**
   * Resolves the source and inserts the ingestion row for one uploaded file.
   *
   * Object storage I/O never runs inside the database transaction: novel bytes
   * are uploaded first (under a pre-generated ingestion ID) and discarded if
   * the transaction does not commit. Reused parse-cache artifacts are locked
   * (`FOR KEY SHARE`) inside the transaction, so a concurrent `replace` cannot
   * delete their row, and then their objects, before this reference commits.
   */
  private async prepareFileIngestion(params: {
    input: IngestFilesInput;
    target: SourceTarget;
    file: File;
    buffer: ArrayBuffer;
    fileHash: string;
    ext: string;
    isBinary: boolean;
    tier: ParsingTier | null;
  }) {
    const { input, target, file, buffer, fileHash, ext, isBinary, tier } =
      params;

    // A second attempt only happens when the planned cache row vanished
    for (let attempt = 0; ; attempt++) {
      const ingestionId = crypto.randomUUID();
      const plannedCache =
        attempt === 0
          ? await this.findParseCache(db, input.workspaceId, fileHash, tier)
          : undefined;
      const uploadedKey = plannedCache
        ? undefined
        : await storageService.uploadFile(Buffer.from(buffer), file.name, {
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            ingestionId,
          });

      let prepared:
        | {
            kind: "existing";
            source: Source;
            ingestionId: string;
            released: ReleasedIngestion[];
            upgrade: boolean;
            switched: boolean;
          }
        | {
            kind: "new";
            source: Source;
            ingestionId: string;
            released: ReleasedIngestion[];
            rawStorageKey: string;
            markdownStorageKey: string | null;
            cachedIngestionId?: string;
          };
      try {
        prepared = await this.withSource(target, async (tx, resolved) => {
          const { source, operation, released } = resolved;

          const duplicate = await this.findLiveIngestionByHash(
            tx,
            source.id,
            fileHash,
            tier,
          );
          if (duplicate) {
            // An unfinished run picks the new task type up when it commits; a
            // finished one needs a job
            const wantsMemory = (input.taskType ?? "memory") === "memory";
            const [switched] = wantsMemory
              ? await tx
                  .update(schema.ingestions)
                  .set({
                    taskType: "memory",
                    dreaming: input.dreaming ?? "dynamic",
                    updatedAt: new Date(),
                  })
                  .where(
                    and(
                      eq(schema.ingestions.id, duplicate),
                      eq(schema.ingestions.taskType, "only_rag"),
                    ),
                  )
                  .returning({ status: schema.ingestions.status })
              : [];
            // A finished upgrade whose dreaming failed to schedule is retried
            const [stalled] =
              wantsMemory && !switched
                ? await tx
                    .select({ id: schema.ingestions.id })
                    .from(schema.ingestions)
                    .where(
                      and(
                        eq(schema.ingestions.id, duplicate),
                        eq(schema.ingestions.taskType, "memory"),
                        eq(schema.ingestions.status, "completed"),
                        eq(schema.ingestions.dreamingStatus, "failed"),
                      ),
                    )
                : [];
            return {
              kind: "existing" as const,
              source,
              ingestionId: duplicate,
              released,
              upgrade: switched?.status === "completed" || Boolean(stalled),
              switched: Boolean(switched),
            };
          }

          const cached = uploadedKey
            ? undefined
            : await this.findParseCache(tx, input.workspaceId, fileHash, tier, {
                lock: true,
              });
          const rawStorageKey = uploadedKey ?? cached?.rawStorageKey;
          if (!rawStorageKey) {
            throw new ParseCacheGoneError();
          }
          const reuseParse = isBinary && Boolean(cached?.parseReusable);
          // A reused `max` parse stays `max`, whatever tier was asked for
          const parsedTier = reuseParse ? (cached?.parsingTier ?? tier) : tier;
          // Chunks follow from the parsed text and the splitter the extension
          // selects, so both must match
          const reusableChunks =
            (reuseParse || (!isBinary && cached)) &&
            cached?.status === "completed" &&
            getExtension(cached.fileName ?? "") === ext;

          await tx.insert(schema.ingestions).values({
            id: ingestionId,
            sourceId: source.id,
            orgId: input.orgId,
            workspaceId: input.workspaceId,
            createdByUserId: input.userId,
            operation,
            sourceType: isBinary ? "binary_document" : "text_file",
            fileName: file.name,
            mimeType: isBinary
              ? BINARY_EXTENSIONS[ext][0]
              : file.type || "text/plain",
            fileSizeBytes: file.size,
            fileHash,
            rawStorageKey,
            convertedPdfStorageKey: reuseParse
              ? cached?.convertedPdfStorageKey
              : null,
            markdownStorageKey: reuseParse ? cached?.markdownStorageKey : null,
            parseMetadata: reuseParse
              ? { ...(cached?.parseMetadata ?? {}), parseCacheHit: true }
              : {},
            parsingTier: parsedTier,
            taskType: input.taskType ?? "memory",
            dreaming: input.dreaming ?? "dynamic",
          });

          return {
            kind: "new" as const,
            source,
            ingestionId,
            released,
            rawStorageKey,
            markdownStorageKey: reuseParse
              ? (cached?.markdownStorageKey ?? null)
              : null,
            cachedIngestionId: reusableChunks ? cached?.id : undefined,
          };
        });
      } catch (err) {
        if (uploadedKey) {
          await discardUploads([uploadedKey]);
        }
        if (err instanceof ParseCacheGoneError && attempt === 0) {
          continue;
        }
        throw err;
      }

      if (prepared.kind === "existing" && uploadedKey) {
        await discardUploads([uploadedKey]);
      }
      await releaseIngestionArtifacts(prepared.released);
      return prepared;
    }
  }

  /** Runs `work` in a transaction that resolves the target source first. */
  private withSource<Result>(
    target: SourceTarget,
    work: (tx: Transaction, resolved: ResolvedSource) => Promise<Result>,
  ): Promise<Result> {
    return db.transaction(async (tx) => {
      const resolved = await this.resolveSource(tx, target);
      const result = await work(tx, resolved);
      await recordDeletedMemories(tx, target, resolved.removed);
      return result;
    });
  }

  /**
   * Finds or creates the target source and decides the ingestion operation.
   * - `sourceId`: must exist in the workspace (404 otherwise).
   * - `customId`: reused when it exists, created otherwise.
   * - neither: a new source.
   * `replace` deletes the source's previous ingestions, chunks (cascading to
   * evidence) and claims (cascading to their edges), and resets the source's
   * metadata and summary, before the new run. An append's `metadata` is merged
   * into the source's and copied to the claims it already has.
   *
   * A new or replaced source without a `title` is left untitled: the chunker
   * titles it from its first chunk. Appends only change the title when `title`
   * is given.
   */
  private async resolveSource(
    tx: Transaction,
    target: SourceTarget,
  ): Promise<ResolvedSource> {
    let source: Source | undefined;

    if (target.sourceId) {
      [source] = await tx
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.id, target.sourceId),
            eq(schema.sources.workspaceId, target.workspaceId),
          ),
        )
        .limit(1);
      if (!source) {
        throw new NotFoundError(`Source '${target.sourceId}'`);
      }
    } else if (target.customId) {
      [source] = await tx
        .insert(schema.sources)
        .values(newSourceValues(target))
        .onConflictDoNothing({
          target: [schema.sources.workspaceId, schema.sources.customId],
          where: sql`${schema.sources.customId} IS NOT NULL`,
        })
        .returning();
      if (source) {
        return { source, operation: "create", released: [], removed: [] };
      }
      [source] = await tx
        .select()
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.workspaceId, target.workspaceId),
            eq(schema.sources.customId, target.customId),
          ),
        )
        .limit(1);
      if (!source) throw new SourceDeletedError();
    } else {
      [source] = await tx
        .insert(schema.sources)
        .values(newSourceValues(target))
        .returning();
      return { source, operation: "create", released: [], removed: [] };
    }

    if (target.mode === "replace") {
      // Lock the source before deleting its children, as the chunker does
      // (lockNextChunkIndex), so an indexing run cannot commit chunks between
      // these deletes and the two cannot deadlock.
      await tx
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(eq(schema.sources.id, source.id))
        .for("no key update");
      const removed = await tx
        .delete(schema.memoryClaims)
        .where(eq(schema.memoryClaims.sourceId, source.id))
        .returning({
          id: schema.memoryClaims.id,
          status: schema.memoryClaims.status,
        });
      await tx
        .delete(schema.chunks)
        .where(eq(schema.chunks.sourceId, source.id));
      const released = await tx
        .delete(schema.ingestions)
        .where(eq(schema.ingestions.sourceId, source.id))
        .returning({
          id: schema.ingestions.id,
          orgId: schema.ingestions.orgId,
          workspaceId: schema.ingestions.workspaceId,
        });

      // The new run replaces the source's content, so nothing derived from
      // the old content survives
      const [updated] = await tx
        .update(schema.sources)
        .set({
          title: target.title ?? null,
          summary: null,
          contentHash: null,
          contentLength: null,
          metadata: target.metadata ?? {},
          taskType: target.taskType ?? "memory",
          updatedAt: new Date(),
        })
        .where(eq(schema.sources.id, source.id))
        .returning();
      if (!updated) throw new SourceDeletedError();
      return { source: updated, operation: "replace", released, removed };
    }

    const [updated] = await tx
      .update(schema.sources)
      .set({
        taskType: target.taskType ?? "memory",
        ...(target.title ? { title: target.title } : {}),
        ...(target.metadata
          ? {
              metadata: sql`${schema.sources.metadata} || ${JSON.stringify(target.metadata)}::jsonb`,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.sources.id, source.id))
      .returning();
    if (!updated) throw new SourceDeletedError();
    if (target.metadata) {
      await syncClaimMetadata(tx, updated);
    }

    return {
      source: updated,
      operation: "append",
      released: [],
      removed: [],
    };
  }

  /**
   * A non-failed ingestion of the same bytes in this source, if any. Asking for
   * `max` when only `balanced` parses exist is not a duplicate.
   */
  private async findLiveIngestionByHash(
    tx: Transaction,
    sourceId: string,
    fileHash: string,
    tier: ParsingTier | null,
  ): Promise<string | undefined> {
    const rows = await tx
      .select({
        id: schema.ingestions.id,
        parsingTier: schema.ingestions.parsingTier,
      })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.sourceId, sourceId),
          eq(schema.ingestions.fileHash, fileHash),
          ne(schema.ingestions.status, "failed"),
        ),
      )
      .orderBy(desc(schema.ingestions.createdAt));
    return rows.find((row) => tier !== "max" || row.parsingTier !== "balanced")
      ?.id;
  }

  /**
   * Latest non-failed ingestion of identical bytes in the workspace with a
   * stored raw file, preferring one whose Markdown can be reused
   * (`parseReusable`): produced at the requested parsing tier or `max`, with no pages
   * the extractor failed to read. With `lock`, the row is held `FOR KEY SHARE`
   * until the transaction ends, so it cannot be deleted meanwhile.
   */
  private async findParseCache(
    executor: Database | Transaction,
    workspaceId: string,
    fileHash: string,
    tier: ParsingTier | null,
    options: { lock?: boolean } = {},
  ) {
    const { markdownStorageKey, parsingTier, parseMetadata } =
      schema.ingestions;
    const parseReusable = sql<boolean>`(
      ${markdownStorageKey} IS NOT NULL
      AND (${parsingTier} IS NOT DISTINCT FROM ${tier} OR ${parsingTier} = 'max')
      AND coalesce(${parseMetadata}->'failed_pages', '[]'::jsonb) = '[]'::jsonb
    )`;
    const query = executor
      .select({
        id: schema.ingestions.id,
        status: schema.ingestions.status,
        fileName: schema.ingestions.fileName,
        parsingTier,
        rawStorageKey: schema.ingestions.rawStorageKey,
        convertedPdfStorageKey: schema.ingestions.convertedPdfStorageKey,
        markdownStorageKey,
        parseMetadata,
        parseReusable,
      })
      .from(schema.ingestions)
      .where(
        and(
          eq(schema.ingestions.workspaceId, workspaceId),
          eq(schema.ingestions.fileHash, fileHash),
          ne(schema.ingestions.status, "failed"),
          isNotNull(schema.ingestions.rawStorageKey),
        ),
      )
      // A finished run is preferred: its chunks can be reused too
      .orderBy(
        desc(parseReusable),
        desc(sql`${schema.ingestions.status} = 'completed'`),
        desc(schema.ingestions.createdAt),
      )
      .limit(1);
    const [row] = await (options.lock ? query.for("key share") : query);
    return row;
  }
}

/**
 * Copies the source's metadata to its claims, which hold it for join-free
 * retrieval filtering. Call after updating the source in the same transaction:
 * that lock keeps the worker from adding claims with the old metadata
 * (`persistPendingClaims`). Claims are locked in ID order, as the mutation
 * engine does, so the two cannot deadlock.
 */
async function syncClaimMetadata(
  tx: Transaction,
  source: Source,
): Promise<void> {
  const { memoryClaims } = schema;
  const metadata = sql`${JSON.stringify(source.metadata)}::jsonb`;
  const outdated = and(
    eq(memoryClaims.sourceId, source.id),
    sql`${memoryClaims.metadata} IS DISTINCT FROM ${metadata}`,
  );
  await tx
    .select({ id: memoryClaims.id })
    .from(memoryClaims)
    .where(outdated)
    .orderBy(asc(memoryClaims.id))
    .for("no key update");
  await tx
    .update(memoryClaims)
    .set({ metadata: source.metadata, updatedAt: new Date() })
    .where(outdated);
}

function newSourceValues(target: SourceTarget) {
  return {
    orgId: target.orgId,
    workspaceId: target.workspaceId,
    customId: target.customId ?? null,
    createdByUserId: target.userId,
    title: target.title ?? null,
    metadata: target.metadata ?? {},
    taskType: target.taskType ?? "memory",
  };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const memoryIngestService = new MemoryIngestService();
