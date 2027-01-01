import {
  and,
  asc,
  db,
  eq,
  inArray,
  lte,
  ne,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import { metadataConditions, retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { NotFoundError } from "../lib/errors";
import type { ListMemoriesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

const claims = schema.memoryClaims;

type ListQuery = Omit<z.infer<typeof ListMemoriesSchema>, "workspace">;
type VisibleStatus = ListQuery["status"];

/** Active claims past `forget_after`, which the expiry job has not reached. */
const dueForExpiry = and(
  eq(claims.status, "active"),
  lte(claims.forgetAfter, sql`now()`),
);

export const memoryColumns = {
  id: claims.id,
  sourceId: claims.sourceId,
  sourceTitle: schema.sources.title,
  content: claims.content,
  kind: claims.kind,
  status: sql<VisibleStatus>`CASE WHEN ${dueForExpiry} THEN 'expired' ELSE ${claims.status}::text END`,
  retractionReason: claims.retractionReason,
  confidence: claims.confidence,
  categories: claims.categories,
  isUserCorrection: claims.isUserCorrection,
  metadata: claims.metadata,
  occurredAt: claims.occurredAt,
  forgetAfter: claims.forgetAfter,
  recordedAt: claims.recordedAt,
  updatedAt: claims.updatedAt,
};

/** Versions returned by one history request. */
const MAX_HISTORY_VERSIONS = 200;

/** Claims of the workspace that may be shown, whatever became of them. */
const visibleClaim = (scope: WorkspaceScope, id: string) =>
  and(
    eq(claims.id, id),
    eq(claims.workspaceId, scope.workspaceId),
    ne(claims.status, "pending_review"),
  );

function statusCondition(
  workspaceId: string,
  status: VisibleStatus,
): SQL | undefined {
  if (status === "active") return retrievableClaims(workspaceId);
  if (status === "expired") {
    return or(eq(claims.status, "expired"), dueForExpiry);
  }
  return eq(claims.status, status);
}

/** Verbatim quotes of several memories, in reading order. */
export function quotesOf(workspaceId: string, claimIds: string[]) {
  const { evidence, chunks, sources } = schema;
  return db
    .select({
      claimId: evidence.claimId,
      id: evidence.id,
      excerpt: evidence.excerpt,
      chunkId: evidence.chunkId,
      startOffset: evidence.startOffset,
      endOffset: evidence.endOffset,
      bboxes: evidence.bboxes,
      confidence: evidence.confidence,
      // The chunk's source: a replacement keeps quotes from the memory it
      // replaced, which may belong to another source
      sourceId: chunks.sourceId,
      sourceTitle: sources.title,
    })
    .from(evidence)
    .innerJoin(chunks, eq(chunks.id, evidence.chunkId))
    .innerJoin(sources, eq(sources.id, chunks.sourceId))
    .where(
      and(
        inArray(evidence.claimId, claimIds),
        eq(chunks.workspaceId, workspaceId),
      ),
    )
    .orderBy(
      asc(chunks.sourceId),
      asc(chunks.chunkIndex),
      asc(evidence.startOffset),
      asc(evidence.id),
    );
}

export class MemoryReadService {
  async getById(scope: WorkspaceScope, id: string) {
    const [memory] = await db
      .select(memoryColumns)
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(visibleClaim(scope, id));
    if (!memory) throw new NotFoundError("Memory");
    return memory;
  }

  async list(scope: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({ ...memoryColumns, cursorAt: cursorTime(claims.recordedAt) })
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(
        and(
          // `org_id` leads the (scope, status, recorded_at) index
          eq(claims.orgId, scope.orgId),
          eq(claims.workspaceId, scope.workspaceId),
          statusCondition(scope.workspaceId, query.status),
          query.kind ? eq(claims.kind, query.kind) : undefined,
          query.sourceId ? eq(claims.sourceId, query.sourceId) : undefined,
          ...metadataConditions(claims.metadata, query.metadata),
          afterCursor(claims.recordedAt, claims.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(claims.recordedAt, claims.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    return { memories: items, nextCursor };
  }

  /** Verbatim quotes only: a memory without any has an empty list. */
  async getEvidence(scope: WorkspaceScope, id: string) {
    const [memory] = await db
      .select({ id: claims.id })
      .from(claims)
      .where(visibleClaim(scope, id));
    if (!memory) throw new NotFoundError("Memory");

    const quotes = await quotesOf(scope.workspaceId, [id]);
    return quotes.map(({ claimId: _, ...quote }) => quote);
  }

  /**
   * Every version connected to a memory by `UPDATES` edges (from the new claim
   * to the one it replaced), whichever version was asked for. `UNION` drops
   * repeats, which also ends cycles.
   */
  async getHistory(scope: WorkspaceScope, id: string) {
    await this.getById(scope, id);
    const edges = schema.memoryRelationships;
    const updates = sql`e.workspace_id = ${scope.workspaceId} AND e.relation = 'UPDATES'`;
    const found = await db.execute<{ id: string }>(sql`
      WITH RECURSIVE versions(id) AS (
        SELECT ${id}::uuid
        UNION
        SELECT next.id FROM versions v CROSS JOIN LATERAL (
          SELECT e.target_claim_id AS id FROM ${edges} e
          WHERE e.source_claim_id = v.id AND ${updates}
          UNION ALL
          SELECT e.source_claim_id AS id FROM ${edges} e
          WHERE e.target_claim_id = v.id AND ${updates}
        ) next
      )
      SELECT id FROM versions LIMIT ${MAX_HISTORY_VERSIONS + 1}`);
    // Closest versions first, so the limit drops the farthest
    const ids = found.slice(0, MAX_HISTORY_VERSIONS).map((row) => row.id);

    const [versions, replacements] = await Promise.all([
      db
        .select(memoryColumns)
        .from(claims)
        .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
        .where(
          and(
            inArray(claims.id, ids),
            eq(claims.workspaceId, scope.workspaceId),
            ne(claims.status, "pending_review"),
          ),
        )
        .orderBy(asc(claims.recordedAt), asc(claims.id)),
      db
        .select({
          memoryId: edges.sourceClaimId,
          replacedMemoryId: edges.targetClaimId,
          reason: edges.reason,
          // Written with the change and never updated, unlike `updated_at`
          replacedAt: edges.txCreatedAt,
        })
        .from(edges)
        .where(
          and(
            eq(edges.workspaceId, scope.workspaceId),
            eq(edges.relation, "UPDATES"),
            inArray(edges.sourceClaimId, ids),
            inArray(edges.targetClaimId, ids),
          ),
        )
        .orderBy(asc(edges.txCreatedAt), asc(edges.id)),
    ]);
    return { versions, replacements, truncated: found.length > ids.length };
  }
}

export const memoryReadService = new MemoryReadService();
