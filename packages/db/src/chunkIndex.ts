import { eq, sql } from "drizzle-orm";
import type { db } from "./client";
import * as schema from "./schema/index";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The next free `chunk_index` of a source. Holds the source row lock until the
 * transaction ends, so concurrent writers cannot take the same index.
 */
export async function lockNextChunkIndex(
  tx: Transaction,
  sourceId: string,
): Promise<number> {
  await tx
    .select({ id: schema.sources.id })
    .from(schema.sources)
    .where(eq(schema.sources.id, sourceId))
    .for("no key update");
  const [row] = await tx
    .select({
      next: sql<number>`COALESCE(MAX(${schema.chunks.chunkIndex}) + 1, 0)::int`,
    })
    .from(schema.chunks)
    .where(eq(schema.chunks.sourceId, sourceId));
  return row?.next ?? 0;
}
