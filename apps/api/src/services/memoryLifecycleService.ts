import {
  and,
  asc,
  db,
  eq,
  inArray,
  ne,
  recordMemoryChanges,
  retireEdges,
  schema,
  sql,
} from "@whimsync/db";
import { embedDocumentWithTimeout } from "../lib/embedding";
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "../lib/errors";
import type { MemoryCorrection } from "../schemas/memory";
import type { WorkspaceScope } from "../types";
import { memoryReadService } from "./memoryReadService";

const claims = schema.memoryClaims;

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Locks a memory, so a consolidation cannot replace it at the same time. */
export async function lockMemory(
  tx: Transaction,
  scope: WorkspaceScope,
  id: string,
) {
  const [row] = await tx
    .select({
      claim: claims,
      expired: sql<boolean>`coalesce(${claims.forgetAfter} <= now(), false)`,
    })
    .from(claims)
    .where(
      and(
        eq(claims.id, id),
        eq(claims.workspaceId, scope.workspaceId),
        ne(claims.status, "pending_review"),
      ),
    )
    .for("no key update");
  if (!row) throw new NotFoundError("Memory");
  const { claim, expired } = row;
  return {
    claim,
    status: claim.status === "active" && expired ? "expired" : claim.status,
  };
}

/** Retracts locked, active memories. Last in its transaction: it logs. */
export async function retractMemories(
  tx: Transaction,
  scope: WorkspaceScope,
  ids: string[],
  reason: string | null,
) {
  await tx
    .update(claims)
    .set({
      status: "retracted",
      retractionReason: reason,
      updatedAt: sql`now()`,
    })
    .where(inArray(claims.id, ids));
  await retireEdges(tx, scope.workspaceId, ids);
  await recordMemoryChanges(
    tx,
    ids.map((id) => ({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      memoryId: id,
      type: "retracted",
    })),
  );
}

function requireActive(status: string, action: string) {
  if (status !== "active") {
    throw new ConflictError(
      `Only an active memory can be ${action}. This one is ${status}.`,
    );
  }
}

const sameTime = (a: Date | null, b: Date | null) =>
  a?.getTime() === b?.getTime();

export class MemoryLifecycleService {
  /**
   * Retracts a memory, keeping it, its quotes and its history. Forgetting a
   * retracted memory again changes nothing.
   */
  async forget(scope: WorkspaceScope, id: string, reason?: string) {
    await db.transaction(async (tx) => {
      const { status } = await lockMemory(tx, scope, id);
      if (status === "retracted") return;
      requireActive(status, "forgotten");
      await retractMemories(tx, scope, [id], reason ?? null);
    });
    return memoryReadService.getById(scope, id);
  }

  /**
   * Retracts many memories by the rules of `forget`, with one result per
   * distinct id. Ids that cannot be forgotten do not stop the others.
   */
  async forgetMany(scope: WorkspaceScope, ids: string[], reason?: string) {
    const unique = [...new Set(ids)];
    const statuses = await db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: claims.id,
          status: sql<
            Exclude<typeof claims.$inferSelect.status, "pending_review">
          >`CASE WHEN ${claims.status} = 'active' AND ${claims.forgetAfter} <= now() THEN 'expired' ELSE ${claims.status}::text END`,
        })
        .from(claims)
        .where(
          and(
            inArray(claims.id, unique),
            eq(claims.workspaceId, scope.workspaceId),
            ne(claims.status, "pending_review"),
          ),
        )
        // In id order, as the mutation engine does, to avoid deadlocks
        .orderBy(asc(claims.id))
        .for("no key update");
      const active = rows.filter((row) => row.status === "active");
      if (active.length > 0) {
        await retractMemories(
          tx,
          scope,
          active.map((row) => row.id),
          reason ?? null,
        );
      }
      return new Map(rows.map((row) => [row.id, row.status]));
    });
    return unique.map((id) => {
      const status = statuses.get(id);
      if (!status) return { id, result: "not_found" as const };
      if (status === "active") return { id, result: "forgotten" as const };
      if (status === "retracted") {
        return { id, result: "already_forgotten" as const };
      }
      return { id, result: "not_active" as const, status };
    });
  }

  /**
   * Replaces a memory with a corrected one and returns the new one. It starts
   * without quotes or relationships: those describe the old content.
   */
  async correct(
    scope: WorkspaceScope,
    id: string,
    { reason, ...changes }: MemoryCorrection,
  ) {
    // Checked again once locked. Here it saves an embedding call.
    const current = await memoryReadService.getById(scope, id);
    requireActive(current.status, "corrected");
    const embedding =
      changes.content !== undefined && changes.content !== current.content
        ? await embedDocumentWithTimeout(changes.content).catch((error) => {
            console.error("[MemoryLifecycle] Embedding failed", error);
            throw new ServiceUnavailableError(
              "The correction could not be embedded. Try again later.",
            );
          })
        : undefined;

    const correctedId = await db.transaction(async (tx) => {
      // The source first, as elsewhere. Sharing it keeps an append from
      // changing the metadata copied below.
      const [source] = await tx
        .select({ metadata: schema.sources.metadata })
        .from(schema.sources)
        .where(eq(schema.sources.id, current.sourceId))
        .for("share");
      if (!source) throw new NotFoundError("Memory");
      const { claim, status } = await lockMemory(tx, scope, id);
      requireActive(status, "corrected");

      const next = {
        content: changes.content ?? claim.content,
        kind: changes.kind ?? claim.kind,
        // `null` clears a time, so only `undefined` keeps it
        occurredAt:
          changes.occurredAt === undefined
            ? claim.occurredAt
            : changes.occurredAt,
        forgetAfter:
          changes.forgetAfter === undefined
            ? claim.forgetAfter
            : changes.forgetAfter,
      };
      if (
        next.content === claim.content &&
        next.kind === claim.kind &&
        sameTime(next.occurredAt, claim.occurredAt) &&
        sameTime(next.forgetAfter, claim.forgetAfter)
      ) {
        throw new ValidationError("The correction changes nothing");
      }

      const [corrected] = await tx
        .insert(claims)
        .values({
          ...next,
          orgId: claim.orgId,
          workspaceId: claim.workspaceId,
          sourceId: claim.sourceId,
          status: "active",
          isUserCorrection: true,
          categories: claim.categories,
          metadata: source.metadata,
          embedding: embedding ?? claim.embedding,
        })
        .returning({ id: claims.id });
      await tx
        .update(claims)
        .set({ status: "superseded", updatedAt: sql`now()` })
        .where(eq(claims.id, id));
      await retireEdges(tx, scope.workspaceId, [id]);
      await tx.insert(schema.memoryRelationships).values({
        orgId: claim.orgId,
        workspaceId: claim.workspaceId,
        sourceClaimId: corrected.id,
        targetClaimId: id,
        relation: "UPDATES",
        reason: reason ?? null,
        validAt: sql`now()`,
      });
      const inScope = { orgId: claim.orgId, workspaceId: claim.workspaceId };
      await recordMemoryChanges(tx, [
        { ...inScope, memoryId: corrected.id, type: "created" },
        {
          ...inScope,
          memoryId: id,
          type: "replaced",
          replacedByMemoryId: corrected.id,
        },
      ]);
      return corrected.id;
    });
    return memoryReadService.getById(scope, correctedId);
  }
}

export const memoryLifecycleService = new MemoryLifecycleService();
