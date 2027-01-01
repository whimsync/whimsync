import {
  and,
  db,
  eq,
  inArray,
  isNull,
  or,
  type SQL,
  schema,
  sql,
} from "@whimsync/db";
import { retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import { afterCursor, cursorTime, newestFirst, toPage } from "../lib/cursor";
import { ConflictError, NotFoundError, ValidationError } from "../lib/errors";
import type { ListConflictsSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";
import { lockMemory, retractMemories } from "./memoryLifecycleService";
import {
  memoryColumns,
  memoryReadService,
  quotesOf,
} from "./memoryReadService";

const claims = schema.memoryClaims;
const edges = schema.memoryRelationships;

type ListQuery = Omit<z.infer<typeof ListConflictsSchema>, "workspace">;

/** Current memories of the workspace that also match `condition`. */
const currentClaims = (workspaceId: string, condition?: SQL) =>
  db
    .select({ id: claims.id })
    .from(claims)
    .where(and(retrievableClaims(workspaceId), condition));

/**
 * The worker can record a pair in both directions. Only the edge found first
 * stands for the conflict, so its id and time do not change.
 */
const foundFirst = sql`NOT EXISTS (
  SELECT 1 FROM ${edges} AS r
  WHERE r.source_claim_id = ${edges.targetClaimId}
    AND r.target_claim_id = ${edges.sourceClaimId}
    AND r.relation = 'CONTRADICTS'
    AND r.tx_expired_at IS NULL
    AND (r.tx_created_at, r.id) < (${edges.txCreatedAt}, ${edges.id}))`;

/** Edges that are open conflicts, optionally those touching one source. */
export function openConflicts(scope: WorkspaceScope, sourceId?: string) {
  const { orgId, workspaceId } = scope;
  const fromSource = sourceId
    ? currentClaims(workspaceId, eq(claims.sourceId, sourceId))
    : undefined;
  return and(
    // `org_id` leads the (scope, relation) index
    eq(edges.orgId, orgId),
    eq(edges.workspaceId, workspaceId),
    eq(edges.relation, "CONTRADICTS"),
    isNull(edges.txExpiredAt),
    inArray(edges.sourceClaimId, currentClaims(workspaceId)),
    inArray(edges.targetClaimId, currentClaims(workspaceId)),
    fromSource &&
      or(
        inArray(edges.sourceClaimId, fromSource),
        inArray(edges.targetClaimId, fromSource),
      ),
    foundFirst,
  );
}

/** Memories by id, each with its quotes. */
async function memoriesWithQuotes(workspaceId: string, ids: string[]) {
  if (ids.length === 0) return new Map();
  const [memories, quotes] = await Promise.all([
    db
      .select(memoryColumns)
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(and(eq(claims.workspaceId, workspaceId), inArray(claims.id, ids))),
    quotesOf(workspaceId, ids),
  ]);
  return new Map(
    memories.map((memory) => [
      memory.id,
      {
        ...memory,
        evidence: quotes
          .filter((quote) => quote.claimId === memory.id)
          .map(({ claimId: _, ...quote }) => quote),
      },
    ]),
  );
}

export class ConflictService {
  /** Open conflicts between two current memories, newest first. */
  async list(scope: WorkspaceScope, query: ListQuery) {
    const { workspaceId } = scope;
    const rows = await db
      .select({
        id: edges.id,
        reason: edges.reason,
        foundAt: edges.txCreatedAt,
        memoryIds: sql<
          [string, string]
        >`jsonb_build_array(${edges.targetClaimId}, ${edges.sourceClaimId})`,
        cursorAt: cursorTime(edges.txCreatedAt),
      })
      .from(edges)
      .where(
        and(
          openConflicts(scope, query.sourceId),
          afterCursor(edges.txCreatedAt, edges.id, query.cursor),
        ),
      )
      .orderBy(...newestFirst(edges.txCreatedAt, edges.id))
      .limit(query.limit + 1);

    const { items, nextCursor } = toPage(rows, query.limit);
    const memories = await memoriesWithQuotes(workspaceId, [
      ...new Set(items.flatMap((item) => item.memoryIds)),
    ]);
    return {
      conflicts: items.flatMap(({ memoryIds, ...conflict }) => {
        const pair = memoryIds.flatMap((id) => memories.get(id) ?? []);
        // A memory deleted since the first query took the conflict with it
        return pair.length === 2 ? [{ ...conflict, memories: pair }] : [];
      }),
      nextCursor,
    };
  }

  /**
   * Keeps one memory of an open conflict and retracts the other, which closes
   * the conflict in both directions.
   */
  async resolve(
    scope: WorkspaceScope,
    id: string,
    keepMemoryId: string,
    reason?: string,
  ) {
    const retiredId = await db.transaction(async (tx) => {
      const readEdge = async () => {
        const [edge] = await tx
          .select({
            memoryIds: sql<
              [string, string]
            >`jsonb_build_array(${edges.sourceClaimId}, ${edges.targetClaimId})`,
            open: sql<boolean>`${edges.txExpiredAt} IS NULL`,
          })
          .from(edges)
          .where(
            and(
              eq(edges.id, id),
              eq(edges.workspaceId, scope.workspaceId),
              eq(edges.relation, "CONTRADICTS"),
            ),
          );
        if (!edge) throw new NotFoundError("Conflict");
        return edge;
      };

      const { memoryIds } = await readEdge();
      if (!memoryIds.includes(keepMemoryId)) {
        throw new ValidationError(
          "keepMemoryId must be one of the conflict's two memories",
        );
      }
      // In id order, as the mutation engine does, to avoid deadlocks
      const statuses: string[] = [];
      for (const memoryId of [...memoryIds].sort()) {
        statuses.push((await lockMemory(tx, scope, memoryId)).status);
      }
      // An edge only closes while one of its memories is locked, so from here
      // on it stays as it is
      const { open } = await readEdge();
      if (!open || statuses.some((status) => status !== "active")) {
        throw new ConflictError("This conflict is already closed.");
      }

      const [loserId] = memoryIds.filter((other) => other !== keepMemoryId);
      await retractMemories(
        tx,
        scope,
        [loserId],
        reason ?? `Conflicted with memory ${keepMemoryId}, which was kept.`,
      );
      return loserId;
    });
    const [kept, retired] = await Promise.all([
      memoryReadService.getById(scope, keepMemoryId),
      memoryReadService.getById(scope, retiredId),
    ]);
    return { id, kept, retired };
  }
}

export const conflictService = new ConflictService();
