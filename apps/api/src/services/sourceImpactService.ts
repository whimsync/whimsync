import { and, db, eq, type SQL, schema, sql } from "@whimsync/db";
import { NotFoundError } from "../lib/errors";
import type { WorkspaceScope } from "../types";
import { openConflicts } from "./conflictService";
import { memoryColumns } from "./memoryReadService";

const { sources, chunks, ingestions, memoryClaims, evidence } = schema;
const { entities, entityRelationships, memoryRelationships } = schema;

/** Examples listed for each kind of loss, next to its total. */
const MAX_EXAMPLES = 20;

export class SourceImpactService {
  /**
   * What `sourceService.delete` would remove or change, without changing
   * anything. All counts come from one snapshot of the database.
   */
  async get(scope: WorkspaceScope, id: string) {
    const { workspaceId } = scope;
    return db.transaction(
      async (tx) => {
        const [source] = await tx
          .select({ id: sources.id, title: sources.title })
          .from(sources)
          .where(and(eq(sources.id, id), eq(sources.workspaceId, workspaceId)));
        if (!source) throw new NotFoundError("Source");

        /** The total, and the first rows, of a query without `LIMIT`. */
        const summarize = async <Row extends Record<string, unknown>>(
          query: SQL,
        ) => {
          const rows = await tx.execute<Row & { total: number }>(
            sql`SELECT q.*, count(*) OVER ()::int AS total FROM (${query}) q LIMIT ${MAX_EXAMPLES}`,
          );
          return {
            count: rows[0]?.total ?? 0,
            examples: rows.map(({ total: _, ...row }) => row as unknown as Row),
          };
        };
        /** Claims that may be shown, of this source or of the others. */
        const claimsOf = (which: "this" | "other") =>
          sql`SELECT c.id FROM ${memoryClaims} c WHERE c.workspace_id = ${workspaceId} AND c.status <> 'pending_review' AND c.source_id ${which === "this" ? sql`=` : sql`<>`} ${id}`;

        const byStatus = await tx
          .select({
            status: memoryColumns.status,
            count: sql<number>`count(*)::int`,
          })
          .from(memoryClaims)
          .where(
            sql`${memoryClaims.sourceId} = ${id} AND ${memoryClaims.status} <> 'pending_review'`,
          )
          .groupBy(sql`1`);
        const memories = { active: 0, superseded: 0, retracted: 0, expired: 0 };
        for (const row of byStatus) memories[row.status] = row.count;

        const [counts] = await tx.execute<{
          chunks: number;
          ingestions: number;
        }>(sql`SELECT
          (SELECT count(*)::int FROM ${chunks} WHERE source_id = ${id}) AS chunks,
          (SELECT count(*)::int FROM ${ingestions} WHERE source_id = ${id}) AS ingestions`);

        // Stored files of a workspace can be shared by its ingestions
        const files = (used: boolean) => sql`
          SELECT DISTINCT ON (f.key) i.id AS "ingestionId", i.file_name AS "fileName", f.kind
          FROM ${ingestions} i CROSS JOIN LATERAL (VALUES
            ('raw', i.raw_storage_key),
            ('pdf', i.converted_pdf_storage_key),
            ('markdown', i.markdown_storage_key)) AS f(kind, key)
          WHERE i.source_id = ${id} AND f.key IS NOT NULL
            AND ${used ? sql`` : sql`NOT`} EXISTS (
              SELECT 1 FROM ${ingestions} o
              WHERE o.workspace_id = ${workspaceId} AND o.source_id <> ${id}
                AND f.key IN (o.raw_storage_key, o.converted_pdf_storage_key, o.markdown_storage_key))
          ORDER BY f.key`;
        type File = {
          ingestionId: string;
          fileName: string | null;
          kind: "raw" | "pdf" | "markdown";
        };

        // Fewest quotes left first: those are the memories hurt most
        const quoteLoss = sql`
          SELECT c.id AS "memoryId", c.source_id AS "sourceId", c.content,
            count(*) FILTER (WHERE k.source_id = ${id})::int AS "quotesLost",
            count(*) FILTER (WHERE k.source_id <> ${id})::int AS "quotesLeft"
          FROM ${evidence} e
          JOIN ${chunks} k ON k.id = e.chunk_id
          JOIN ${memoryClaims} c ON c.id = e.claim_id
          WHERE e.claim_id IN (
            SELECT x.claim_id FROM ${evidence} x
            JOIN ${chunks} y ON y.id = x.chunk_id WHERE y.source_id = ${id})
            AND c.id IN (${claimsOf("other")})
          GROUP BY c.id`;
        type QuoteLoss = {
          memoryId: string;
          sourceId: string;
          content: string;
          quotesLost: number;
          quotesLeft: number;
        };

        const links = sql`FROM ${memoryRelationships} r
          WHERE r.workspace_id = ${workspaceId} AND r.relation = 'UPDATES'`;

        return {
          sourceId: id,
          title: source.title,
          memories,
          chunks: counts?.chunks ?? 0,
          ingestions: counts?.ingestions ?? 0,
          files: {
            deleted: await summarize<File>(files(false)),
            kept: await summarize<File>(files(true)),
          },
          quotesLostElsewhere: {
            ...(await summarize<QuoteLoss>(
              sql`${quoteLoss} ORDER BY "quotesLeft", c.id`,
            )),
            withoutQuotesLeft: (
              await summarize(
                sql`SELECT 1 FROM (${quoteLoss}) l WHERE l."quotesLeft" = 0`,
              )
            ).count,
          },
          conflicts: await summarize<{
            conflictId: string;
            memoryIds: [string, string];
          }>(
            sql`SELECT ${memoryRelationships.id} AS "conflictId",
                jsonb_build_array(${memoryRelationships.targetClaimId}, ${memoryRelationships.sourceClaimId}) AS "memoryIds"
              FROM ${memoryRelationships} WHERE ${openConflicts(scope, id)}`,
          ),
          historyLinks: await summarize<{
            memoryId: string;
            replacedMemoryId: string;
          }>(
            sql`SELECT r.source_claim_id AS "memoryId", r.target_claim_id AS "replacedMemoryId" ${links}
              AND (r.source_claim_id IN (${claimsOf("this")}) OR r.target_claim_id IN (${claimsOf("this")}))`,
          ),
          // Replaced by a memory that goes away, but left as they are
          notRestored: await summarize<{
            memoryId: string;
            sourceId: string;
            content: string;
          }>(
            sql`SELECT c.id AS "memoryId", c.source_id AS "sourceId", c.content
              FROM ${memoryClaims} c
              WHERE c.id IN (${claimsOf("other")}) AND c.status = 'superseded'
                AND c.id IN (SELECT r.target_claim_id ${links} AND r.source_claim_id IN (${claimsOf("this")}))
                AND c.id NOT IN (SELECT r.target_claim_id ${links} AND r.source_claim_id IN (${claimsOf("other")}))`,
          ),
          entities: await summarize<{ entityId: string; name: string }>(
            sql`WITH used AS (
                SELECT DISTINCT e.id FROM ${entityRelationships} r
                JOIN ${memoryClaims} c ON c.id = r.source_claim_id
                JOIN ${entities} e ON e.id IN (r.subject_entity_id, r.object_entity_id)
                WHERE c.source_id = ${id})
              SELECT e.id AS "entityId", e.canonical_name AS name
              FROM ${entities} e JOIN used USING (id)
              WHERE NOT EXISTS (
                SELECT 1 FROM ${entityRelationships} r
                JOIN ${memoryClaims} c ON c.id = r.source_claim_id
                WHERE r.workspace_id = ${workspaceId} AND c.source_id <> ${id}
                  AND r.subject_entity_id = e.id)
              AND NOT EXISTS (
                SELECT 1 FROM ${entityRelationships} r
                JOIN ${memoryClaims} c ON c.id = r.source_claim_id
                WHERE r.workspace_id = ${workspaceId} AND c.source_id <> ${id}
                  AND r.object_entity_id = e.id)
              ORDER BY e.canonical_name`,
          ),
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }
}

export const sourceImpactService = new SourceImpactService();
