import {
  and,
  db,
  eq,
  inArray,
  type SQL,
  type SQLWrapper,
  schema,
  sql,
} from "@whimsync/db";

/** Optional request filters. A row must match all of them. */
export interface SearchFilters {
  /** Search only. Includes retained claims past their useful lifetime. */
  includeExpired?: boolean;
  sourceIds?: string[];
  /** Top-level metadata keys and the exact values they must have. */
  metadata?: Record<string, unknown>;
}

/** Fail closed for an empty list so callers never widen to all sources by mistake. */
function sourceConditions(
  column: SQLWrapper,
  sourceIds: SearchFilters["sourceIds"],
): SQL[] {
  if (sourceIds === undefined) return [];
  if (sourceIds.length === 0) return [sql`false`];
  return [inArray(column, sourceIds)];
}

/**
 * `@>` lets the GIN index serve the match, but accepts partial objects and
 * arrays, so those values are also compared for equality.
 */
export function metadataConditions(
  column: SQLWrapper,
  metadata: SearchFilters["metadata"],
): SQL[] {
  const entries = Object.entries(metadata ?? {});
  if (entries.length === 0) return [];
  return [
    sql`${column} @> ${JSON.stringify(metadata)}::jsonb`,
    ...entries
      .filter(([, value]) => value !== null && typeof value === "object")
      .map(
        ([key, value]) =>
          sql`${column} -> ${key}::text = ${JSON.stringify(value)}::jsonb`,
      ),
  ];
}

export function claimFilterConditions(filters: SearchFilters = {}): SQL[] {
  return [
    ...sourceConditions(schema.memoryClaims.sourceId, filters.sourceIds),
    ...metadataConditions(schema.memoryClaims.metadata, filters.metadata),
  ];
}

/** Chunks have no metadata of their own: their source's is matched. */
export function chunkFilterConditions(
  workspaceId: string,
  filters: SearchFilters = {},
): SQL[] {
  const metadata = metadataConditions(
    schema.sources.metadata,
    filters.metadata,
  );
  return [
    ...sourceConditions(schema.chunks.sourceId, filters.sourceIds),
    ...(metadata.length > 0
      ? [
          inArray(
            schema.chunks.sourceId,
            db
              .select({ id: schema.sources.id })
              .from(schema.sources)
              .where(
                and(eq(schema.sources.workspaceId, workspaceId), ...metadata),
              ),
          ),
        ]
      : []),
  ];
}
