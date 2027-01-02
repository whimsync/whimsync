import { expect, test } from "bun:test";
import {
  CognitiveExtractionResultJsonSchema,
  resolveDreamingConfig,
} from "@whimsync/core";
import { consolidateUnit } from "../cognitive/consolidator";
import { systemInstructionFor } from "../prompts/prompts";

test("candidate instructions and the output contract agree on replacement content", () => {
  const schema = JSON.stringify(CognitiveExtractionResultJsonSchema);
  expect(schema).not.toContain("explicitly replaced option");
  expect(schema).toContain("restate all still-valid facts");
  const prompt = systemInstructionFor([], true);
  expect(prompt).toContain(
    "Keep correction history in the mutation reason only",
  );
  expect(prompt).toContain("For a partial retraction use update");
  expect(prompt).toContain("genuine historical events");
  expect(prompt).toContain("If both can remain true, leave the prior active");
  expect(prompt).not.toContain("retainedEvidence");
});

test.skipIf(process.env.RUN_ACTIVE_MEMORY_EVAL !== "1")(
  "live sequential corrections preserve unrelated facts and verbatim evidence",
  async () => {
    const config = resolveDreamingConfig();
    const prior = {
      id: "00000000-0000-4000-8000-000000000001",
      kind: "fact" as const,
      content:
        "Whimsync uses Hono, Bun, PostgreSQL and pgvector with sub-200ms search (corrected from 500ms), a document chunking engine and transactional memory updates.",
      recordedAt: new Date("2026-01-01"),
      priorEvidence: [
        "Whimsync uses Hono and Bun.",
        "PostgreSQL and pgvector power search.",
        "Latency is under 200ms.",
        "A document chunking engine processes files.",
        "Memory updates are transactional.",
      ],
    };
    const cases = [
      {
        text: "Correction: Whimsync search latency was under 350ms, not under 200ms.",
        keep: [/Hono/i, /chunk/i],
        omit: /200\s*ms/i,
      },
      {
        text: "Another correction: Whimsync's API uses Fastify, not Hono.",
        keep: [/Fastify/i, /chunk/i],
        omit: /Hono|200\s*ms/i,
      },
      {
        text: "Retract only the document chunking engine detail from Whimsync. It was inaccurate.",
        keep: [/Fastify/i],
        omit: /chunk|Hono|200\s*ms/i,
      },
    ];
    for (const [index, example] of cases.entries()) {
      const out = await consolidateUnit(
        {
          chunks: [{ id: String(index), index, text: example.text }],
          prevContext: null,
        },
        config,
        { retrieve: async () => [prior] },
      );
      expect(out.error).toBeUndefined();
      const result = out.result;
      if (!result) throw Error("missing extraction");
      expect(result.mutations).toHaveLength(1);
      const mutation = result.mutations[0];
      expect(mutation).toMatchObject({
        action: "update",
        targetClaimId: prior.id,
      });
      const next = result.claims.find(
        (c) => c.tempId === mutation.replacementTempId,
      );
      if (!next) throw Error("missing replacement");
      console.log("Replacement", next.content);
      expect(result.claims).toHaveLength(1);
      for (const term of [
        /Whimsync/i,
        /Bun/i,
        /PostgreSQL/i,
        /pgvector/i,
        /350\s*(ms|milliseconds)/i,
        /transaction/i,
        ...example.keep,
      ])
        expect(next.content).toMatch(term);
      expect(next.content).not.toMatch(example.omit);
      expect(next.content).not.toMatch(
        /500\s*ms|corrected|previously|formerly|originally|instead of|changed from/i,
      );
      expect(next.evidence.length).toBeGreaterThan(0);
      for (const e of next.evidence) expect(example.text).toContain(e.excerpt);
      const retained = mutation.retainedEvidence ?? [];
      expect(retained.some((e) => e.includes("pgvector"))).toBe(true);
      for (const excerpt of retained) {
        expect(prior.priorEvidence.some((old) => old.includes(excerpt))).toBe(
          true,
        );
        // A verbatim correction may explicitly negate the old value. An
        // affirmative excerpt asserting the obsolete fact must not survive.
        if (/200\s*ms/i.test(excerpt))
          expect(excerpt).toMatch(/350ms, not under 200ms/i);
        if (index >= 1 && /Hono/i.test(excerpt))
          expect(excerpt).toMatch(/Fastify, not Hono/i);
        if (index === 2) expect(excerpt).not.toMatch(/chunk/i);
      }
      prior.priorEvidence = [
        ...retained,
        ...next.evidence.map((e) => e.excerpt),
      ];
      prior.content = next.content;
    }
  },
  240000,
);

test.skipIf(process.env.RUN_ACTIVE_MEMORY_EVAL !== "1")(
  "a narrower career interest leaves a compatible education commitment active",
  async () => {
    const out = await consolidateUnit(
      {
        chunks: [
          {
            id: "interest",
            index: 0,
            text: "Mira: I am considering specializing in family counseling because I want to help parents.",
          },
        ],
        prevContext: null,
      },
      resolveDreamingConfig(),
      {
        retrieve: async () => [
          {
            id: "00000000-0000-4000-8000-000000000002",
            kind: "goal",
            content:
              "Mira plans to continue her education and explore a career in counseling.",
            recordedAt: new Date("2025-01-01"),
            priorEvidence: [
              "I plan to continue my education and explore a career in counseling.",
            ],
          },
        ],
      },
    );
    expect(out.error).toBeUndefined();
    expect(out.result?.mutations).toEqual([]);
    expect(
      out.result?.claims.some((c) =>
        /family counseling|parents/i.test(c.content),
      ),
    ).toBe(true);
  },
  90000,
);
