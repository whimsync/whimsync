import {
  and,
  asc,
  type Database,
  db,
  eq,
  gt,
  gte,
  MEMORY_CHANGE_RETENTION_DAYS,
  recordMemoryChanges,
  schema,
  sql,
} from "@whimsync/db";
import type { z } from "zod";
import { encodeChangeCursor } from "../lib/changeCursor";
import { GoneError } from "../lib/errors";
import type { ListChangesSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type ListQuery = Omit<z.infer<typeof ListChangesSchema>, "workspace">;

const log = schema.memoryChanges;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Logs memories deleted with their source. Call it last in the transaction. A
 * memory still under review was never announced, so it is left out.
 */
export async function recordDeletedMemories(
  tx: Transaction,
  { orgId, workspaceId }: WorkspaceScope,
  memories: { id: string; status: string }[],
) {
  await recordMemoryChanges(
    tx,
    memories
      .filter((memory) => memory.status !== "pending_review")
      .map(({ id }) => ({
        orgId,
        workspaceId,
        memoryId: id,
        type: "deleted",
      })),
  );
}

export class MemoryChangeService {
  /**
   * Changes after `since`, oldest first. Positions follow commit order within
   * a workspace (`recordMemoryChanges`), so reading on from the last one misses
   * nothing. Without `since`, only the cursor of the current end is returned.
   */
  async list({ workspaceId }: WorkspaceScope, { since, limit }: ListQuery) {
    // The time first: the cursor below must not claim a later one than it read
    const [{ readAt, end }] = await db
      .select({
        readAt: sql<string>`now()`.mapWith(log.changedAt),
        end: sql<number>`coalesce(max(${log.position}), 0)`.mapWith(Number),
      })
      .from(log)
      .where(eq(log.workspaceId, workspaceId));
    if (!since) {
      const nextCursor = encodeChangeCursor({ position: end, at: readAt });
      return { changes: [], nextCursor, hasMore: false };
    }
    const oldest = readAt.getTime() - MEMORY_CHANGE_RETENTION_DAYS * DAY_MS;
    if (since.at.getTime() < oldest) {
      throw new GoneError(
        `Changes are kept for ${MEMORY_CHANGE_RETENTION_DAYS} days, and this is older. Get a new cursor by leaving out since, then read all memories again.`,
      );
    }

    const rows = await db
      .select({
        memoryId: log.memoryId,
        type: log.type,
        replacedByMemoryId: log.replacedByMemoryId,
        changedAt: log.changedAt,
        position: log.position,
      })
      .from(log)
      .where(
        and(
          eq(log.workspaceId, workspaceId),
          since.position === undefined
            ? gte(log.changedAt, since.at)
            : gt(log.position, since.position),
        ),
      )
      .orderBy(asc(log.position))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const hasMore = rows.length > limit;
    return {
      changes: page.map(({ position: _, ...change }) => change),
      nextCursor: encodeChangeCursor({
        position: last?.position ?? since.position ?? end,
        // Everything up to now was read, unless there is another page
        at: hasMore && last ? last.changedAt : readAt,
      }),
      hasMore,
    };
  }
}

export const memoryChangeService = new MemoryChangeService();
