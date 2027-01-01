import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { getPendingDreamStats } from "../services/dreamProgress";

let embedSingleCalls = 0;
mock.module("../services/embeddingService", () => ({
  generateTextEmbedding: async (): Promise<number[]> => {
    embedSingleCalls++;
    return Array(768).fill(0.4);
  },
  generateTextEmbeddingsBatch: async (texts: string[]): Promise<number[][]> =>
    texts.map(() => Array(768).fill(0.4)),
}));

import {
  type CognitiveExtractionResult,
  DEFAULT_DREAMING_CONFIG,
  type DreamingConfig,
  mergeDreamingConfig,
} from "@whimsync/core";
import {
  and,
  db,
  eq,
  inArray,
  lockNextChunkIndex,
  schema,
  sql,
} from "@whimsync/db";
import { runConsolidation } from "../cognitive/dreamRun";
import { fetchCandidateClaims } from "../services/claimPersistence";
import { computeScheduleDelayMs } from "../services/dreamScheduler";
import type { JevCaller } from "../services/jevClient";
import {
  cleanupWorkerScopes,
  getIngestion,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

const CONFIG: DreamingConfig = mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, {
  summary: { enabled: false },
  retrieval: { strategy: "hybrid_recent", topK: 5, recentK: 2 },
});

const NOISE = "Hey everyone, mic check, can you hear me?";
const QUESTION = "Should the billing ledger use Postgres or Mongo?";
const DECISION = "Definitely the first one, strict ACID matters most.";
const EXAM = "I have an exam tomorrow.";

/** Scores chunks by content: anything with "mic check" or QUESTION is noise. */
const fakeJev: JevCaller = async (req) => {
  const state = req.state as Record<string, unknown>;
  return {
    answers: Object.fromEntries(
      Object.keys(req.questions).map((k) => {
        const idx = Number(k.replace("chunk_", ""));
        const text = String(state[`c${idx}`] ?? "");
        return [k, text.includes("mic check") || text === QUESTION ? 0.1 : 0.9];
      }),
    ),
    inputTokens: 10,
    outputTokens: 0,
    model: "jev-test",
  };
};

function decisionResult(): CognitiveExtractionResult {
  return {
    claims: [
      {
        tempId: "c1",
        content: "Billing ledger uses PostgreSQL for strict ACID guarantees.",
        kind: "decision",
        confidence: 0.9,
        categories: ["billing"],
        occurredAt: null,
        forgetAfter: null,
        evidence: [{ chunkIndex: 2, excerpt: "strict ACID matters most" }],
      },
      {
        tempId: "c2",
        content: "User has an exam on 2026-12-11.",
        kind: "fact",
        confidence: 0.9,
        categories: [],
        occurredAt: null,
        forgetAfter: "2026-12-12T00:00:00Z",
        evidence: [{ chunkIndex: 3, excerpt: "exam tomorrow" }],
      },
    ],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [],
  };
}

async function seedPendingChunks(
  scope: WorkerTestScope,
  texts: string[],
  withEmbeddings = true,
  file = false,
): Promise<{ ingestionId: string; chunkIds: string[] }> {
  return db.transaction(async (tx) => {
    const [ingestion] = await tx
      .insert(schema.ingestions)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        sourceType: file ? "binary_document" : "inline_text",
        rawStorageKey: file ? crypto.randomUUID() : null,
        rawText: file ? null : texts.join("\n"),
        status: "completed",
        totalChunks: texts.length,
        processedChunks: texts.length,
        dreamingStatus: "queued",
      })
      .returning({ id: schema.ingestions.id });
    const base = await lockNextChunkIndex(tx, scope.sourceId);
    const rows = await tx
      .insert(schema.chunks)
      .values(
        texts.map((text, i) => ({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          chunkIndex: base + i,
          chunkStartOffset: 0,
          chunkEndOffset: text.length,
          rawText: text,
          embedding: withEmbeddings ? Array(768).fill(0.4) : null,
          status: "completed" as const,
        })),
      )
      .returning({ id: schema.chunks.id });
    await tx.insert(schema.ingestionChunks).values(
      rows.map((row, i) => ({
        sourceId: scope.sourceId,
        ingestionId: ingestion.id,
        chunkId: row.id,
        chunkStartOffset: 0,
        chunkEndOffset: (texts[i] as string).length,
        taskType: "memory" as const,
        dreamStatus: "pending" as const,
      })),
    );
    return { ingestionId: ingestion.id, chunkIds: rows.map((r) => r.id) };
  });
}

async function chunkRows(ids: string[]) {
  return db
    .select({
      id: schema.chunks.id,
      rawText: schema.chunks.rawText,
      dreamStatus: schema.ingestionChunks.dreamStatus,
      dreamScore: schema.ingestionChunks.dreamScore,
    })
    .from(schema.chunks)
    .innerJoin(
      schema.ingestionChunks,
      eq(schema.ingestionChunks.chunkId, schema.chunks.id),
    )
    .where(inArray(schema.chunks.id, ids));
}

let scope: WorkerTestScope;

describe("Consolidation run (`runConsolidation`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope({ team: "billing" });
    await db
      .update(schema.sources)
      .set({ title: "Choosing DB for billing ledger" })
      .where(eq(schema.sources.id, scope.sourceId));
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("file appends retain independent summaries and only cited claims become active", async () => {
    const local = await seedWorkerScope();
    try {
      const config = mergeDreamingConfig(CONFIG, {
        summary: { enabled: true },
        retrieval: { topK: 0 },
      });
      for (const title of ["Study", "Ledger"]) {
        const { ingestionId } = await seedPendingChunks(
          local,
          [QUESTION, DECISION],
          true,
          true,
        );
        const run = await runConsolidation(
          { ...local, mode: "instant", ingestionId },
          {
            config,
            finalAttempt: true,
            deps: {
              summarize: async () => ({
                summary: title,
                contentType:
                  title === "Study"
                    ? "academic_research"
                    : "technical_documentation",
              }),
              jev: async (req) => ({
                ...(await fakeJev(req)),
                answers: {
                  chunk_0: 0.1,
                  chunk_1: title === "Study" ? 0.1 : 0.95,
                },
              }),
              extract: async () => decisionResult(),
            },
          },
        );
        expect(run.filtered).toBe(title === "Study" ? 2 : 1);
        const [row] = await db
          .select()
          .from(schema.ingestions)
          .where(eq(schema.ingestions.id, ingestionId));
        expect(row.memorySummary).toBe(title);
        expect(row.memoryContentType).toBe(
          title === "Study" ? "academic_research" : "technical_documentation",
        );
      }
      const [source] = await db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.id, local.sourceId));
      expect(source.summary).toBe("Study\n\nLedger");
      const stored = await db
        .select()
        .from(schema.memoryClaims)
        .where(eq(schema.memoryClaims.sourceId, local.sourceId));
      expect(stored).toHaveLength(1);
      expect(stored[0].content).toContain("PostgreSQL");
    } finally {
      await cleanupWorkerScopes([local]);
    }
  });

  test("rolls summaries across filtered runs and preserves a concurrent replacement", async () => {
    const local = await seedWorkerScope();
    try {
      const config = mergeDreamingConfig(CONFIG, {
        summary: { enabled: true },
      });
      for (const [after, expected] of [
        ["Ledger", "Ledger"],
        ["Ledger project", "Ledger\n\nLedger project"],
        ["Stale", null],
      ] as const) {
        const { ingestionId } = await seedPendingChunks(local, [NOISE]);
        const result = await runConsolidation(
          { ...local, mode: "instant", ingestionId },
          {
            config,
            finalAttempt: true,
            deps: {
              jev: fakeJev,
              summarize: async () => {
                if (after === "Stale")
                  await db
                    .update(schema.sources)
                    .set({ summary: null })
                    .where(eq(schema.sources.id, local.sourceId));
                return {
                  summary: after,
                  contentType: "conversation",
                };
              },
            },
          },
        );
        expect(result.outcome?.analysis.failedIngestions).toBe(0);
        expect(result.filtered).toBe(1);
        const [row] = await db
          .select({ summary: schema.sources.summary })
          .from(schema.sources)
          .where(eq(schema.sources.id, local.sourceId));
        expect(row.summary).toBe(expected);
      }
    } finally {
      await cleanupWorkerScopes([local]);
    }
  });

  test("stops without an error when the source is deleted during the run", async () => {
    const local = await seedWorkerScope();
    try {
      const { ingestionId } = await seedPendingChunks(local, [
        NOISE,
        QUESTION,
        DECISION,
        EXAM,
      ]);
      const result = await runConsolidation(
        { ...local, mode: "instant", ingestionId },
        {
          finalAttempt: false,
          config: CONFIG,
          deps: {
            jev: fakeJev,
            extract: async () => {
              await db
                .delete(schema.sources)
                .where(eq(schema.sources.id, local.sourceId));
              return decisionResult();
            },
          },
        },
      );
      expect(result.committedUnits).toBe(0);
      const claims = await db
        .select()
        .from(schema.memoryClaims)
        .where(eq(schema.memoryClaims.workspaceId, local.workspaceId));
      expect(claims).toEqual([]);
    } finally {
      await cleanupWorkerScopes([local]);
    }
  });

  test("filters noise, reuses chunk embeddings, consolidates and settles dreaming", async () => {
    embedSingleCalls = 0;
    const { ingestionId, chunkIds } = await seedPendingChunks(scope, [
      NOISE,
      QUESTION,
      DECISION,
      EXAM,
    ]);
    const seen: { prevContext?: string | null }[] = [];

    const summary = await runConsolidation(
      { ...scope, mode: "instant", ingestionId },
      {
        finalAttempt: false,
        config: CONFIG,
        deps: {
          jev: fakeJev,
          extract: async (_text, _candidates, options) => {
            seen.push(options);
            return decisionResult();
          },
        },
      },
    );

    expect(embedSingleCalls).toBe(0);
    expect(summary.claimed).toBe(4);
    expect(summary.filtered).toBe(2);
    expect(summary.committedUnits).toBe(1);
    expect(seen[0]?.prevContext).toBe(QUESTION);

    const rows = new Map((await chunkRows(chunkIds)).map((r) => [r.id, r]));
    const [noise, question, decision, exam] = chunkIds.map((id) =>
      rows.get(id),
    );
    expect(noise?.dreamStatus).toBe("filtered");
    expect(noise?.dreamScore).toBeCloseTo(0.1);
    expect(question?.dreamStatus).toBe("filtered");
    expect(decision?.dreamStatus).toBe("consolidated");
    expect(exam?.dreamStatus).toBe("consolidated");

    const claims = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.sourceId, scope.sourceId));
    expect(claims.every((c) => c.status === "active")).toBe(true);
    const examClaim = claims.find((c) => c.content.includes("exam"));
    expect(examClaim?.forgetAfter?.toISOString()).toBe(
      "2026-12-12T00:00:00.000Z",
    );

    const evidence = await db
      .select()
      .from(schema.evidence)
      .where(
        inArray(
          schema.evidence.claimId,
          claims.map((c) => c.id),
        ),
      );
    const examEvidence = evidence.find((e) => e.excerpt === "exam tomorrow");
    expect(examEvidence?.chunkId).toBe(chunkIds[3]);
    expect(examEvidence?.startOffset).toBe(EXAM.indexOf("exam tomorrow"));

    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("completed");
  });

  test("claims get the source's current metadata, not the run's starting snapshot", async () => {
    const synced = await seedWorkerScope({ team: "billing" });
    try {
      await seedPendingChunks(synced, [DECISION]);
      await runConsolidation(
        { ...synced, mode: "instant" },
        {
          finalAttempt: false,
          config: CONFIG,
          deps: {
            jev: fakeJev,
            extract: async () => {
              // An append changes the metadata while the model is running
              await db
                .update(schema.sources)
                .set({ metadata: { team: "ledger" } })
                .where(eq(schema.sources.id, synced.sourceId));
              return decisionResult();
            },
          },
        },
      );

      const claims = await db
        .select()
        .from(schema.memoryClaims)
        .where(eq(schema.memoryClaims.sourceId, synced.sourceId));
      expect(claims.length).toBeGreaterThan(0);
      for (const claim of claims) {
        expect(claim.metadata).toEqual({ team: "ledger" });
      }
    } finally {
      await cleanupWorkerScopes([synced]);
    }
  });

  test("a failed unit releases its chunks for retry, then fails them on the last attempt", async () => {
    const { ingestionId, chunkIds } = await seedPendingChunks(scope, [
      DECISION,
    ]);
    const failing = {
      jev: fakeJev,
      extract: async (): Promise<CognitiveExtractionResult> => {
        throw new Error("model overloaded");
      },
    };

    const captureError = async (
      fn: () => Promise<unknown>,
    ): Promise<Error | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err : new Error(String(err));
      }
    };

    const retryErr = await captureError(() =>
      runConsolidation(
        { ...scope, mode: "instant" },
        { finalAttempt: false, config: CONFIG, deps: failing },
      ),
    );
    expect(retryErr?.message).toContain("model overloaded");
    expect((await chunkRows(chunkIds))[0]?.dreamStatus).toBe("pending");
    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("pending");

    const finalErr = await captureError(() =>
      runConsolidation(
        { ...scope, mode: "instant" },
        { finalAttempt: true, config: CONFIG, deps: failing },
      ),
    );
    expect(finalErr).toBeInstanceOf(Error);
    expect((await chunkRows(chunkIds))[0]?.dreamStatus).toBe("failed");
    expect((await getIngestion(ingestionId)).dreamingStatus).toBe("failed");
  });

  test("saves why proposed memories were dropped, with the slice they came from", async () => {
    const { ingestionId, chunkIds } = await seedPendingChunks(scope, [
      DECISION,
      EXAM,
    ]);
    const [base] = decisionResult().claims;
    const quoting = (excerpt: string, chunkIndex: number) => [
      { chunkIndex, excerpt },
    ];
    const kept = {
      ...base,
      content: "The exam is soon.",
      evidence: quoting("exam tomorrow", 1),
    };
    await runConsolidation(
      { ...scope, mode: "instant", ingestionId },
      {
        finalAttempt: false,
        config: CONFIG,
        deps: {
          jev: fakeJev,
          extract: async () => ({
            claims: [
              kept,
              { ...kept, tempId: "c2" },
              {
                ...base,
                tempId: "c3",
                content: "Made up",
                evidence: quoting("never said this", 0),
              },
              { ...base, tempId: "c4", content: "No quote", evidence: [] },
            ],
            memoryRelationships: [],
            entityRelationships: [],
            mutations: [],
          }),
        },
      },
    );
    const rows = await db
      .select({
        content: schema.droppedClaims.content,
        reason: schema.droppedClaims.reason,
        chunkId: schema.ingestionChunks.chunkId,
      })
      .from(schema.droppedClaims)
      .leftJoin(
        schema.ingestionChunks,
        eq(schema.ingestionChunks.id, schema.droppedClaims.ingestionChunkId),
      )
      .where(eq(schema.droppedClaims.ingestionId, ingestionId))
      .orderBy(schema.droppedClaims.content);
    expect(rows).toEqual([
      { content: "Made up", reason: "unsupported", chunkId: chunkIds[0] },
      { content: "No quote", reason: "unsupported", chunkId: null },
      { content: kept.content, reason: "duplicate", chunkId: chunkIds[1] },
    ]);
  });

  test("a failed mutation commit discards the unit's pending claims before the retry", async () => {
    const { chunkIds } = await seedPendingChunks(scope, [DECISION]);
    const claim = {
      ...decisionResult().claims[0],
      content: "Retried units keep one copy of the ledger decision.",
      evidence: [{ chunkIndex: 0, excerpt: "strict ACID matters most" }],
    };
    const extractWith = (
      memoryRelationships: CognitiveExtractionResult["memoryRelationships"],
    ) => ({
      jev: fakeJev,
      extract: async (): Promise<CognitiveExtractionResult> => ({
        claims: [claim],
        memoryRelationships,
        entityRelationships: [],
        mutations: [],
      }),
    });
    const sourceClaims = () =>
      db
        .select({ status: schema.memoryClaims.status })
        .from(schema.memoryClaims)
        .where(
          and(
            eq(schema.memoryClaims.sourceId, scope.sourceId),
            eq(schema.memoryClaims.content, claim.content),
          ),
        );

    // A relationship to a claim that does not exist rolls the commit back
    const hallucinatedEdge = {
      sourceTempId: claim.tempId,
      targetIdOrTempId: crypto.randomUUID(),
      relation: "DERIVES" as const,
      reason: "points at a claim that was never stored",
    };
    const failure = await runConsolidation(
      { ...scope, mode: "instant" },
      {
        finalAttempt: false,
        config: CONFIG,
        deps: extractWith([hallucinatedEdge]),
      },
    ).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(await sourceClaims()).toEqual([]);
    expect((await chunkRows(chunkIds))[0]?.dreamStatus).toBe("pending");

    const summary = await runConsolidation(
      { ...scope, mode: "instant" },
      { finalAttempt: false, config: CONFIG, deps: extractWith([]) },
    );
    expect(summary.committedUnits).toBe(1);
    expect(await sourceClaims()).toEqual([{ status: "active" }]);
  });

  test("with nothing pending the run is a no-op", async () => {
    const summary = await runConsolidation(
      { ...scope, mode: "dynamic" },
      { finalAttempt: false, config: CONFIG, deps: { jev: fakeJev } },
    );
    expect(summary.claimed).toBe(0);
  });

  test("retrieval excludes expired and non-active claims", async () => {
    const insert = (content: string, extra: Record<string, unknown>) =>
      db
        .insert(schema.memoryClaims)
        .values({
          orgId: scope.orgId,
          workspaceId: scope.workspaceId,
          sourceId: scope.sourceId,
          content,
          kind: "fact",
          status: "active",
          embedding: Array(768).fill(0.4),
          ...extra,
        })
        .returning({ id: schema.memoryClaims.id });
    const [expired] = await insert("Expired claim.", {
      forgetAfter: sql`now() - interval '1 day'`,
    });
    const [pending] = await insert("Pending claim.", {
      status: "pending_review",
    });
    const [live] = await insert("Live claim.", {
      forgetAfter: sql`now() + interval '1 day'`,
    });

    const candidates = await fetchCandidateClaims({
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      queryText: "claim",
      queryEmbedding: Array(768).fill(0.4),
      retrieval: { ...CONFIG.retrieval, topK: 50 },
    });
    const ids = candidates.map((c) => c.id);
    expect(ids).toContain(live?.id);
    expect(ids).not.toContain(expired?.id);
    expect(ids).not.toContain(pending?.id);
  });

  test("commits units sequentially so unit 2 retrieves claims created by unit 1", async () => {
    await seedPendingChunks(scope, [
      "First decision: billing uses PostgreSQL.",
      "Second update: team confirms PostgreSQL migration.",
    ]);
    const seenCandidates: string[][] = [];
    let call = 0;

    const summary = await runConsolidation(
      { ...scope, mode: "instant" },
      {
        finalAttempt: false,
        config: mergeDreamingConfig(CONFIG, {
          context: { maxGroupChunks: 1, attachPrevChunk: false },
          retrieval: { strategy: "hybrid_recent", topK: 15, recentK: 5 },
        }),
        deps: {
          jev: fakeJev,
          extract: async (_text, candidates) => {
            seenCandidates.push(candidates.map((c) => c.content));
            call++;
            if (call === 1) {
              return {
                claims: [
                  {
                    tempId: "u1_c1",
                    content: "Unit 1 decision: billing uses PostgreSQL.",
                    kind: "decision",
                    confidence: 0.95,
                    categories: ["billing"],
                    occurredAt: null,
                    forgetAfter: null,
                    evidence: [
                      {
                        chunkIndex: 0,
                        excerpt: "billing uses PostgreSQL",
                      },
                    ],
                  },
                ],
                memoryRelationships: [],
                entityRelationships: [],
                mutations: [],
              };
            }
            return {
              claims: [],
              memoryRelationships: [],
              entityRelationships: [],
              mutations: [],
            };
          },
        },
      },
    );

    expect(summary.committedUnits).toBe(2);
    expect(seenCandidates[1]).toContain(
      "Unit 1 decision: billing uses PostgreSQL.",
    );
  });

  test("bm25 + hybrid retrieval via ParadeDB matches keywords and handles punctuation", async () => {
    const [bm25Match] = await db
      .insert(schema.memoryClaims)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        content: "ParadeDB BM25 indexes active memory claims cleanly.",
        kind: "fact",
        status: "active",
        embedding: Array(768).fill(-0.4),
      })
      .returning({ id: schema.memoryClaims.id });

    const candidates = await fetchCandidateClaims({
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      queryText: "ParadeDB BM25 --- !!! ???",
      queryEmbedding: Array(768).fill(0.4),
      retrieval: { strategy: "hybrid", topK: 10, recentK: 0, rrfK: 60 },
    });
    expect(candidates.map((c) => c.id)).toContain(bm25Match?.id);
  });
});

describe("bounded scheduling delay", () => {
  test("flushes immediately at threshold or maxWait and waits inactivityDelayMs otherwise", () => {
    const schedule = DEFAULT_DREAMING_CONFIG.schedule;
    const now = new Date("2026-12-11T00:15:00Z");
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 3, oldestPendingAt: now },
          now,
        },
        schedule,
      ),
    ).toBe(180_000);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 15, oldestPendingAt: now },
          now,
        },
        schedule,
      ),
    ).toBe(0);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: {
            count: 2,
            oldestPendingAt: new Date("2026-12-11T00:00:00Z"),
          },
          now,
        },
        schedule,
      ),
    ).toBe(0);
  });
});

describe("Consolidation of mixed spans in one chunk", () => {
  const EARLIER = "Priya leads the billing team.";
  const RAG_ONLY = "Reference: ledger tables are append-only.";
  const LATER = "She chose Postgres for the ledger.";
  const TEXT = [EARLIER, RAG_ONLY, LATER].join("\n");
  let mixed: WorkerTestScope;

  beforeAll(async () => {
    mixed = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([mixed]);
  });

  async function seedMixedChunk(pendingSince: Date) {
    const [chunk] = await db
      .insert(schema.chunks)
      .values({
        orgId: mixed.orgId,
        workspaceId: mixed.workspaceId,
        sourceId: mixed.sourceId,
        chunkIndex: 0,
        chunkEndOffset: TEXT.length,
        rawText: TEXT,
        status: "completed",
        createdAt: new Date(Date.now() - 16 * 60_000),
      })
      .returning({ id: schema.chunks.id });
    for (const [text, taskType, dreamStatus] of [
      [EARLIER, "memory", "consolidated"],
      [RAG_ONLY, "only_rag", "skipped"],
      [LATER, "memory", "pending"],
    ] as const) {
      const [ingestion] = await db
        .insert(schema.ingestions)
        .values({
          orgId: mixed.orgId,
          workspaceId: mixed.workspaceId,
          sourceId: mixed.sourceId,
          sourceType: "inline_text",
          rawText: text,
          status: "completed",
          taskType,
        })
        .returning({ id: schema.ingestions.id });
      await db.insert(schema.ingestionChunks).values({
        sourceId: mixed.sourceId,
        ingestionId: ingestion.id,
        chunkId: chunk.id,
        chunkStartOffset: TEXT.indexOf(text),
        chunkEndOffset: TEXT.indexOf(text) + text.length,
        taskType,
        dreamStatus,
        dreamPendingAt: dreamStatus === "pending" ? pendingSince : null,
      });
    }
    return chunk.id;
  }

  test("dreams only the pending memory slice, with earlier memory text as context", async () => {
    const pendingSince = new Date();
    const chunkId = await seedMixedChunk(pendingSince);

    // The max-wait clock runs from when the slice became pending
    const stats = await getPendingDreamStats(mixed.workspaceId, mixed.sourceId);
    expect(stats.oldestPendingAt?.getTime()).toBe(pendingSince.getTime());

    let episode = "";
    let context: string | null | undefined;
    await runConsolidation(
      { ...mixed, mode: "instant" },
      {
        finalAttempt: false,
        config: CONFIG,
        deps: {
          jev: async ({ questions }) => ({
            answers: Object.fromEntries(
              Object.keys(questions).map((key) => [key, 1]),
            ),
            model: "jev",
            inputTokens: 0,
            outputTokens: 0,
          }),
          extract: async (text, _candidates, options) => {
            episode = text;
            context = options.prevContext;
            return {
              claims: [
                {
                  tempId: "claim_1",
                  content: "Priya chose Postgres for the ledger.",
                  kind: "decision",
                  confidence: 1,
                  categories: [],
                  occurredAt: null,
                  forgetAfter: null,
                  evidence: [{ chunkIndex: 0, excerpt: "chose Postgres" }],
                },
              ],
              memoryRelationships: [],
              entityRelationships: [],
              mutations: [],
            };
          },
        },
      },
    );

    expect(episode).toBe(`[chunk 0]\n${LATER}`);
    expect(context).toBe(EARLIER);
    const [row] = await db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.chunkId, chunkId));
    expect(TEXT.slice(row.startOffset ?? 0, row.endOffset ?? 0)).toBe(
      "chose Postgres",
    );
  });
});
