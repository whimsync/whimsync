import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { db, schema } from "@whimsync/db";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
afterAll(() => f.cleanup());

async function addIngestion(
  sourceId: string,
  values: Partial<typeof schema.ingestions.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.ingestions)
    .values({
      ...f.scope,
      sourceId,
      sourceType: "inline_text",
      rawText: "Raw text",
      status: "completed",
      ...values,
    })
    .returning();
  return row;
}

async function addPiece(
  sourceId: string,
  ingestionId: string,
  chunk: { id: string; rawText: string },
  values: Partial<typeof schema.ingestionChunks.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.ingestionChunks)
    .values({
      sourceId,
      ingestionId,
      chunkId: chunk.id,
      chunkStartOffset: 0,
      chunkEndOffset: chunk.rawText.length,
      taskType: "memory",
      dreamStatus: "consolidated",
      dreamScore: 0.9,
      ...values,
    })
    .returning();
  return row;
}

const explain = async (id: string, query: Record<string, string> = {}) =>
  (await f.get(`/ingestions/${id}/explain`, query)).json.data;

describe("GET /v1/ingestions/:id/explain", () => {
  test("gives the outcome of every kind of piece, in pages", async () => {
    const { id: sourceId } = await f.addSource();
    const ingestion = await addIngestion(sourceId);
    const cases = [
      [{ dreamStatus: "filtered", dreamScore: 0.1 }, "filtered"],
      [{ dreamStatus: "consolidated" }, "processed"],
      [{ dreamStatus: "consolidated", dreamScore: null }, "processed"],
      [
        { dreamStatus: "skipped", taskType: "only_rag", dreamScore: null },
        "skipped",
      ],
      // Short text that is not indexed yet
      [{ dreamStatus: "skipped", dreamScore: null }, "waiting"],
      [{ dreamStatus: "failed" }, "failed"],
      [{ dreamStatus: "pending", dreamScore: null }, "waiting"],
      [{ dreamStatus: "queued", dreamScore: null }, "waiting"],
    ] as const;
    for (const [index, [values]] of cases.entries()) {
      const chunk = await f.addChunk(sourceId, index, `Piece ${index}`);
      await addPiece(sourceId, ingestion.id, chunk, values);
    }

    const pieces: Json[] = [];
    let cursor: string | null = null;
    do {
      const data: Json = await explain(ingestion.id, {
        limit: "3",
        ...(cursor ? { cursor } : {}),
      });
      expect(data.totals).toEqual({
        pieces: 8,
        byOutcome: {
          processed: 2,
          filtered: 1,
          skipped: 1,
          failed: 1,
          waiting: 3,
        },
        memories: 0,
        droppedMemories: 0,
      });
      pieces.push(...data.pieces);
      cursor = data.nextCursor;
    } while (cursor);
    expect(pieces.map((p) => p.outcome)).toEqual(cases.map(([, o]) => o));
    expect(pieces.map((p) => p.text)).toEqual(
      cases.map((_, index) => `Piece ${index}`),
    );
    expect(pieces[0].score).toBeCloseTo(0.1);
    expect(pieces[1].reason).not.toContain("not scored");
    expect(pieces[2].score).toBeNull();
    expect(pieces[2].reason).toContain("not scored");
  });

  test("shows the memories quoting each piece, and those dropped", async () => {
    const { id: sourceId } = await f.addSource();
    const first = await addIngestion(sourceId);
    const second = await addIngestion(sourceId);
    // One chunk with a piece of each ingestion. The emoji is two UTF-16 units.
    const texts = ["Ada 😀 likes tea. ", "Bob likes chess."];
    const chunk = await f.addChunk(sourceId, 0, texts.join(""));
    const split = texts[0].length;
    const pieceOne = await addPiece(sourceId, first.id, chunk, {
      chunkEndOffset: split,
    });
    await addPiece(sourceId, second.id, chunk, { chunkStartOffset: split });

    const tea = await f.addClaim(sourceId, { content: "Ada likes tea" });
    const chess = await f.addClaim(sourceId, {
      content: "Bob likes chess",
      status: "superseded",
    });
    const pending = await f.addClaim(sourceId, { status: "pending_review" });
    const quote = (
      claimId: string,
      startOffset: number,
      endOffset: number,
    ) => ({
      claimId,
      chunkId: chunk.id,
      startOffset,
      endOffset,
      excerpt: chunk.rawText.slice(startOffset, endOffset),
    });
    await db
      .insert(schema.evidence)
      .values([
        quote(tea.id, 0, 3),
        quote(tea.id, 7, 16),
        quote(pending.id, 0, 3),
        quote(chess.id, split, chunk.rawText.length),
      ]);
    const dropped = {
      ...f.scope,
      sourceId,
      ingestionId: first.id,
      kind: "fact",
      reason: "unsupported",
    } as const;
    await db.insert(schema.droppedClaims).values([
      { ...dropped, ingestionChunkId: pieceOne.id, content: "Ada likes gin" },
      { ...dropped, content: "Somebody likes gin" },
    ]);

    const one = await explain(first.id);
    expect(one.pieces).toHaveLength(1);
    expect(one.pieces[0]).toMatchObject({
      text: texts[0],
      memories: [{ id: tea.id, content: "Ada likes tea", status: "active" }],
      droppedMemories: [
        { content: "Ada likes gin", kind: "fact", reason: "unsupported" },
      ],
    });
    expect(one.pieces[0].memories).toHaveLength(1);
    expect(one.totals).toMatchObject({ memories: 1, droppedMemories: 2 });
    expect(one.unplacedDroppedMemories).toEqual([
      { content: "Somebody likes gin", kind: "fact", reason: "unsupported" },
    ]);
    const two = await explain(second.id);
    expect(two.pieces[0]).toMatchObject({
      text: texts[1],
      memories: [{ id: chess.id, status: "superseded" }],
      droppedMemories: [],
    });
  });

  test("points to the earlier ingestions when only existing content was repeated", async () => {
    const { id: sourceId } = await f.addSource();
    const first = await addIngestion(sourceId);
    const repeat = await addIngestion(sourceId, {
      dreamingStatus: "skipped",
      repeatedIngestionIds: [first.id],
    });
    expect(await explain(repeat.id)).toMatchObject({
      ingestion: { id: repeat.id, repeatedIngestionIds: [first.id] },
      totals: { pieces: 0 },
      pieces: [],
      nextCursor: null,
    });
  });

  test("short text that failed to index is failed, not waiting", async () => {
    const { id: sourceId } = await f.addSource();
    const ingestion = await addIngestion(sourceId, { status: "failed" });
    const chunk = await f.addChunk(sourceId, 0, "Short");
    await addPiece(sourceId, ingestion.id, chunk, { dreamStatus: "skipped" });
    expect((await explain(ingestion.id)).pieces[0].outcome).toBe("failed");
  });
});
