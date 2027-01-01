import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { db } from "./client";
import * as schema from "./schema/index";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Closes the active edges of claims that stop being current. Call it in the
 * transaction that changes their status, with the claims locked. `UPDATES`
 * edges are kept: they are the version history. The others describe active
 * claims only.
 */
export async function retireEdges(
  tx: Transaction,
  workspaceId: string,
  ids: string[],
) {
  if (!ids.length) return;
  const e = schema.entityRelationships;
  const m = schema.memoryRelationships;
  await tx
    .update(e)
    .set({
      txExpiredAt: sql`greatest(${e.txCreatedAt},now())`,
      invalidAt: sql`coalesce(${e.invalidAt}, case when ${e.validAt} > now() then null else now() end)`,
    })
    .where(
      and(
        eq(e.workspaceId, workspaceId),
        inArray(e.sourceClaimId, ids),
        isNull(e.txExpiredAt),
      ),
    );
  await tx
    .update(m)
    .set({
      txExpiredAt: sql`greatest(${m.txCreatedAt},now())`,
      invalidAt: sql`coalesce(${m.invalidAt}, case when ${m.validAt} > now() then null else now() end)`,
    })
    .where(
      and(
        eq(m.workspaceId, workspaceId),
        ne(m.relation, "UPDATES"),
        or(inArray(m.sourceClaimId, ids), inArray(m.targetClaimId, ids)),
        isNull(m.txExpiredAt),
      ),
    );
}
