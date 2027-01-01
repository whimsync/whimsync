import {
  and,
  asc,
  type Database,
  db,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import { metadataConditions, retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { NotFoundError } from "../lib/errors";
import type { ListChunksSchema, ListSourcesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";
import { recordDeletedMemories } from "./memoryChangeService";
import { releaseIngestionArtifacts } from "./storageCleanup";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const {
  sources,
  chunks,
  ingestions,
  memoryClaims,
  entities,
  entityRelationships,
} = schema;

type ListQuery = Omit<z.infer<typeof ListSourcesSchema>, "workspace">;
type ChunksQuery = Omit<z.infer<typeof ListChunksSchema>, "workspace">;

const sourceColumns = {
  id: sources.id,
  customId: sources.customId,
  title: sources.title,
  metadata: sources.metadata,
  taskType: sources.taskType,
  lastIngestedAt: sources.lastIngestedAt,
  createdAt: sources.createdAt,
  updatedAt: sources.updatedAt,
};

const count = sql<number>`count(*)::int`;

/** Adds counts and the latest ingestion, in one query each for all sources. */
async function withActivity<Row extends { id: string }>(
  workspaceId: string,
  rows: Row[],
) {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [memoryCounts, chunkCounts, latest] = await Promise.all([
    db
      .select({ sourceId: memoryClaims.sourceId, count })
      .from(memoryClaims)
      .where(
        and(
          retrievableClaims(workspaceId),
          inArray(memoryClaims.sourceId, ids),
        ),
      )
      .groupBy(memoryClaims.sourceId),
    db
      .select({ sourceId: chunks.sourceId, count })
      .from(chunks)
      .where(
        and(
          eq(chunks.workspaceId, workspaceId),
          eq(chunks.status, "completed"),
          inArray(chunks.sourceId, ids),
        ),
      )
      .groupBy(chunks.sourceId),
    db
      .selectDistinctOn([ingestions.sourceId], {
        sourceId: ingestions.sourceId,
        id: ingestions.id,
        status: ingestions.status,
        dreamingStatus: ingestions.dreamingStatus,
      })
      .from(ingestions)
      .where(
        and(
          eq(ingestions.workspaceId, workspaceId),
          inArray(ingestions.sourceId, ids),
        ),
      )
      .orderBy(
        ingestions.sourceId,
        desc(ingestions.createdAt),
        desc(ingestions.id),
      ),
  ]);
  const memoriesOf = new Map(memoryCounts.map((r) => [r.sourceId, r.count]));
  const chunksOf = new Map(chunkCounts.map((r) => [r.sourceId, r.count]));
  const latestOf = new Map(
    latest.map(({ sourceId, ...ingestion }) => [sourceId, ingestion]),
  );
  return rows.map((row) => ({
    ...row,
    activeMemoryCount: memoriesOf.get(row.id) ?? 0,
    chunkCount: chunksOf.get(row.id) ?? 0,
    latestIngestion: latestOf.get(row.id) ?? null,
  }));
}

/** Matches ids in a list of any length, which `inArray` parameters cannot. */
const idIn = (column: typeof entities.id, ids: string[]): SQL =>
  sql`${column} IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/** Entities named in relationships that the source's memories back. */
async function linkedEntityIds(tx: Transaction, sourceId: string) {
  const rows = await tx
    .selectDistinct({ id: entities.id })
    .from(entityRelationships)
    .innerJoin(
      memoryClaims,
      eq(memoryClaims.id, entityRelationships.sourceClaimId),
    )
    .innerJoin(
      entities,
      or(
        eq(entities.id, entityRelationships.subjectEntityId),
        eq(entities.id, entityRelationships.objectEntityId),
      ),
    )
    .where(eq(memoryClaims.sourceId, sourceId));
  return rows.map((row) => row.id);
}

/**
 * Deletes those of `ids` that no relationship names any more. They are locked
 * first and checked in a second statement, which sees relationships committed
 * in between. An entity locked by a running consolidation is about to be used
 * again, so it is skipped.
 */
async function deleteUnusedEntities(tx: Transaction, ids: string[]) {
  if (ids.length === 0) return;
  const locked = await tx
    .select({ id: entities.id })
    .from(entities)
    .where(idIn(entities.id, ids))
    .for("update", { skipLocked: true });
  if (locked.length === 0) return;
  const unusedAs = (column: "subject_entity_id" | "object_entity_id") =>
    sql`NOT EXISTS (SELECT 1 FROM ${entityRelationships} AS r WHERE r.workspace_id = ${entities.workspaceId} AND r.${sql.identifier(column)} = ${entities.id})`;
  await tx.delete(entities).where(
    and(
      idIn(
        entities.id,
        locked.map((row) => row.id),
      ),
      unusedAs("subject_entity_id"),
      unusedAs("object_entity_id"),
    ),
  );
}

export class SourceService {
  async getById(scope: WorkspaceScope, id: string) {
    const rows = await db
      .select({ ...sourceColumns, summary: sources.summary })
      .from(sources)
      .where(
        and(eq(sources.id, id), eq(sources.workspaceId, scope.workspaceId)),
      );
    const [source] = await withActivity(scope.workspaceId, rows);
    if (!source) throw new NotFoundError("Source");
    return source;
  }

  /** Without `summary`, which can be thousands of characters per source. */
  async list(scope: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({ ...sourceColumns, cursorAt: cursorTime(sources.updatedAt) })
      .from(sources)
      .where(
        and(
          // `org_id` leads the (scope, updated_at) index
          eq(sources.orgId, scope.orgId),
          eq(sources.workspaceId, scope.workspaceId),
          query.customId ? eq(sources.customId, query.customId) : undefined,
          query.taskType ? eq(sources.taskType, query.taskType) : undefined,
          ...metadataConditions(sources.metadata, query.metadata),
          afterCursor(sources.updatedAt, sources.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(sources.updatedAt, sources.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    return {
      sources: await withActivity(scope.workspaceId, items),
      nextCursor,
    };
  }

  /**
   * Deletes a source with its ingestions, chunks, memories and quotes (by
   * foreign key), the entities only it named, and its files. Memories of other
   * sources stay as they are: one that this source replaced is not restored,
   * and one that quoted it loses those quotes.
   */
  async delete(scope: WorkspaceScope, id: string): Promise<void> {
    const released = await db.transaction(async (tx) => {
      // The source is locked first, as indexing and `replace` do, and its
      // memories in id order, as the mutation engine does, to avoid deadlocks
      const [source] = await tx
        .select({ id: sources.id })
        .from(sources)
        .where(
          and(eq(sources.id, id), eq(sources.workspaceId, scope.workspaceId)),
        )
        .for("update");
      if (!source) throw new NotFoundError("Source");
      const memories = await tx
        .select({ id: memoryClaims.id, status: memoryClaims.status })
        .from(memoryClaims)
        .where(eq(memoryClaims.sourceId, id))
        .orderBy(asc(memoryClaims.id))
        .for("update");

      const entityIds = await linkedEntityIds(tx, id);
      const deleted = await tx
        .select({
          id: ingestions.id,
          orgId: ingestions.orgId,
          workspaceId: ingestions.workspaceId,
        })
        .from(ingestions)
        .where(eq(ingestions.sourceId, id));
      await tx.delete(sources).where(eq(sources.id, id));
      await deleteUnusedEntities(tx, entityIds);
      await recordDeletedMemories(tx, scope, memories);
      return deleted;
    });

    await releaseIngestionArtifacts(released);
  }

  /** The source's text in reading order, from a cursor or around one chunk. */
  async listChunks(scope: WorkspaceScope, id: string, query: ChunksQuery) {
    const inSource = and(
      eq(chunks.sourceId, id),
      eq(chunks.workspaceId, scope.workspaceId),
    );
    const read = (position: SQL | undefined, order: SQL, limit: number) =>
      db
        .select({
          id: chunks.id,
          chunkIndex: chunks.chunkIndex,
          text: chunks.rawText,
          headingPath: chunks.headingPath,
          startOffset: chunks.chunkStartOffset,
          endOffset: chunks.chunkEndOffset,
          offsetsApproximate: chunks.offsetsApproximate,
        })
        .from(chunks)
        .where(and(inSource, position))
        .orderBy(order)
        .limit(limit);
    // One extra row tells whether there is more to read
    const page = <Row extends { chunkIndex: number }>(
      rows: Row[],
      limit: number,
    ) => {
      const items = rows.slice(0, limit);
      const more = rows.length > limit;
      return {
        chunks: items,
        nextCursor: more ? String(items.at(-1)?.chunkIndex) : null,
      };
    };

    const [source] = await db
      .select({ id: sources.id })
      .from(sources)
      .where(
        and(eq(sources.id, id), eq(sources.workspaceId, scope.workspaceId)),
      );
    if (!source) throw new NotFoundError("Source");

    if (!query.around) {
      const position =
        query.cursor === undefined
          ? undefined
          : gt(chunks.chunkIndex, query.cursor);
      const rows = await read(
        position,
        asc(chunks.chunkIndex),
        query.limit + 1,
      );
      return page(rows, query.limit);
    }

    const [center] = await db
      .select({ index: chunks.chunkIndex })
      .from(chunks)
      .where(and(inSource, eq(chunks.id, query.around)));
    if (!center) throw new NotFoundError("Chunk");
    const { before = 2, after = 2 } = query;
    const [earlier, rest] = await Promise.all([
      before > 0
        ? read(
            lt(chunks.chunkIndex, center.index),
            desc(chunks.chunkIndex),
            before,
          )
        : [],
      read(
        gte(chunks.chunkIndex, center.index),
        asc(chunks.chunkIndex),
        after + 2,
      ),
    ]);
    const window = page(rest, after + 1);
    return { ...window, chunks: [...earlier.reverse(), ...window.chunks] };
  }
}

export const sourceService = new SourceService();
