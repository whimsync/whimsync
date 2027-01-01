import { and, db, eq, inArray, schema } from "@whimsync/db";
import {
  type EmbedQuery,
  type SearchParams,
  type SearchResponse,
  SearchUnavailableError,
  searchMemories,
} from "@whimsync/retrieval";
import { embedQueryWithTimeout } from "../lib/embedding";
import { NotFoundError, ServiceUnavailableError } from "../lib/errors";

export class MemorySearchService {
  /** Hybrid search over one workspace. 404s when any id in `sourceIds` is not in it. */
  async search(
    params: SearchParams,
    embedQuery: EmbedQuery = embedQueryWithTimeout,
  ): Promise<SearchResponse> {
    const sourceIds = params.filters?.sourceIds
      ? [...new Set(params.filters.sourceIds)]
      : undefined;
    if (sourceIds) {
      if (sourceIds.length === 0) {
        return { results: [], degraded: false };
      }
      const found = await db
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.workspaceId, params.workspaceId),
            inArray(schema.sources.id, sourceIds),
          ),
        );
      if (found.length !== sourceIds.length) {
        throw new NotFoundError("Source");
      }
    }

    const normalizedParams: SearchParams = sourceIds
      ? { ...params, filters: { ...params.filters, sourceIds } }
      : params;

    try {
      return await searchMemories(normalizedParams, embedQuery);
    } catch (error) {
      if (error instanceof SearchUnavailableError) {
        throw new ServiceUnavailableError("Search is temporarily unavailable");
      }
      throw error;
    }
  }
}

export const memorySearchService = new MemorySearchService();
