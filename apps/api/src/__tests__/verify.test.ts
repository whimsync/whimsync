import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import * as ai from "@whimsync/ai";
import { db, schema } from "@whimsync/db";
import { settle, type VerifyRecord } from "../verify/judge";
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from "./workspaceFixture";

let f: WorkspaceFixture;
let embed: Mock<typeof ai.generateTextEmbedding>;
let infer: Mock<typeof ai.structuredInference>;
const model = process.env.LLM_MODEL;

/** A unit vector at an angle, so nearness can be chosen. */
const vector = (degrees = 0) => {
  const v = new Array(768).fill(0);
  v[0] = Math.cos((degrees * Math.PI) / 180);
  v[1] = Math.sin((degrees * Math.PI) / 180);
  return v;
};

interface Input {
  statement: string;
  records: {
    id: string;
    kind: string;
    state: string;
    text: string;
    sourceText?: string[];
    outdatedText?: string[];
  }[];
}
/** What the model was given in the last call. */
const input = (): Input => JSON.parse(infer.mock.calls.at(-1)?.[0].input ?? "");

/** Answers with quotes from the records whose text or source has them. */
function answer(verdict: string, ...quotes: string[]) {
  infer.mockImplementation(async () => ({
    findings: [],
    verdict,
    explanation: "Because.",
    quotes: quotes.map((quote) => ({
      quote,
      record:
        input().records.find((r) =>
          [r.text, ...(r.sourceText ?? [])].some((t) => t.includes(quote)),
        )?.id ?? "r1",
    })),
  }));
}

const verify = (statement: string, body: object = {}, userId?: string) =>
  f.request("POST", "/verify", {
    body: { statement, workspace: f.slug, ...body },
    userId,
  });

let source: { id: string };
let rome: { id: string };
let paris: { id: string };
let chunk: { id: string };
const chunkText = "Ada lives in Rome. She drinks tea.";

beforeAll(async () => {
  process.env.LLM_MODEL = "test-model";
  embed = spyOn(ai, "generateTextEmbedding").mockResolvedValue(vector());
  infer = spyOn(ai, "structuredInference");
  f = await createWorkspaceFixture();
  source = await f.addSource();
  chunk = await f.addChunk(source.id, 0, chunkText);
  const cite = (claimId: string, excerpt: string) =>
    db.insert(schema.evidence).values({
      claimId,
      chunkId: chunk.id,
      startOffset: chunkText.indexOf(excerpt),
      endOffset: chunkText.indexOf(excerpt) + excerpt.length,
      excerpt,
    });
  rome = await f.addClaim(source.id, {
    content: "Ada's home is Rome",
    status: "superseded",
    embedding: vector(5),
  });
  paris = await f.addClaim(source.id, {
    content: "Ada's home is Paris",
    embedding: vector(10),
  });
  await f.addEdge(paris.id, rome.id, { relation: "UPDATES" });
  await cite(rome.id, "Ada lives in Rome.");
  // Also behind a current memory, so not out of date
  await cite(rome.id, "She drinks tea.");
  const tea = await f.addClaim(source.id, {
    content: "Ada drinks tea",
    embedding: vector(20),
  });
  await cite(tea.id, "She drinks tea.");
  await f.addClaim(source.id, {
    content: "Pending secret",
    status: "pending_review",
    embedding: vector(),
  });
  await f.addClaim(source.id, {
    content: "Ada was on holiday",
    embedding: vector(30),
    forgetAfter: new Date(Date.now() - 1000),
  });
  await f.addClaim(source.id, {
    content: "Ada has a cat",
    status: "retracted",
    embedding: vector(40),
  });
});
beforeEach(() => {
  infer.mockReset();
  embed.mockClear();
});
afterAll(async () => {
  embed.mockRestore();
  infer.mockRestore();
  if (model === undefined) delete process.env.LLM_MODEL;
  else process.env.LLM_MODEL = model;
  await f.cleanup();
});

describe("POST /v1/verify", () => {
  test("gives the model current and old memories, and nothing pending", async () => {
    answer("unknown");
    const { status, json } = await verify("Ada likes chess");
    expect(status).toBe(200);
    expect(json.data).toEqual({
      verdict: "unknown",
      explanation: "Because.",
      quotes: [],
      currentMemories: [],
    });
    const { statement, records } = input();
    expect(statement).toBe("Ada likes chess");
    const states = Object.fromEntries(records.map((r) => [r.text, r.state]));
    expect(states).toEqual({
      "Ada's home is Paris": "current",
      "Ada drinks tea": "current",
      [chunkText]: "current",
      "Ada's home is Rome": "replaced",
      "Ada was on holiday": "expired",
      "Ada has a cat": "retracted",
    });
    const record = (text: string) => records.find((r) => r.text === text);
    expect(record("Ada drinks tea")?.sourceText).toEqual(["She drinks tea."]);
    expect(record("Ada's home is Rome")?.sourceText).toEqual([
      "Ada lives in Rome.",
      "She drinks tea.",
    ]);
    expect(record(chunkText)?.outdatedText).toEqual(["Ada lives in Rome."]);
  });

  test("returns exact quotes with their memory, chunk and source", async () => {
    answer("supported", "She drinks tea.", "drinks tea", "She drinks coffee.");
    const { json } = await verify("Ada drinks tea");
    expect(json.data.verdict).toBe("supported");
    expect(json.data.quotes).toHaveLength(2);
    expect(json.data.quotes[0]).toMatchObject({
      text: "She drinks tea.",
      chunkId: chunk.id,
      startOffset: 19,
      endOffset: 34,
      sourceId: source.id,
    });
    expect(json.data.quotes[0]).not.toHaveProperty("current");
  });

  test("an outdated statement comes with the current memory", async () => {
    answer("outdated", "home is Rome");
    const { json } = await verify("Ada lives in Rome");
    expect(json.data).toMatchObject({
      verdict: "outdated",
      quotes: [{ memoryId: rome.id, chunkId: null }],
      currentMemories: [{ id: paris.id, content: "Ada's home is Paris" }],
    });
  });

  test("an old part of a chunk supports nothing", async () => {
    infer.mockImplementation(async () => ({
      findings: [],
      verdict: "supported",
      explanation: "x",
      quotes: [
        {
          record: input().records.find((r) => r.text === chunkText)?.id,
          quote: "Ada lives in Rome",
        },
      ],
    }));
    const { json } = await verify("Ada lives in Rome");
    expect(json.data).toMatchObject({ verdict: "unknown", quotes: [] });
  });

  test("failures are a 503, never a verdict", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      infer.mockRejectedValue(new Error("secret key invalid"));
      const failed = await verify("Ada drinks tea");
      expect(failed.status).toBe(503);
      expect(JSON.stringify(failed.json)).not.toContain("secret");
      infer.mockResolvedValue({ verdict: "maybe" });
      expect((await verify("Ada drinks tea")).status).toBe(503);
      embed.mockRejectedValueOnce(new Error("timeout"));
      infer.mockClear();
      expect((await verify("Ada drinks tea")).status).toBe(503);
      expect(infer).not.toHaveBeenCalled();
      delete process.env.LLM_MODEL;
      expect((await verify("Ada drinks tea")).status).toBe(503);
    } finally {
      process.env.LLM_MODEL = "test-model";
      log.mockRestore();
    }
  });

  test("the call can be given up on", async () => {
    answer("unknown");
    await verify("Ada");
    expect(infer.mock.calls[0][0]).toMatchObject({ model: "test-model" });
    expect(infer.mock.calls[0][0].abortSignal).toBeInstanceOf(AbortSignal);
  });

  test("stays in the workspace and the given sources", async () => {
    answer("unknown");
    const other = await f.addSource();
    const { status, json } = await verify("Ada", { sourceIds: [other.id] });
    expect(status).toBe(200);
    // Nothing to judge, so the model is not asked
    expect(json.data.verdict).toBe("unknown");
    expect(infer).not.toHaveBeenCalled();
    const viewer = await verify("Ada", { workspace: "other" }, f.memberId);
    expect(viewer.status).toBe(200);
    expect(infer).not.toHaveBeenCalled();
    expect((await verify("Ada", {}, f.memberId)).status).toBe(403);
    const unknownSource = { sourceIds: [crypto.randomUUID()] };
    expect((await verify("Ada", unknownSource)).status).toBe(404);
  });

  test("needs a statement and a workspace", async () => {
    for (const [statement, body] of [
      ["", {}],
      ["  ", {}],
      ["x".repeat(2001), {}],
      ["Ada", { workspace: undefined }],
      ["Ada", { sourceIds: [] }],
      ["Ada", { model: "other" }],
    ] as const) {
      expect((await verify(statement, body)).status).toBe(400);
    }
  });
});

describe("Checking the model's answer", () => {
  const record = (state: VerifyRecord["state"], content: string) => ({
    memoryId: state,
    state,
    content,
    sourceId: "s",
    sourceTitle: null,
    occurredAt: null,
    recordedAt: new Date(),
    passages: [],
  });
  const records = new Map<string, VerifyRecord>([
    ["r1", record("current", "Rent is 900 euros")],
    ["r2", record("replaced", "Rent is 800 euros")],
  ]);
  const check = (
    verdict: "supported" | "contradicted" | "outdated" | "unknown",
    ...quotes: [string, string][]
  ) => {
    const result = settle(
      {
        verdict,
        explanation: "x",
        quotes: quotes.map(([id, quote]) => ({ record: id, quote })),
      },
      records,
    );
    return [result.verdict, ...result.quotes.map((q) => q.memoryId)];
  };

  test("drops quotes that are not in their record", () => {
    expect(check("supported", ["r1", "Rent is 900 euros"])).toEqual([
      "supported",
      "current",
    ]);
    for (const [id, quote] of [
      ["r1", "rent is 900 euros"],
      ["r1", "Rent is 800 euros"],
      ["r9", "Rent is 900 euros"],
      ["r1", " "],
    ]) {
      expect(check("supported", [id, quote])).toEqual(["unknown"]);
    }
    expect(check("contradicted")).toEqual(["unknown"]);
    expect(check("unknown", ["r1", "Rent is 900 euros"])).toEqual(["unknown"]);
  });

  test("needs a quote of the right kind", () => {
    const now: [string, string] = ["r1", "900 euros"];
    const before: [string, string] = ["r2", "800 euros"];
    expect(check("supported", before)).toEqual(["unknown"]);
    expect(check("contradicted", before)).toEqual(["unknown"]);
    expect(check("outdated", now)).toEqual(["unknown"]);
    expect(check("supported", now, before)).toEqual(["supported", "current"]);
    expect(check("outdated", now, before)).toEqual([
      "outdated",
      "current",
      "replaced",
    ]);
  });
});
