import {
  aliasedTable,
  and,
  asc,
  db,
  eq,
  gt,
  inArray,
  isNull,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { NotFoundError } from "../lib/errors";
import type { GetEntitySchema, ListEntitiesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

const { entities, entityRelationships, memoryClaims } = schema;

type ListQuery = Omit<z.infer<typeof ListEntitiesSchema>, "workspace">;
type GetQuery = Omit<z.infer<typeof GetEntitySchema>, "workspace">;

const entityColumns = {
  id: entities.id,
  name: entities.canonicalName,
  type: entities.type,
  aliases: entities.aliases,
  firstSeenAt: entities.firstSeenAt,
  lastSeenAt: entities.lastSeenAt,
};

/**
 * Current memories with an open relationship that names the entity. Written
 * with aliases: Drizzle drops table names from columns in a selected
 * expression. The conditions on `c` are those of `retrievableClaims`.
 */
const memoriesNaming = (workspaceId: string, entityId: SQL) => {
  const by = (column: "subject_entity_id" | "object_entity_id") => sql`
    SELECT r.source_claim_id FROM ${entityRelationships} r
    JOIN ${memoryClaims} c ON c.id = r.source_claim_id
    WHERE r.workspace_id = ${workspaceId} AND r.${sql.identifier(column)} = ${entityId}
      AND r.tx_expired_at IS NULL AND c.status = 'active'
      AND (c.forget_after IS NULL OR c.forget_after > now())`;
  return sql`${by("subject_entity_id")} UNION ${by("object_entity_id")}`;
};

const listedEntity = sql.raw('"entities"."id"');
const memoryCount = (workspaceId: string) =>
  sql<number>`(SELECT count(*)::int FROM (${memoriesNaming(workspaceId, listedEntity)}) named)`;

/** Matches part of the name or of an alias, ignoring case. */
function nameContains(name: string): SQL | undefined {
  const pattern = `%${schema.normalizeEntityName(name).replace(/[\\%_]/g, "\\$&")}%`;
  return or(
    sql`${entities.normalizedName} LIKE ${pattern}`,
    sql`EXISTS (SELECT 1 FROM unnest(${entities.aliases}) AS alias WHERE lower(alias) LIKE ${pattern})`,
  );
}

export class EntityService {
  /**
   * Entities named by a current memory, by name. Rows outlive their memories,
   * so the others are left out.
   */
  async list({ workspaceId }: WorkspaceScope, query: ListQuery) {
    const rows = await db
      .select({
        ...entityColumns,
        memoryCount: memoryCount(workspaceId),
        normalizedName: entities.normalizedName,
      })
      .from(entities)
      .where(
        and(
          eq(entities.workspaceId, workspaceId),
          query.type ? eq(entities.type, query.type) : undefined,
          query.name ? nameContains(query.name) : undefined,
          // Unique within the workspace, and never changed
          query.cursor ? gt(entities.normalizedName, query.cursor) : undefined,
          sql`EXISTS (${memoriesNaming(workspaceId, listedEntity)})`,
        ),
      )
      .orderBy(asc(entities.normalizedName))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      entities: page.map(({ normalizedName: _, ...entity }) => entity),
      nextCursor:
        last && rows.length > query.limit
          ? Buffer.from(last.normalizedName).toString("base64url")
          : null,
    };
  }

  /**
   * One entity with a page of its current memories, and the relationships
   * those memories state about it.
   */
  async getById({ workspaceId }: WorkspaceScope, id: string, query: GetQuery) {
    const [entity] = await db
      .select({ ...entityColumns, memoryCount: memoryCount(workspaceId) })
      .from(entities)
      .where(and(eq(entities.id, id), eq(entities.workspaceId, workspaceId)));
    if (!entity) throw new NotFoundError("Entity");

    const rows = await db
      .select({
        id: memoryClaims.id,
        sourceId: memoryClaims.sourceId,
        sourceTitle: schema.sources.title,
        content: memoryClaims.content,
        kind: memoryClaims.kind,
        occurredAt: memoryClaims.occurredAt,
        recordedAt: memoryClaims.recordedAt,
        cursorAt: cursorTime(memoryClaims.recordedAt),
      })
      .from(memoryClaims)
      .innerJoin(schema.sources, eq(schema.sources.id, memoryClaims.sourceId))
      .where(
        and(
          eq(memoryClaims.workspaceId, workspaceId),
          sql`${memoryClaims.id} IN (${memoriesNaming(workspaceId, sql`${id}`)})`,
          afterCursor(memoryClaims.recordedAt, memoryClaims.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(memoryClaims.recordedAt, memoryClaims.id))
      .limit(query.limit + 1);
    const { items: memories, nextCursor } = toPage(rows, query.limit);

    const subject = aliasedTable(entities, "subject");
    const object = aliasedTable(entities, "object");
    const r = entityRelationships;
    const relationships = await db
      .select({
        id: r.id,
        memoryId: r.sourceClaimId,
        subject: { entityId: subject.id, name: subject.canonicalName },
        predicate: r.predicate,
        object: {
          // Null while objects are stored as plain text
          entityId: r.objectEntityId,
          name: sql<string>`coalesce(${object.canonicalName}, ${r.objectLiteral})`,
        },
        context: r.context,
        reason: r.reason,
        validAt: r.validAt,
      })
      .from(r)
      .innerJoin(subject, eq(subject.id, r.subjectEntityId))
      .leftJoin(object, eq(object.id, r.objectEntityId))
      .where(
        and(
          eq(r.workspaceId, workspaceId),
          isNull(r.txExpiredAt),
          or(eq(r.subjectEntityId, id), eq(r.objectEntityId, id)),
          inArray(
            r.sourceClaimId,
            memories.map((memory) => memory.id),
          ),
        ),
      )
      .orderBy(asc(r.txCreatedAt), asc(r.id));
    return { entity, memories, relationships, nextCursor };
  }
}

export const entityService = new EntityService();
