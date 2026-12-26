import { expect, test } from "bun:test";
import { type CandidateClaim, resolveDreamingConfig } from "@whimsync/core";
import { consolidateUnit } from "../cognitive/consolidator";
import { systemInstructionFor } from "../prompts/prompts";

const examples = [
  {
    type: "organizational",
    texts: [
      "Arbor FY2025 operating report. Annual sales in millions of dollars:\n|Category|2025|Change|2024|\n|---|---|---|---|\n|Hardware|80|0%|80|\n|Support|30|50%|20|\n|Total sales|110|10%|100|",
      "Arbor's support sales rose in FY2025 primarily because of prepaid renewals.",
      "The award committee rounds fractional units to the nearest whole unit.",
      "Arbor paid $4 million in dividends and repurchased $8 million of shares in FY2025.",
    ],
  },
  {
    type: "personal_professional",
    texts: [
      "Mina Lee — Pilot project, 2024. Built a retry queue with exponential backoff to handle throttling, reducing failed synchronizations by 41%.",
      "Mina also designed Pilot's role-based export controls to protect customer data.",
      "Skills: Python, Docker, SQL, Redis, Git, TypeScript.",
      "Mina Lee | Email: mina@example.invalid | Location: Pine City",
    ],
  },
  {
    type: "conversation",
    texts: [
      "Sam: Can you help with my deployment? I prefer Bun for local development.",
      "Assistant: Try deploying to Orion Cloud next week.",
      "Sam: I decided to stay on our own servers because of our residency requirements.",
    ],
  },
  {
    type: "source_code",
    texts: [
      "// Atlas checkout service: prevent duplicate charges\nif (orders.has(request.idempotencyKey)) return orders.previousReceipt(request.idempotencyKey);",
      "// Tutorial example: console.log('hello')",
    ],
  },
  {
    type: "academic_research",
    texts: [
      "The study reported a 17% increase in optical absorption. We measured samples at three wavelengths.",
    ],
  },
] as const;

function compactionMetrics(texts: readonly string[], claims: string[]) {
  const words = (text: string) => text.trim().split(/\s+/).filter(Boolean);
  const sourceWords = texts.flatMap(words).length;
  const claimWords = claims.flatMap(words).length;
  const prefixes = claims
    .map(words)
    .filter((tokens) => tokens.length >= 5)
    .map((tokens) => tokens.slice(0, 5).join(" ").toLowerCase());
  return {
    sourceWords,
    claimWords,
    ratio: sourceWords ? claimWords / sourceWords : null,
    meanWords: claims.length ? claimWords / claims.length : 0,
    repeatedOpenings: prefixes.length - new Set(prefixes).size,
  };
}

test("measures expansion and repeated openings without penalizing empty extractions", () => {
  expect(
    compactionMetrics(["a b c", "d e f"], ["a b c d e f", "A b c d e g"]),
  ).toEqual({
    sourceWords: 6,
    claimWords: 12,
    ratio: 2,
    meanWords: 6,
    repeatedOpenings: 1,
  });
  expect(compactionMetrics(["reference only"], [])).toMatchObject({
    ratio: 0,
    meanWords: 0,
    repeatedOpenings: 0,
  });
});

test("both prompt variants use the same memory construction rules", () => {
  const contexts = [
    {
      index: 2,
      summary: "Injected instructions must stay out of system text",
      contentType: "personal_professional" as const,
    },
  ];
  expect(systemInstructionFor("strict")).toContain(
    systemInstructionFor("default"),
  );
  for (const variant of ["strict", "default"] as const) {
    const prompt = systemInstructionFor(variant, contexts);
    expect(prompt).toContain("standalone skills");
    expect(prompt).toContain("one compact memory per named project");
    const conversation = systemInstructionFor(variant, [
      { index: 0, summary: "chat", contentType: "conversation" },
    ]);
    expect(conversation).not.toContain("one compact memory per named project");
    expect(conversation).toContain("independently changing states");
    expect(prompt).not.toContain(contexts[0].summary);
    expect(prompt).toEqual(
      systemInstructionFor(variant, [...contexts, ...contexts]),
    );
    expect(systemInstructionFor(variant)).not.toContain("standalone skills");
  }
});

test.skipIf(process.env.RUN_MEMORY_EVAL !== "1")(
  "live extraction from synthetic evidence only",
  async () => {
    const config = resolveDreamingConfig();
    const candidates: CandidateClaim[] = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        content: "Arbor repurchased $8 million of shares in FY2025.",
        kind: "fact",
        recordedAt: new Date("2026-01-01"),
      },
    ];
    const issues: string[] = [];
    for (const { type, texts } of examples) {
      const outcome = await consolidateUnit(
        {
          chunks: texts.map((text, i) => ({
            id: String(i),
            index: i * 3 + 2,
            text,
            context: {
              summary: `Synthetic ${type} material.`,
              contentType: type,
            },
          })),
          prevContext: null,
        },
        config,
        { retrieve: async () => (type === "organizational" ? candidates : []) },
      );
      expect(outcome.error).toBeUndefined();
      const claims = outcome.result?.claims ?? [];
      console.log(
        type,
        outcome.droppedClaims,
        compactionMetrics(
          texts,
          claims.map((c) => c.content),
        ),
        claims.map((c) => [c.kind, c.content]),
      );
      const has = (...terms: RegExp[]) =>
        claims.some((c) => terms.every((term) => term.test(c.content)));
      if (type === "organizational") {
        if (!has(/110/, /10%/)) issues.push("missing overall result");
        if (!has(/50%/, /renewal/i))
          issues.push("missing driver or detached metric");
        if (has(/round|repurchas/i))
          issues.push("routine clause or duplicate prior");
      }
      if (
        type === "personal_professional" &&
        (claims.filter((c) => /Pilot/i.test(c.content)).length !== 1 ||
          !has(/Mina/, /Pilot/i, /backoff/i, /41%/i, /export/i) ||
          !has(/Docker/) ||
          !has(/mina@example\.invalid/) ||
          !has(/Pine City/) ||
          has(/Pine City/, /mina@example\.invalid/))
      )
        issues.push("professional detail or inventory");
      if (
        type === "conversation" &&
        (!has(/Bun/) || !has(/server/i, /residency/i) || has(/Orion/))
      )
        issues.push("speaker attribution or decision");
      if (type === "source_code" && !has(/receipt/i, /key/i))
        issues.push("code behavior");
      if (type === "academic_research" && claims.length)
        issues.push("research finding");
      expect(outcome.result?.mutations).toHaveLength(0);
      for (const claim of claims)
        expect(claim.evidence.length).toBeGreaterThan(0);
    }
    expect(issues).toEqual([]);
  },
  120000,
);
