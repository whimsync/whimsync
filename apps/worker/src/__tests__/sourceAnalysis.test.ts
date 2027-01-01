import { expect, test } from "bun:test";
import { resolveDreamingConfig } from "@whimsync/core";
import {
  prepareRun,
  resolvePreviousInlineSummary,
} from "../cognitive/prepareRun";
import { buildCognitiveExtractionPrompt } from "../prompts/prompts";
import type { JevCaller } from "../services/jevClient";

const config = resolveDreamingConfig({});
const chunks = Array.from({ length: 807 }, (_, index) => ({
  id: String(index),
  index,
  text: `entry ${index}`,
  ingestionId: "file",
}));
const jev: JevCaller = async ({ questions }) => ({
  model: "test",
  answers: Object.fromEntries(Object.keys(questions).map((k) => [k, 0.9])),
  inputTokens: 1,
  outputTokens: 1,
});

test("one full summary before Jev for 807 file spans, with no model-selected indices", async () => {
  const seen: string[] = [];
  let scores = 0;
  const run = await prepareRun(
    {
      chunks: [...chunks].reverse(),
      inlineIds: new Set(),
      save: async (updates) => {
        seen.push(updates.get("file")?.summary ?? "");
      },
    },
    config,
    {
      summarize: async (text, cfg, usage) => {
        seen.push(text);
        usage({
          model: cfg.model,
          inputTokens: 123,
          outputTokens: 10,
          calls: 1,
        });
        return {
          summary: "Acme and Ada",
          contentType: "organizational",
          topics: [],
        };
      },
      jev: async (req) => {
        if (seen.length !== 2) throw Error("not saved");
        scores += Object.keys(req.questions).length;
        return jev(req);
      },
    },
  );
  expect(seen).toEqual([
    chunks.map((c) => c.text).join("\n\n"),
    "Acme and Ada",
  ]);
  expect(scores).toBe(807);
  expect(run.filter.decisions.filter((d) => d.kept)).toHaveLength(807);
  expect(run.analysis.usage[0]?.model).toBe("gemini-3.1-flash-lite");
  const context = run.units[0].chunks[0].context;
  if (!context) throw Error("Missing summary");
  expect(
    buildCognitiveExtractionPrompt("original", [], {
      sourceContexts: [{ index: 0, ...context }],
    }),
  ).toContain("Acme and Ada");
});

test("inline ingestions roll previousSummary forward while file ingestions stay independent", async () => {
  const input = {
    chunks: chunks
      .slice(0, 3)
      .map((c, index) => ({ ...c, ingestionId: String(index) })),
    inlineIds: new Set(["0", "1"]),
  };
  const seen: { text: string; prior?: string }[] = [];
  const summarize = async (
    text: string,
    _cfg: unknown,
    _usage: unknown,
    previousSummary?: string,
  ) => {
    seen.push({ text, prior: previousSummary });
    return {
      summary: previousSummary ? `${previousSummary} + ${text}` : text,
      contentType: text === "entry 2" ? "organizational" : "conversation",
    };
  };
  const first = await prepareRun(input, config, { summarize, jev });
  const retry = await prepareRun(
    { ...input, cached: first.analysis.summaries },
    config,
    { summarize, jev },
  );
  expect(seen).toEqual([
    { text: "entry 0", prior: undefined },
    { text: "entry 1", prior: "entry 0" },
    { text: "entry 2", prior: undefined },
  ]);
  expect(retry.units[0].chunks[1].context).toEqual({
    summary: "entry 0 + entry 1",
    contentType: "conversation",
    inline: true,
  });
  expect(retry.units[1].chunks[0].context).toEqual({
    summary: "entry 2",
    contentType: "organizational",
  });
  // Extraction prompt sends only the latest rolling inline summary, not both intermediate copies.
  const prompt = buildCognitiveExtractionPrompt("original", [], {
    sourceContexts: retry.units[0].chunks.map((c) => ({
      index: c.index,
      ...(c.context ?? { summary: "" }),
    })),
  });
  expect(prompt).toContain('context:\n["entry 0 + entry 1"]');
  expect(retry.ingestions).toEqual(first.ingestions);
  expect(retry.analysis.summaries.size).toBe(0);
});

test("retrying an older cached inline ingestion does not rewind the latest rolling baseline", async () => {
  const seen: { text: string; prior?: string }[] = [];
  const run = await prepareRun(
    {
      chunks: [
        { id: "c0", index: 0, text: "turn A", ingestionId: "A" },
        { id: "c1", index: 1, text: "turn C", ingestionId: "C" },
      ],
      inlineIds: new Set(["A", "C"]),
      previousSummary: "summary(A+B)",
      cached: new Map([
        ["A", { summary: "summary(A)", contentType: "conversation" }],
      ]),
    },
    config,
    {
      summarize: async (text, _cfg, _usage, previousSummary) => {
        seen.push({ text, prior: previousSummary });
        return {
          summary: `${previousSummary} + ${text}`,
          contentType: "conversation",
        };
      },
      jev,
    },
  );
  expect(seen).toEqual([{ text: "turn C", prior: "summary(A+B)" }]);
  expect(run.analysis.summaries.get("C")?.summary).toBe(
    "summary(A+B) + turn C",
  );
});

test("resolvePreviousInlineSummary combines legacy multi-inline baselines without touching rolling sources", () => {
  const history = [
    { type: "inline_text", summary: "Alice joined Acme." },
    { type: "file", summary: "Company handbook." },
    { type: "inline_text", summary: "Bob moved to Berlin." },
  ];
  // Legacy sources stored all ingestion summaries concatenated in history order.
  expect(
    resolvePreviousInlineSummary(
      history,
      "Alice joined Acme.\n\nCompany handbook.\n\nBob moved to Berlin.",
    ),
  ).toEqual({
    previousSummary: "Alice joined Acme.\n\nBob moved to Berlin.",
    isLegacy: true,
  });
  // Rolling sources store only the latest inline summary plus file summaries.
  expect(
    resolvePreviousInlineSummary(
      history,
      "Bob moved to Berlin.\n\nCompany handbook.",
    ),
  ).toEqual({
    previousSummary: "Bob moved to Berlin.",
    isLegacy: false,
  });
  // Oversized legacy summaries stay within 3500 chars while preserving every entry.
  const s1 = `FIRST:${"a".repeat(2500)}`;
  const s2 = `SECOND:${"b".repeat(2500)}`;
  const long = resolvePreviousInlineSummary(
    [
      { type: "inline_text", summary: s1 },
      { type: "inline_text", summary: s2 },
    ],
    `${s1}\n\n${s2}`,
  );
  expect(long.isLegacy).toBe(true);
  expect(long.previousSummary.length).toBeLessThanOrEqual(3500);
  expect(long.previousSummary).toContain("FIRST:");
  expect(long.previousSummary).toContain("SECOND:");

  // When older ingestion A is retried after B and writes cumulative summary(B+A)
  // to sources.summary, pick A (matching sources.summary) rather than newer row B.
  expect(
    resolvePreviousInlineSummary(
      [
        { type: "inline_text", summary: "summary(B+A)" },
        { type: "inline_text", summary: "summary(B)" },
        { type: "file", summary: "handbook.pdf" },
      ],
      "summary(B+A)\n\nhandbook.pdf",
    ),
  ).toEqual({
    previousSummary: "summary(B+A)",
    isLegacy: false,
  });
});

test("legacy summaries reuse the text without guessing a guide", async () => {
  const result = await prepareRun(
    {
      chunks: chunks.slice(0, 1),
      cached: new Map([["file", { summary: "Earlier summary" }]]),
    },
    config,
    {
      jev,
      summarize: async () => {
        throw Error("unexpected summary call");
      },
    },
  );
  expect(result.analysis.failedIngestions).toBe(0);
  expect(result.units[0].chunks[0].context).toEqual({
    summary: "Earlier summary",
  });
  expect(result.ingestions[0].contentType).toBe("unknown");
});

test.skipIf(process.env.RUN_SUMMARY_EVAL !== "1")(
  "classifies synthetic documents by primary purpose",
  async () => {
    for (const [expected, text] of [
      [
        "organizational",
        "Arbor Inc. Form 10-K. Annual report FY2025. Total revenue rose 8% to $19 million. Directors and executive officers: Mira Lee, CEO since 2020, previously an engineer at Pine. Exhibit 19: Officers must pre-clear transactions. Signed by Mira Lee.",
      ],
      [
        "personal_professional",
        "Mira Lee | mira@example.org | Professional summary: Software engineer. Skills: Rust, Go. Experience: Arbor Inc., 2020-present. Built a reporting service for annual filings.",
      ],
      [
        "academic_research",
        "Reaction kinetics of compound X. Mira Lee, Arbor University. Abstract: We studied reaction rates at three temperatures. Methods: We measured absorbance. Results: The rate doubled. Correspondence: mira@example.org.",
      ],
    ]) {
      const result = await prepareRun(
        { chunks: [{ id: "sample", index: 0, text }] },
        resolveDreamingConfig(),
        { jev },
      );
      expect(result.ingestions[0].contentType).toBe(expected);
    }
  },
  90000,
);

test("oversized input never triggers extra calls or suppresses Jev", async () => {
  let calls = 0;
  const result = await prepareRun({ chunks }, config, {
    summarize: async () => {
      calls++;
      throw Error("too large");
    },
    jev,
  });
  expect(calls).toBe(1);
  expect(result.analysis.failedIngestions).toBe(1);
  expect(result.analysis.summaries.size).toBe(0);
  expect(result.filter.decisions).toHaveLength(807);
});
