import {
  and,
  asc,
  db,
  eq,
  gt,
  inArray,
  isNull,
  ne,
  schema,
  sql,
} from "@whimsync/db";
import type { z } from "zod";
import type { ExplainIngestionSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";
import { ingestionService } from "./ingestionService";
import { memoryColumns } from "./memoryReadService";

const { chunks, droppedClaims, evidence, ingestionChunks, ingestions } = schema;
const claims = schema.memoryClaims;

type ExplainQuery = Omit<z.infer<typeof ExplainIngestionSchema>, "workspace">;
type Outcome = "processed" | "filtered" | "skipped" | "failed" | "waiting";

const MAX_UNPLACED = 20;

/** Needs `ingestions` joined. */
const outcome = sql<Outcome>`CASE ${ingestionChunks.dreamStatus}
  WHEN 'consolidated' THEN 'processed'
  WHEN 'filtered' THEN 'filtered'
  WHEN 'failed' THEN 'failed'
  WHEN 'skipped' THEN CASE
    WHEN ${ingestionChunks.taskType} = 'only_rag' THEN 'skipped'
    -- Short text is stored as skipped until it is indexed
    WHEN ${ingestions.status} = 'failed' THEN 'failed'
    ELSE 'waiting' END
  ELSE 'waiting' END`;

const count = sql<number>`count(*)::int`;

const droppedColumns = {
  content: droppedClaims.content,
  kind: droppedClaims.kind,
  reason: droppedClaims.reason,
};

/** Says only what is stored, and that the rest is not known. */
function reasonFor(piece: {
  outcome: Outcome;
  score: number | null;
  memories: unknown[];
  droppedMemories: unknown[];
}) {
  const unscored =
    piece.score === null ? " It was not scored by the filter." : "";
  switch (piece.outcome) {
    case "filtered":
      return "The filter judged it not worth remembering. Why it scored low is not recorded.";
    case "skipped":
      return "It was ingested for search only.";
    case "failed":
      return "Processing it failed.";
    case "waiting":
      return "It has not been processed yet.";
    case "processed":
      if (piece.memories.length > 0) {
        return `It was processed, and memories quote it.${unscored}`;
      }
      if (piece.droppedMemories.length > 0) {
        return `It was processed, but the memories proposed from it were not saved.${unscored}`;
      }
      return `It was processed, and no stored memory quotes it.${unscored}`;
  }
}

function groupBy<Row extends { pieceId: string | null }>(rows: Row[]) {
  const groups = new Map<string, Omit<Row, "pieceId">[]>();
  for (const { pieceId, ...row } of rows) {
    if (!pieceId) continue;
    const group = groups.get(pieceId) ?? [];
    group.push(row);
    groups.set(pieceId, group);
  }
  return groups;
}

export class IngestionExplainService {
  /** What became of each piece of text the ingestion added, in text order. */
  async explain(
    scope: WorkspaceScope,
    id: string,
    { limit, cursor }: ExplainQuery,
  ) {
    // Also checks that the ingestion is in the workspace
    const ingestion = await ingestionService.getById(scope, id);
    const ofIngestion = eq(ingestionChunks.ingestionId, id);

    const [rows, outcomes, droppedCounts, unplaced] = await Promise.all([
      db
        .select({
          id: ingestionChunks.id,
          chunkId: ingestionChunks.chunkId,
          chunkIndex: chunks.chunkIndex,
          chunkText: chunks.rawText,
          startOffset: ingestionChunks.chunkStartOffset,
          endOffset: ingestionChunks.chunkEndOffset,
          outcome,
          score: ingestionChunks.dreamScore,
        })
        .from(ingestionChunks)
        .innerJoin(chunks, eq(chunks.id, ingestionChunks.chunkId))
        .innerJoin(ingestions, eq(ingestions.id, ingestionChunks.ingestionId))
        .where(
          and(
            ofIngestion,
            cursor === undefined ? undefined : gt(chunks.chunkIndex, cursor),
          ),
        )
        .orderBy(asc(chunks.chunkIndex))
        .limit(limit + 1),
      db
        .select({ outcome, count })
        .from(ingestionChunks)
        .innerJoin(ingestions, eq(ingestions.id, ingestionChunks.ingestionId))
        .where(ofIngestion)
        .groupBy(sql`1`),
      db
        .select({ count })
        .from(droppedClaims)
        .where(eq(droppedClaims.ingestionId, id)),
      db
        .select(droppedColumns)
        .from(droppedClaims)
        .where(
          and(
            eq(droppedClaims.ingestionId, id),
            isNull(droppedClaims.ingestionChunkId),
          ),
        )
        .orderBy(asc(droppedClaims.createdAt), asc(droppedClaims.id))
        .limit(MAX_UNPLACED),
    ]);

    // Memories that quote text within a piece. Both use chunk positions.
    const quoting = and(
      eq(evidence.chunkId, ingestionChunks.chunkId),
      sql`${evidence.startOffset} >= ${ingestionChunks.chunkStartOffset}`,
      sql`${evidence.endOffset} <= ${ingestionChunks.chunkEndOffset}`,
    );
    const visible = and(
      eq(claims.workspaceId, scope.workspaceId),
      ne(claims.status, "pending_review"),
    );
    const page = rows.slice(0, limit);
    const pieceIds = page.map((row) => row.id);
    const [memories, dropped, [memoryCount]] = await Promise.all([
      db
        .selectDistinct({
          pieceId: ingestionChunks.id,
          id: claims.id,
          content: claims.content,
          kind: claims.kind,
          status: memoryColumns.status,
        })
        .from(ingestionChunks)
        .innerJoin(evidence, quoting)
        .innerJoin(claims, eq(claims.id, evidence.claimId))
        .where(and(inArray(ingestionChunks.id, pieceIds), visible))
        .orderBy(asc(claims.id)),
      db
        .select({ pieceId: droppedClaims.ingestionChunkId, ...droppedColumns })
        .from(droppedClaims)
        .where(inArray(droppedClaims.ingestionChunkId, pieceIds))
        .orderBy(asc(droppedClaims.createdAt), asc(droppedClaims.id)),
      db
        .select({ count: sql<number>`count(DISTINCT ${claims.id})::int` })
        .from(ingestionChunks)
        .innerJoin(evidence, quoting)
        .innerJoin(claims, eq(claims.id, evidence.claimId))
        .where(and(ofIngestion, visible)),
    ]);

    const memoriesOf = groupBy(memories);
    const droppedOf = groupBy(dropped);
    const byOutcome = {
      processed: 0,
      filtered: 0,
      skipped: 0,
      failed: 0,
      waiting: 0,
    };
    for (const row of outcomes) byOutcome[row.outcome] = row.count;

    return {
      ingestion: {
        id: ingestion.id,
        sourceId: ingestion.sourceId,
        status: ingestion.status,
        dreamingStatus: ingestion.dreamingStatus,
        repeatedIngestionIds: ingestion.repeatedIngestionIds,
      },
      totals: {
        pieces: outcomes.reduce((sum, row) => sum + row.count, 0),
        byOutcome,
        memories: memoryCount?.count ?? 0,
        droppedMemories: droppedCounts[0]?.count ?? 0,
      },
      pieces: page.map(({ id: pieceId, chunkText, ...row }) => {
        const piece = {
          ...row,
          // Offsets count UTF-16 units, so Postgres cannot cut the text
          text: chunkText.slice(row.startOffset, row.endOffset),
          memories: memoriesOf.get(pieceId) ?? [],
          droppedMemories: droppedOf.get(pieceId) ?? [],
        };
        return { ...piece, reason: reasonFor(piece) };
      }),
      unplacedDroppedMemories: unplaced,
      nextCursor: rows.length > limit ? String(page.at(-1)?.chunkIndex) : null,
    };
  }
}

export const ingestionExplainService = new IngestionExplainService();
