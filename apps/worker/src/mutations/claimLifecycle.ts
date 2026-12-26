import {
  and,
  asc,
  db,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  or,
  schema,
  sql,
} from "@whimsync/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Historical UPDATES links survive retirement. Other edges describe active claims.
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

// Bounded transactions allow concurrent workers and leave locked rows for the next sweep.
export async function expireDueClaims(workspaceId?: string) {
  const m = schema.memoryClaims;
  const batchSize = 250;
  let total = 0;
  for (;;) {
    const count = await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: m.id, workspace: m.workspaceId })
        .from(m)
        .where(
          and(
            eq(m.status, "active"),
            lte(m.forgetAfter, sql`now()`),
            workspaceId ? eq(m.workspaceId, workspaceId) : undefined,
          ),
        )
        .orderBy(asc(m.forgetAfter), asc(m.id))
        .limit(batchSize)
        .for("update", { skipLocked: true });
      const groups = new Map<string, string[]>();
      for (const row of rows) {
        const ids = groups.get(row.workspace) ?? [];
        ids.push(row.id);
        groups.set(row.workspace, ids);
      }
      for (const [workspace, ids] of groups) {
        await tx
          .update(m)
          .set({ status: "expired", updatedAt: sql`now()` })
          .where(and(eq(m.workspaceId, workspace), inArray(m.id, ids)));
        await retireEdges(tx, workspace, ids);
      }
      return rows.length;
    });
    total += count;
    if (count < batchSize) return total;
  }
}

// Only carry direct citations selected from the exact predecessor. Never copy a
// whole mixed excerpt when only a smaller span still supports the replacement.
export async function retainedCitations(
  tx: Transaction,
  workspaceId: string,
  target: string,
  replacement: string,
  excerpts: string[],
) {
  if (!excerpts.length) return [];
  const e = schema.evidence;
  const rows = await tx
    .select({ citation: e, raw: schema.chunks.rawText })
    .from(e)
    .innerJoin(schema.chunks, eq(schema.chunks.id, e.chunkId))
    .where(
      and(eq(e.claimId, target), eq(schema.chunks.workspaceId, workspaceId)),
    );
  return [...new Set(excerpts)].map((excerpt) => {
    const matches = new Map<string, typeof e.$inferInsert>();
    if (!excerpt.trim()) throw Error("Empty retained citation");
    for (const { citation: c, raw } of rows) {
      const at = c.excerpt.indexOf(excerpt);
      if (
        at < 0 ||
        c.startOffset === null ||
        c.endOffset === null ||
        raw.slice(c.startOffset, c.endOffset) !== c.excerpt
      )
        continue;
      if (at !== c.excerpt.lastIndexOf(excerpt))
        throw Error("Ambiguous retained citation");
      const startOffset = c.startOffset + at;
      matches.set(`${c.chunkId}:${startOffset}`, {
        claimId: replacement,
        chunkId: c.chunkId,
        startOffset,
        endOffset: startOffset + excerpt.length,
        excerpt,
        confidence: c.confidence,
        bboxes: excerpt === c.excerpt ? c.bboxes : null,
      });
    }
    if (matches.size !== 1)
      throw Error("Retained citation does not uniquely match the prior claim");
    return [...matches.values()][0];
  });
}
