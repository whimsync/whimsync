import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type {
  CorrectMemorySchema,
  CreateMemoriesSchema,
  CreateMemorySchema,
  ForgetMemoriesSchema,
  ForgetMemorySchema,
  UploadMemorySchema,
} from "../schemas/memory";
import type {
  IdParamSchema,
  ListChangesSchema,
  ListMemoriesSchema,
} from "../schemas/read";
import type { SearchSchema } from "../schemas/search";
import { memoryChangeService } from "../services/memoryChangeService";
import { memoryIngestService } from "../services/memoryIngestService";
import { memoryLifecycleService } from "../services/memoryLifecycleService";
import { memoryReadService } from "../services/memoryReadService";
import { memorySearchService } from "../services/memorySearchService";
import type { ValidatedContext, ValidatedIdContext } from "../types";

export class MemoryController {
  /**
   * Plain text ingestion path (`POST /v1/memories`).
   * Routes to the fast path or the chunking pipeline based on length.
   */
  async ingestText(c: ValidatedContext<"json", typeof CreateMemorySchema>) {
    const scope = requireScope(c);
    const body = c.req.valid("json");

    const result = await memoryIngestService.ingestText({
      ...scope,
      text: body.text,
      sourceId: body.sourceId,
      customId: body.customId,
      mode: body.mode,
      title: body.title,
      metadata: body.metadata,
      taskType: body.taskType,
      dreaming: body.dreaming,
    });

    return successResponse(
      c,
      result.chunkId
        ? "Chunk ingested and queued for indexing"
        : "Text ingestion started",
      {
        sourceId: result.sourceId,
        ingestionId: result.ingestionId,
        chunkId: result.chunkId,
        status: "accepted",
      },
      202,
    );
  }

  /** Many texts, with one result each (`POST /v1/memories/batch`). */
  async ingestTexts(c: ValidatedContext<"json", typeof CreateMemoriesSchema>) {
    const results = await memoryIngestService.ingestTexts(
      requireScope(c),
      c.req.valid("json").items,
    );
    return successResponse(c, "Batch processed", { results }, 202);
  }

  /** Retracts many memories (`POST /v1/memories/batch/forget`). */
  async forgetMany(c: ValidatedContext<"json", typeof ForgetMemoriesSchema>) {
    const { ids, reason } = c.req.valid("json");
    const results = await memoryLifecycleService.forgetMany(
      requireScope(c),
      ids,
      reason,
    );
    return successResponse(c, "Batch processed", { results });
  }

  /**
   * File upload path (`POST /v1/memories/upload`).
   * Accepts multipart/form-data with a 'file' field (can be multiple).
   */
  async ingestFiles(c: ValidatedContext<"form", typeof UploadMemorySchema>) {
    const scope = requireScope(c);
    const body = c.req.valid("form");

    const results = await memoryIngestService.ingestFiles({
      ...scope,
      files: body.file,
      sourceId: body.sourceId,
      customId: body.customId,
      mode: body.mode,
      title: body.title,
      metadata: body.metadata,
      tier: body.tier,
      taskType: body.taskType,
      dreaming: body.dreaming,
    });

    return successResponse(c, "Files uploaded", { results }, 202);
  }

  /** Hybrid search over claims and chunks (`POST /v1/memories/search`). */
  async search(c: ValidatedContext<"json", typeof SearchSchema>) {
    const { workspaceId } = requireScope(c);
    const body = c.req.valid("json");

    const data = await memorySearchService.search({
      workspaceId,
      query: body.query,
      limit: body.limit,
      ranking: body.ranking,
      allocation: body.allocation,
      relatedLimit: body.relatedLimit,
      filters: {
        includeExpired: body.filters?.includeExpired,
        sourceIds: body.sourceIds,
        metadata: body.filters?.metadata,
      },
    });

    return successResponse(c, "Search completed", data);
  }

  /** Lists memories, newest first (`GET /v1/memories`). */
  async list(c: ValidatedContext<"query", typeof ListMemoriesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await memoryReadService.list(requireScope(c), query);
    return successResponse(c, "Memories retrieved", data);
  }

  /** What changed since a time or cursor (`GET /v1/memories/changes`). */
  async listChanges(c: ValidatedContext<"query", typeof ListChangesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await memoryChangeService.list(requireScope(c), query);
    return successResponse(c, "Changes retrieved", data);
  }

  /** Opens one memory (`GET /v1/memories/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await memoryReadService.getById(requireScope(c), id);
    return successResponse(c, "Memory retrieved", data);
  }

  /** The quotes behind a memory (`GET /v1/memories/:id/evidence`). */
  async getEvidence(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const evidence = await memoryReadService.getEvidence(requireScope(c), id);
    return successResponse(c, "Evidence retrieved", { evidence });
  }

  /** All versions of a memory (`GET /v1/memories/:id/history`). */
  async getHistory(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await memoryReadService.getHistory(requireScope(c), id);
    return successResponse(c, "Memory history retrieved", data);
  }

  /** Replaces a memory with a corrected one (`PATCH /v1/memories/:id`). */
  async correct(c: ValidatedIdContext<"json", typeof CorrectMemorySchema>) {
    const { workspace: _, ...correction } = c.req.valid("json");
    const data = await memoryLifecycleService.correct(
      requireScope(c),
      c.req.valid("param").id,
      correction,
    );
    return successResponse(c, "Memory corrected", data);
  }

  /** Retracts a memory (`POST /v1/memories/:id/forget`). */
  async forget(c: ValidatedIdContext<"json", typeof ForgetMemorySchema>) {
    const data = await memoryLifecycleService.forget(
      requireScope(c),
      c.req.valid("param").id,
      c.req.valid("json").reason,
    );
    return successResponse(c, "Memory forgotten", data);
  }
}

export const memoryController = new MemoryController();
