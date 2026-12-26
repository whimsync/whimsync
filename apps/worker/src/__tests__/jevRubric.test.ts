import { expect, test } from "bun:test";
import { type ContentKind, resolveDreamingConfig } from "@whimsync/core";
import {
  buildJevBatchPayload,
  type DreamChunk,
  filterChunks,
} from "../cognitive/noiseGate";

const cases: [ContentKind, string, string, string][] = [
  [
    "organizational",
    "Arbor annual financial report and exhibits.",
    "Arbor closed its largest factory after flooding, moving production inland to reduce downtime.",
    "Arbor rounds vested stock units to the nearest whole share.",
  ],
  [
    "organizational",
    "Arbor annual financial report and exhibits.",
    "Arbor revenue fell 22% in 2025 after its largest customer cancelled.",
    "Arbor reported accrued prepaid expenses of $42,100 at year end.",
  ],
  [
    "academic_research",
    "Paper about optical absorption.",
    "The lab adopted the method as its standard quality check after repeated equipment failures.",
    "We measured absorption at three wavelengths and observed a 12% increase.",
  ],
  [
    "conversation",
    "Ari is discussing databases with an assistant.",
    "Can you help me migrate? I always use Postgres for client projects.",
    "Assistant: You could use Redis for this project.",
  ],
  [
    "personal_professional",
    "Mina's resume and work history.",
    "Mina cut billing latency by 40% by batching invoice writes.",
    "Passionate, driven and always striving for excellence.",
  ],
  [
    "personal_professional",
    "Mina's resume and work history.",
    "Skills: Java, Python, Redis, SQL, Docker, C++, CSS, Git.",
    "Table of contents: Education, Skills, Work History.",
  ],
  [
    "personal_professional",
    "Mina's resume and work history.",
    "Mina Lee | Email: mina@example.invalid | Location: Pine City",
    "Page 1 of 2",
  ],
  [
    "personal_professional",
    "Mina's resume and work history.",
    "Summary: Full-stack engineer responsible for React frontends and Node APIs from design through deployment.",
    "Professional Summary",
  ],
  [
    "technical_documentation",
    "Ledger architecture and usage guide.",
    "Ledger keeps invoice creation and payment recording atomic in PostgreSQL to avoid partial writes.",
    "PostgreSQL transactions group multiple operations into a single unit.",
  ],
  [
    "source_code",
    "Checkout service source and examples.",
    "// Checkout rejects expired sessions before charging\nif (session.expired) throw new PaymentBlocked();",
    "import { format } from 'date-fns';",
  ],
  [
    "instructional",
    "Deployment instructions and examples.",
    "Our release team requires two approvals before production deployments.",
    "Step 2: Run the sample app and open localhost.",
  ],
  [
    "reference",
    "Reference notes with project decisions.",
    "The Beacon team decided to delay launch until the audit is complete.",
    "An audit is an independent evaluation of records.",
  ],
  [
    "metadata",
    "Project archive and index.",
    "Project Juniper was cancelled after funding was withdrawn.",
    "Table of contents: 1. Project Juniper ... page 5.",
  ],
  [
    "other",
    "Mixed notes.",
    "My visa expires in June and I must renew it before traveling.",
    "Thanks, that sounds great!",
  ],
];
const chunks: DreamChunk[] = cases.flatMap(
  ([contentType, summary, keep, drop], i) =>
    [keep, drop].map((text, j) => ({
      index: i * 2 + j,
      id: String(i * 2 + j),
      text,
      context: { contentType, summary },
    })),
);

test("mixed batches reference only the matching guide and summary, once per source", () => {
  const { state, questions } = buildJevBatchPayload([
    chunks[0],
    chunks[1],
    chunks[4],
    { id: "plain", index: 99, text: "Thanks!" },
  ]);
  expect(state.summary0).toBe(cases[0][1]);
  expect(state.summary1).toBe(cases[2][1]);
  expect(state.summary2).toBeUndefined();
  expect(state.guide_organizational).toContain("material");
  expect(state.guide_academic_research).toContain("experiments");
  expect(state.guide_source_code).toBeUndefined();
  expect(state.c0).toBe(chunks[0].text);
  for (const i of [0, 1]) {
    const rule = JSON.stringify(questions[`chunk_${i}`].instructions);
    expect(rule).toContain("`guide_organizational`");
    expect(rule).toContain("`summary0`");
    expect(rule).not.toContain("academic_research");
  }
  expect(JSON.stringify(questions.chunk_2.instructions)).toContain(
    "`guide_academic_research`",
  );
  expect(questions.chunk_3.instructions).toMatchObject({
    rule: "`rubrics.question`",
  });
});

test("all content kinds keep the same decision and never change the text", () => {
  for (const c of chunks) {
    const { state, questions } = buildJevBatchPayload([c]);
    expect(state.c0).toBe(c.text);
    expect(questions.chunk_0.criteria).toEqual({
      true: "`rubrics.true`",
      false: "`rubrics.false`",
    });
    expect(state[`guide_${c.context?.contentType}`]).toBeString();
  }
});

// Explicit opt-in only. No database or extraction calls.
test.skipIf(process.env.RUN_JEV_EVAL !== "1")(
  "live Jev retention pairs",
  async () => {
    const cfg = resolveDreamingConfig(
      {},
      {
        filter: {
          failOpen: false,
          jevModel: process.env.JEV_MODEL || "jev-latest",
        },
      },
    );
    const scores = [];
    for (let i = 0; i < chunks.length; i += 2) {
      const result = await filterChunks(
        { chunks: chunks.slice(i, i + 2) },
        cfg.filter,
      );
      const [keep, drop] = result.decisions;
      scores.push({
        type: cases[i / 2][0],
        keep: keep.score,
        drop: drop.score,
        correct: Number(keep.kept) + Number(!drop.kept),
      });
    }
    console.table(scores);
    expect(scores.reduce((n, row) => n + row.correct, 0)).toBe(chunks.length);
  },
  90000,
);
