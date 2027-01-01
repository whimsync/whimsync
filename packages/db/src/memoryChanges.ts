import { inArray, sql } from "drizzle-orm";
import { db } from "./client";
import * as schema from "./schema/index";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type MemoryChange = Pick<
  typeof schema.memoryChanges.$inferInsert,
  "orgId" | "workspaceId" | "memoryId" | "type" | "replacedByMemoryId"
>;

/** How far back the change log can be read. */
export const MEMORY_CHANGE_RETENTION_DAYS = 90;

/** Rows per statement: Postgres accepts at most 65,535 parameters. */
const BATCH_SIZE = 5000;

/**
 * Logs changes to memories, in the transaction that makes them. Call it last,
 * after every other write: it takes a lock on the workspace's log that lasts
 * until commit, so positions are handed out in commit order and a reader never
 * passes a position that is still to be committed. Locking rows after it could
 * deadlock with another writer that waits for the log.
 */
export async function recordMemoryChanges(
  tx: Transaction,
  changes: MemoryChange[],
): Promise<void> {
  const workspaceIds = [...new Set(changes.map((c) => c.workspaceId))].sort();
  for (const id of workspaceIds) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`memory_changes:${id}`}, 0))`,
    );
  }
  for (let i = 0; i < changes.length; i += BATCH_SIZE) {
    await tx
      .insert(schema.memoryChanges)
      .values(changes.slice(i, i + BATCH_SIZE));
  }
}

/**
 * Deletes log rows that can no longer be read. They are kept a day longer, so a
 * reader within the limit never meets a gap.
 */
export async function pruneMemoryChanges(): Promise<number> {
  const { position, changedAt } = schema.memoryChanges;
  for (let total = 0; ; ) {
    const old = db
      .select({ position })
      .from(schema.memoryChanges)
      .where(
        sql`${changedAt} < now() - make_interval(days => ${MEMORY_CHANGE_RETENTION_DAYS + 1})`,
      )
      .orderBy(changedAt)
      .limit(BATCH_SIZE);
    const deleted = await db
      .delete(schema.memoryChanges)
      .where(inArray(position, old))
      .returning({ position });
    total += deleted.length;
    if (deleted.length < BATCH_SIZE) return total;
  }
}
