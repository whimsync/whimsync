import { successResponse } from "../lib/apiResponse";
import { UnauthorizedError } from "../lib/errors";
import type { CreateMemorySchema, UploadMemorySchema } from "../schemas/memory";
import type { SearchSchema } from "../schemas/search";
import { memoryIngestService } from "../services/memoryIngestService";
import { memorySearchService } from "../services/memorySearchService";
import type { AppVariables, ValidatedContext } from "../types";

/** Reads the identity, org and workspace attached by the guard chain. */
function requireScope(c: {
  get<K extends keyof AppVariables>(key: K): AppVariables[K];
}) {
  const user = c.get("user");
  const orgId = c.get("orgId");
  const workspace = c.get("workspace");

  if (!user || !orgId || !workspace) {
    throw new UnauthorizedError(
      "Unauthorized: Missing identity, org or workspace context",
    );
  }

  return { userId: user.id, orgId, workspaceId: workspace.id };
}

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
}

export const memoryController = new MemoryController();
