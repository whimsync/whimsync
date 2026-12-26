import { expect, test } from "bun:test";
import { groundedResult } from "../cognitive/consolidator";
import { evidenceMatcher } from "../cognitive/evidenceMatcher";

test("repairs formatting without changing the cited source or slice coordinates", () => {
  const text =
    "🙂 # Experience\r\n- Built a **hybrid API** with _SQL_ and <sup>Redis</sup> for clients.\nSee [Mina](https://example.invalid) for details.";
  const chunks = [
    {
      id: "span",
      ingestionId: "resume",
      chunkId: "original",
      index: 7,
      offset: 31,
      text,
    },
    { id: "b", index: 9, ingestionId: "other", text: "Unrelated" },
  ];
  const claim = {
    tempId: "a",
    kind: "fact" as const,
    content: "Mina built an API",
    confidence: 1,
    categories: [],
    occurredAt: null,
    forgetAfter: null,
    evidence: [
      {
        chunkIndex: 7,
        excerpt: "Built a hybrid API with SQL and Redis for clients.",
      },
      { chunkIndex: 7, excerpt: "Experience - Built" },
      { chunkIndex: 7, excerpt: "See Mina for details." },
      { chunkIndex: 7, excerpt: "unverified" },
      { chunkIndex: 7, excerpt: "clients." },
    ],
  };
  const out = groundedResult(
    {
      claims: [claim],
      mutations: [],
      entityRelationships: [],
      memoryRelationships: [],
    },
    chunks,
  );
  expect(out.evidence).toHaveLength(4);
  expect(out.diagnostics[0]).toMatchObject({
    ingestionId: "resume",
    acceptedClaims: 1,
    evidence: {
      markdownNormalized: 2,
      whitespaceNormalized: 1,
      exact: 1,
      unresolved: 1,
    },
  });
  for (const ev of out.evidence) {
    expect(ev.chunkId).toBe("original");
    expect(
      text.slice(Number(ev.startOffset) - 31, Number(ev.endOffset) - 31),
    ).toBe(ev.excerpt);
  }
  expect(out.evidence[0].excerpt).toContain("**hybrid API**");
  expect(out.result.claims[0].evidence[0].excerpt).toBe(
    out.evidence[0].excerpt,
  );
});

test("nested link labels and spaced punctuation map to exact raw slices", () => {
  const text =
    "- **Pilot** [[GitHub]](https://example.invalid/pilot) _2025_ with **citations** .";
  const hit = evidenceMatcher([{ index: 0, id: "id", text }])(
    0,
    "Pilot [GitHub] 2025 with citations.",
  );
  expect(hit?.method).toBe("markdownNormalized");
  expect(text.slice(hit?.start, hit?.end)).toContain(
    "[[GitHub]](https://example.invalid/pilot)",
  );
});

test("source code keeps literal formatting in citations", () => {
  const match = evidenceMatcher([
    {
      index: 0,
      id: "a",
      text: "return _value_ + 1",
      context: { summary: "Calculation", contentType: "source_code" },
    },
  ]);
  expect(match(0, "return value + 1")).toBeNull();
  expect(match(0, "return _value_ + 1")?.method).toBe("exact");
});

test("rejects ambiguous matches, changed facts and mismatched links", () => {
  const match = evidenceMatcher([
    {
      index: 0,
      id: "a",
      text: "A **new** API. A _new_ API. Paid $42. Paid $42. See [Mina](https://example.invalid) here.",
    },
  ]);
  for (const needle of [
    "A new API",
    "Paid $42.",
    "Paid $43.",
    " ",
    "See [Mina](https://other.invalid) here.",
    "A revised API",
  ])
    expect(match(0, needle)).toBeNull();
});

test("ambiguous cross-chunk repairs stay unresolved, declared chunks win", () => {
  const match = evidenceMatcher([
    { index: 1, id: "a", text: "Built **an** API" },
    { index: 2, id: "b", text: "Built _an_ API" },
  ]);
  expect(match(99, "Built an API")).toBeNull();
  expect(match(2, "Built an API")?.chunk.id).toBe("b");
});
