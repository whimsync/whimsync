import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { db, eq, inArray, schema } from "@whimsync/db";
import { storageService } from "../services/storageService";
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

const impactOf = async (id: string) =>
  (await f.get(`/sources/${id}/impact`)).json.data;

async function addEntity(name: string, claimIds: string[]) {
  const [entity] = await db
    .insert(schema.entities)
    .values({ ...f.scope, canonicalName: name, normalizedName: name })
    .returning();
  await db.insert(schema.entityRelationships).values(
    claimIds.map((sourceClaimId) => ({
      ...f.scope,
      subjectEntityId: entity.id,
      predicate: "is",
      objectLiteral: "here",
      sourceClaimId,
    })),
  );
  return entity.id;
}

const quote = (claimId: string, chunkId: string) =>
  db.insert(schema.evidence).values({ claimId, chunkId, excerpt: "Ada" });

/** Rows left in the workspace, by what the report counts. */
async function snapshot(objects: Set<string>) {
  const { workspaceId } = f.scope;
  const [claims, chunks, ingestions, entities, edges, quotes] =
    await Promise.all([
      db
        .select()
        .from(schema.memoryClaims)
        .where(eq(schema.memoryClaims.workspaceId, workspaceId)),
      db
        .select()
        .from(schema.chunks)
        .where(eq(schema.chunks.workspaceId, workspaceId)),
      db
        .select()
        .from(schema.ingestions)
        .where(eq(schema.ingestions.workspaceId, workspaceId)),
      db
        .select()
        .from(schema.entities)
        .where(eq(schema.entities.workspaceId, workspaceId)),
      db
        .select()
        .from(schema.memoryRelationships)
        .where(eq(schema.memoryRelationships.workspaceId, workspaceId)),
      db
        .select({ claimId: schema.evidence.claimId })
        .from(schema.evidence)
        .innerJoin(schema.chunks, eq(schema.chunks.id, schema.evidence.chunkId))
        .where(eq(schema.chunks.workspaceId, workspaceId)),
    ]);
  const conflicts = await f.get("/conflicts", { limit: "100" });
  const active = claims.filter((c) => c.status === "active");
  const claimIds = new Set(claims.map((c) => c.id));
  return {
    active: active.length,
    superseded: claims.filter((c) => c.status === "superseded").length,
    chunks: chunks.length,
    ingestions: ingestions.length,
    entities: entities.length,
    historyLinks: edges.filter((e) => e.relation === "UPDATES").length,
    conflicts: conflicts.json.data.conflicts.length as number,
    files: objects.size,
    claimIds,
    quotes,
  };
}

describe("GET /v1/sources/:id/impact", () => {
  test("matches what deleting the source removes", async () => {
    const { id } = await f.addSource({ title: "Doomed" });
    const { id: otherId } = await f.addSource();
    const [mine, mineOld, rival] = [
      await f.addClaim(id),
      await f.addClaim(id, { status: "superseded" }),
      await f.addClaim(id),
    ];
    await f.addClaim(id, { status: "pending_review" });
    const [theirs, theirsOld, theirsOld2, orphaned] = [
      await f.addClaim(otherId),
      await f.addClaim(otherId, { status: "superseded" }),
      await f.addClaim(otherId, { status: "superseded" }),
      await f.addClaim(otherId, { content: "Quoted only there" }),
    ];

    // Quotes: `theirs` keeps one, `orphaned` loses its only one
    const chunk = await f.addChunk(id, 0, "Ada");
    const otherChunk = await f.addChunk(otherId, 0, "Ada");
    await quote(mine.id, chunk.id);
    await quote(theirs.id, chunk.id);
    await quote(theirs.id, otherChunk.id);
    await quote(orphaned.id, chunk.id);

    const conflict = await f.addEdge(mine.id, theirs.id);
    await f.addEdge(theirs.id, mine.id);
    await f.addEdge(rival.id, mine.id);
    await f.addEdge(theirs.id, orphaned.id); // Not this source's
    const updates = { relation: "UPDATES" } as const;
    await f.addEdge(mine.id, mineOld.id, updates);
    await f.addEdge(mine.id, theirsOld.id, updates);
    // Also replaced by a memory that stays
    await f.addEdge(mine.id, theirsOld2.id, updates);
    await f.addEdge(theirs.id, theirsOld2.id, updates);

    const lost = await addEntity("only here", [mine.id, mineOld.id]);
    await addEntity("shared", [mine.id, theirs.id]);
    await addEntity("elsewhere", [theirs.id]);

    const objects = new Set<string>();
    const addFile = async (sourceId: string, values: Json = {}) => {
      const ingestionId = crypto.randomUUID();
      const prefix = `uploads/${f.scope.orgId}/${f.scope.workspaceId}/${ingestionId}/`;
      const keys = {
        rawStorageKey: `${prefix}raw.pdf`,
        markdownStorageKey: `${prefix}document.md`,
        ...values,
      };
      await db.insert(schema.ingestions).values({
        ...f.scope,
        id: ingestionId,
        sourceId,
        sourceType: "binary_document",
        fileName: "notes.pdf",
        ...keys,
      });
      for (const key of Object.values(keys)) objects.add(key as string);
      return keys;
    };
    const shared = await addFile(id);
    await addFile(id);
    // Reuses the first one's raw file only
    await addFile(otherId, { rawStorageKey: shared.rawStorageKey });

    const before = await snapshot(objects);
    const report = await impactOf(id);
    expect(await snapshot(objects)).toEqual(before);

    const spies = [
      spyOn(storageService, "listKeys").mockImplementation(async (prefix) =>
        [...objects].filter((key) => key.startsWith(prefix)),
      ),
      spyOn(storageService, "deleteObjects").mockImplementation(
        async (keys) => {
          for (const key of keys) objects.delete(key);
        },
      ),
    ];
    const query = new URLSearchParams({ workspace: f.slug });
    const deleted = await f.request("DELETE", `/sources/${id}?${query}`);
    for (const spy of spies) spy.mockRestore();
    expect(deleted.status).toBe(200);
    const after = await snapshot(objects);

    const gone = (key: "chunks" | "ingestions" | "files" | "entities") =>
      before[key] - after[key];
    expect(report.memories).toEqual({
      active: 2,
      superseded: before.superseded - after.superseded,
      retracted: 0,
      expired: 0,
    });
    expect(report.chunks).toBe(gone("chunks"));
    expect(report.ingestions).toBe(gone("ingestions"));
    expect(report.files.deleted.count).toBe(gone("files"));
    expect(report.files.deleted.count).toBe(3);
    expect(report.files.kept).toMatchObject({
      count: 1,
      examples: [{ fileName: "notes.pdf", kind: "raw" }],
    });
    expect(report.conflicts.count).toBe(before.conflicts - after.conflicts);
    expect(report.conflicts.examples.map((c: Json) => c.conflictId)).toContain(
      conflict.id,
    );
    expect(report.historyLinks.count).toBe(
      before.historyLinks - after.historyLinks,
    );
    expect(report.entities).toEqual({
      count: gone("entities"),
      examples: [{ entityId: lost, name: "only here" }],
    });

    const left = (claimId: string) =>
      after.quotes.filter((q) => q.claimId === claimId).length;
    expect(report.quotesLostElsewhere).toMatchObject({
      count: 2,
      withoutQuotesLeft: 1,
      examples: [
        { memoryId: orphaned.id, quotesLost: 1, quotesLeft: left(orphaned.id) },
        { memoryId: theirs.id, quotesLost: 1, quotesLeft: left(theirs.id) },
      ],
    });
    expect(report.notRestored.examples.map((m: Json) => m.memoryId)).toEqual([
      theirsOld.id,
    ]);
    const [still] = await db
      .select()
      .from(schema.memoryClaims)
      .where(inArray(schema.memoryClaims.id, [theirsOld.id]));
    expect(still.status).toBe("superseded");
  });

  test("limits examples but not totals, and reports an empty source", async () => {
    const { id } = await f.addSource();
    const empty = await impactOf(id);
    expect(empty).toMatchObject({
      chunks: 0,
      files: { deleted: { count: 0, examples: [] } },
      entities: { count: 0, examples: [] },
    });
    const claim = await f.addClaim(id);
    for (let i = 0; i < 25; i++) await addEntity(`e${i}`, [claim.id]);
    const { entities } = await impactOf(id);
    expect(entities.count).toBe(25);
    expect(entities.examples).toHaveLength(20);
    expect(entities.examples[0].total).toBeUndefined();
  });
});
