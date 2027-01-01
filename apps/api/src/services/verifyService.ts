import {
  and,
  asc,
  db,
  eq,
  inArray,
  isNotNull,
  schema,
  sql,
} from "@whimsync/db";
import { retrievableClaims } from "@whimsync/retrieval";
import { embedQueryWithTimeout } from "../lib/embedding";
import { ServiceUnavailableError } from "../lib/errors";
import type { WorkspaceScope } from "../types";
import { judgeStatement, type VerifyRecord } from "../verify/judge";
import { memorySearchService } from "./memorySearchService";

const claims = schema.memoryClaims;

const TIMEOUT_MS = 15_000;
const CURRENT_RECORDS = 15;
const OLD_RECORDS = 10;
/** Quotes shown per memory. A few are enough, and some memories have many. */
const PASSAGES_PER_MEMORY = 5;

type OldState = "replaced" | "retracted" | "expired";

/** Whether a claim no longer holds. Never true for a pending one. */
const isOld = (alias: string) =>
  sql.raw(
    `(${alias}.status IN ('superseded', 'retracted', 'expired') OR (${alias}.status = 'active' AND coalesce(${alias}.forget_after <= now(), false)))`,
  );

export class VerifyService {
  /**
   * Whether the workspace's memories and source text state something. Every
   * failure is a 503, never an `unknown` verdict.
   */
  async verify(
    scope: WorkspaceScope,
    { statement, sourceIds }: { statement: string; sourceIds?: string[] },
  ) {
    const abortSignal = AbortSignal.timeout(TIMEOUT_MS);
    // Without it only current keywords could be searched, and an outdated
    // statement would look unknown
    const embedding = await this.orUnavailable(
      embedQueryWithTimeout(statement),
    );
    const [{ results }, old] = await Promise.all([
      memorySearchService.search(
        {
          workspaceId: scope.workspaceId,
          query: statement,
          limit: CURRENT_RECORDS,
          filters: { sourceIds },
        },
        async () => embedding,
      ),
      this.nearestOldMemories(scope, embedding, sourceIds),
    ]);
    const found = results.map((row) => ({ ...row, state: "current" as const }));
    const [passages, outdated] = await Promise.all([
      this.passagesOf(scope, [
        ...found.filter((row) => row.type === "claim").map((row) => row.id),
        ...old.map((row) => row.id),
      ]),
      this.outdatedPartsOf(
        scope,
        found.filter((row) => row.hasOutdatedFacts).map((row) => row.id),
      ),
    ]);

    const records: VerifyRecord[] = [
      ...found.map((row): VerifyRecord => {
        const { state, sourceId, sourceTitle, occurredAt } = row;
        const shared = {
          state,
          sourceId,
          sourceTitle,
          occurredAt,
          recordedAt: row.createdAt,
        };
        if (row.type === "claim") {
          return {
            ...shared,
            memoryId: row.id,
            content: row.content,
            passages: passages.get(row.id) ?? [],
          };
        }
        const text = {
          text: row.content,
          chunkId: row.id,
          startOffset: 0,
          sourceId,
          sourceTitle,
        };
        return {
          ...shared,
          memoryId: null,
          content: null,
          passages: [text],
          outdated: outdated.get(row.id),
        };
      }),
      ...old.map(
        ({ id, ...row }): VerifyRecord => ({
          ...row,
          memoryId: id,
          passages: passages.get(id) ?? [],
        }),
      ),
    ];

    const model = process.env.LLM_MODEL;
    const judgement = await this.orUnavailable(
      model
        ? judgeStatement(statement, records, { model, abortSignal })
        : Promise.reject(new Error("LLM_MODEL is not set")),
    );
    const outdatedIds =
      judgement.verdict === "outdated"
        ? judgement.quotes.flatMap((q) =>
            q.memoryId && !q.current ? [q.memoryId] : [],
          )
        : [];
    return {
      verdict: judgement.verdict,
      explanation: judgement.explanation,
      quotes: judgement.quotes.map(({ current: _, ...quote }) => quote),
      currentMemories: await this.currentVersions(scope, outdatedIds),
    };
  }

  private async orUnavailable<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[Verify] Failed: ${reason}`);
      throw new ServiceUnavailableError(
        "The statement could not be checked. Please try again.",
      );
    }
  }

  /**
   * The replaced, retracted and expired memories closest to a statement.
   * Search only covers current ones. Scans the workspace's old memories, as
   * the vector index does not hold them.
   */
  private async nearestOldMemories(
    { orgId, workspaceId }: WorkspaceScope,
    embedding: number[],
    sourceIds?: string[],
  ) {
    return db
      .select({
        id: claims.id,
        content: claims.content,
        state: sql<OldState>`CASE ${claims.status}::text WHEN 'superseded' THEN 'replaced' WHEN 'retracted' THEN 'retracted' ELSE 'expired' END`,
        sourceId: claims.sourceId,
        sourceTitle: schema.sources.title,
        occurredAt: claims.occurredAt,
        recordedAt: claims.recordedAt,
      })
      .from(claims)
      .innerJoin(schema.sources, eq(schema.sources.id, claims.sourceId))
      .where(
        and(
          eq(claims.orgId, orgId),
          eq(claims.workspaceId, workspaceId),
          isOld('"memory_claims"'),
          isNotNull(claims.embedding),
          sourceIds ? inArray(claims.sourceId, sourceIds) : undefined,
        ),
      )
      .orderBy(
        sql`${claims.embedding} <=> ${JSON.stringify(embedding)}::vector`,
        asc(claims.id),
      )
      .limit(OLD_RECORDS);
  }

  /** The quotes behind memories. A replacement only keeps valid ones. */
  private async passagesOf({ workspaceId }: WorkspaceScope, ids: string[]) {
    const passages = new Map<string, VerifyRecord["passages"]>();
    if (ids.length === 0) return passages;
    const { chunks, evidence, sources } = schema;
    const rows = await db
      .select({
        memoryId: evidence.claimId,
        text: evidence.excerpt,
        chunkId: evidence.chunkId,
        startOffset: evidence.startOffset,
        sourceId: chunks.sourceId,
        sourceTitle: sources.title,
      })
      .from(evidence)
      .innerJoin(chunks, eq(chunks.id, evidence.chunkId))
      .innerJoin(sources, eq(sources.id, chunks.sourceId))
      .where(
        and(
          inArray(evidence.claimId, ids),
          eq(chunks.workspaceId, workspaceId),
        ),
      )
      .orderBy(asc(chunks.chunkIndex), asc(evidence.startOffset));
    for (const { memoryId, text, ...row } of rows) {
      const list = passages.get(memoryId) ?? [];
      if (text && list.length < PASSAGES_PER_MEMORY)
        list.push({ text, ...row });
      passages.set(memoryId, list);
    }
    return passages;
  }

  /** Quotes in chunks that only memories which no longer hold cite. */
  private async outdatedPartsOf(
    { workspaceId }: WorkspaceScope,
    chunkIds: string[],
  ) {
    const parts = new Map<string, { text: string; memoryId: string }[]>();
    if (chunkIds.length === 0) return parts;
    const { evidence } = schema;
    const rows = await db
      .select({
        chunkId: evidence.chunkId,
        text: evidence.excerpt,
        memoryId: evidence.claimId,
      })
      .from(evidence)
      .innerJoin(claims, eq(claims.id, evidence.claimId))
      .where(
        and(
          eq(claims.workspaceId, workspaceId),
          inArray(evidence.chunkId, chunkIds),
          isOld('"memory_claims"'),
          sql`NOT EXISTS (
            SELECT 1 FROM evidence other JOIN memory_claims o ON o.id = other.claim_id
            WHERE other.chunk_id = ${evidence.chunkId}
              AND other.excerpt = ${evidence.excerpt}
              AND o.status = 'active' AND NOT ${isOld("o")})`,
        ),
      );
    for (const { chunkId, ...part } of rows) {
      const list = parts.get(chunkId) ?? [];
      list.push(part);
      parts.set(chunkId, list);
    }
    return parts;
  }

  /** The current memories that replaced these, over any number of steps. */
  private async currentVersions(
    { workspaceId }: WorkspaceScope,
    ids: string[],
  ) {
    if (ids.length === 0) return [];
    const start = sql.join(
      ids.map((id) => sql`(${id}::uuid)`),
      sql`, `,
    );
    return db
      .select({
        id: claims.id,
        content: claims.content,
        sourceId: claims.sourceId,
        recordedAt: claims.recordedAt,
      })
      .from(claims)
      .where(
        and(
          retrievableClaims(workspaceId),
          sql`${claims.id} IN (
            WITH RECURSIVE newer(id) AS (
              SELECT * FROM (VALUES ${start}) AS old(id)
              UNION
              SELECT e.source_claim_id FROM newer
              JOIN memory_relationships e ON e.target_claim_id = newer.id
              WHERE e.workspace_id = ${workspaceId} AND e.relation = 'UPDATES'
            )
            SELECT id FROM newer)`,
        ),
      )
      .orderBy(asc(claims.recordedAt), asc(claims.id));
  }
}

export const verifyService = new VerifyService();
