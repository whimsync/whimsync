import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  createWorkspaceFixture,
  type Json,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;
let sourceId: string;

beforeAll(async () => {
  f = await createWorkspaceFixture();
});
afterAll(() => f.cleanup());

const profile = async (query: Record<string, string> = {}) =>
  (await f.get("/profile", query)).json.data;

test("an empty workspace has an empty profile", async () => {
  const { status, json } = await f.get("/profile");
  expect(status).toBe(200);
  expect(json.data).toMatchObject({ text: "", memories: [], totalMemories: 0 });
});

test("groups current memories, newest first, and marks conflicts", async () => {
  sourceId = (await f.addSource()).id;
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  const tea = await f.addClaim(sourceId, {
    kind: "preference",
    content: "Likes tea",
    recordedAt: day(1),
  });
  const rome = await f.addClaim(sourceId, {
    content: "Lives in\n## Rome",
    recordedAt: day(2),
  });
  const oslo = await f.addClaim(sourceId, {
    content: "Lives in Oslo",
    recordedAt: day(3),
  });
  await f.addEdge(rome.id, oslo.id);
  for (const values of [
    { status: "superseded" },
    { status: "retracted" },
    { status: "expired" },
    { status: "pending_review" },
    { forgetAfter: new Date(Date.now() - 1000) },
  ] as const) {
    await f.addClaim(sourceId, { content: "Hidden", ...values });
  }

  const data = await profile();
  const disputed = " (disputed: another memory disagrees)";
  expect(data.text).toBe(
    [
      "## Preferences",
      "- Likes tea",
      "",
      "## Facts",
      `- Lives in Oslo${disputed}`,
      `- Lives in ## Rome${disputed}`,
    ].join("\n"),
  );
  expect(data.memories).toEqual([
    { id: tea.id, kind: "preference", hasConflict: false },
    { id: oslo.id, kind: "fact", hasConflict: true },
    { id: rome.id, kind: "fact", hasConflict: true },
  ]);
  expect(data.totalMemories).toBe(3);
  expect(Date.parse(data.generatedAt)).toBeGreaterThan(Date.now() - 10_000);
});

test("respects maxLength, sharing it between kinds and passing over long memories", async () => {
  await f.addClaim(sourceId, { content: "x".repeat(3000) });
  for (let i = 0; i < 30; i++) {
    await f.addClaim(sourceId, { content: `Fact number ${i}` });
  }
  await f.addClaim(sourceId, { kind: "goal", content: "Ship it" });
  await f.addClaim(sourceId, { kind: "decision", content: "Use Postgres" });
  for (const maxLength of [100, 137, 250, 600, 5000]) {
    const { text, memories } = await profile({ maxLength: String(maxLength) });
    expect(text.length).toBeLessThanOrEqual(maxLength);
    expect(text.match(/^- /gm)).toHaveLength(memories.length);
    expect(new Set(memories.map((m: Json) => m.kind)).size).toBeGreaterThan(2);
  }
  const small = await profile({ maxLength: "600" });
  expect(small.text).not.toContain("xxx");
  expect(small.text).toContain("Fact number 29");
  expect(small.totalMemories).toBe(36);
});

test("checks access, scope and the query", async () => {
  expect((await f.get("/profile", {}, f.memberId)).status).toBe(403);
  const other = await f.get("/profile", { workspace: "other" }, f.memberId);
  expect(other.json.data.text).toBe("");
  expect((await f.request("GET", "/profile")).status).toBe(400);
  expect((await f.get("/profile", { maxLength: "99" })).status).toBe(400);
  expect((await f.get("/profile", { max: "200" })).status).toBe(400);
});
