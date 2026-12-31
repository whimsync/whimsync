import { and, db, eq, inArray, isNull, schema, sql } from "@whimsync/db";
import { retrievableClaims } from "./claimSearch";
import { claimFilterConditions } from "./filters";
import type { SearchResult } from "./results";
import type { SearchParams } from "./search";

/** One hop, with a single extra-claim budget across the response. */
export async function attachRelated(
  results: SearchResult[],
  params: SearchParams,
  embedding: number[] | null,
) {
  const limit = Math.min(10, params.relatedLimit ?? 0);
  if (limit <= 0 || !results.length) return;
  const { workspaceId, filters } = params;
  const claims = results.filter((x) => x.type === "claim").map((x) => x.id);
  const chunks = results.filter((x) => x.type === "chunk").map((x) => x.id);
  const m = schema.memoryRelationships,
    c = schema.memoryClaims,
    e = schema.evidence;
  const eligible = and(
    retrievableClaims(workspaceId, filters?.includeExpired),
    ...claimFilterConditions(filters),
  );
  const distance = embedding
    ? sql<
        number | null
      >`${c.embedding} <=> ${JSON.stringify(embedding)}::vector`
    : sql<number | null>`NULL::float8`;
  const fields = {
    id: c.id,
    sourceId: c.sourceId,
    content: c.content,
    occurredAt: c.occurredAt,
    forgetAfter: c.forgetAfter,
    status: c.status,
    distance,
  };
  const direct = (incoming: boolean) => {
    const parent = incoming ? m.targetClaimId : m.sourceClaimId;
    const other = incoming ? m.sourceClaimId : m.targetClaimId;
    return db
      .select({ ...fields, parent, relation: m.relation })
      .from(m)
      .innerJoin(c, eq(c.id, other))
      .where(
        and(
          eligible,
          eq(m.workspaceId, workspaceId),
          isNull(m.invalidAt),
          isNull(m.txExpiredAt),
          inArray(parent, claims),
        ),
      )
      .orderBy(distance, c.id, parent)
      .limit(100);
  };
  const [outgoing, incoming, cited] = await Promise.all([
    claims.length ? direct(false) : [],
    claims.length ? direct(true) : [],
    chunks.length
      ? db
          .select({ ...fields, parent: e.chunkId })
          .from(e)
          .innerJoin(c, eq(c.id, e.claimId))
          .innerJoin(schema.chunks, eq(schema.chunks.id, e.chunkId))
          .where(
            and(
              eligible,
              eq(schema.chunks.workspaceId, workspaceId),
              inArray(e.chunkId, chunks),
            ),
          )
          .orderBy(distance, c.id, e.chunkId)
          .limit(100)
      : [],
  ]);
  const seen = new Set(claims);
  const options = [
    ...outgoing.map((x) => ({ ...x, direction: "outgoing" as const })),
    ...incoming.map((x) => ({ ...x, direction: "incoming" as const })),
    ...cited.map((x) => ({
      ...x,
      direction: "incoming" as const,
      relation: "EVIDENCE" as const,
    })),
  ].sort(
    (a, b) =>
      Number(a.relation === "EVIDENCE") - Number(b.relation === "EVIDENCE") ||
      (a.distance ?? 2) - (b.distance ?? 2),
  );
  let count = 0;
  for (const x of options) {
    if (
      seen.has(x.id) ||
      (params.minSimilarity !== undefined &&
        x.distance !== null &&
        1 - x.distance < params.minSimilarity)
    )
      continue;
    const parent = results.find(
      (r) =>
        r.id === x.parent &&
        r.type === (x.relation === "EVIDENCE" ? "chunk" : "claim"),
    );
    if (!parent) continue;
    seen.add(x.id);
    parent.related ??= [];
    parent.related.push({
      id: x.id,
      sourceId: x.sourceId,
      content: x.content,
      occurredAt: x.occurredAt,
      forgetAfter: x.forgetAfter,
      status:
        x.status === "expired" ||
        (x.forgetAfter && x.forgetAfter.getTime() <= Date.now())
          ? "expired"
          : "active",
      direction: x.direction,
      relation: x.relation,
    });
    if (++count === limit) break;
  }
}
