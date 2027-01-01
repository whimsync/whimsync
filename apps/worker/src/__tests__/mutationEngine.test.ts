import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

mock.module("../services/embeddingService", () => ({
  generateTextEmbedding: async (): Promise<number[]> => Array(768).fill(0.3),
  generateTextEmbeddingsBatch: async (texts: string[]): Promise<number[][]> =>
    texts.map(() => Array(768).fill(0.3)),
}));

import type { ClaimKind, CognitiveExtractionPayload } from "@whimsync/core";
import { and, asc, db, eq, inArray, schema } from "@whimsync/db";
import { expireDueClaims } from "../mutations/claimLifecycle";
import { evaluateAndApplyMutations } from "../mutations/mutationEngine";
import { fetchCandidateClaims } from "../services/claimPersistence";
import {
  cleanupWorkerScopes,
  getIngestion,
  type SeededChunk,
  seedChunk,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

/** The change log entries of these memories, in order. */
async function changesOf(ids: string[]) {
  const log = schema.memoryChanges;
  return db
    .select({
      memoryId: log.memoryId,
      type: log.type,
      replacedByMemoryId: log.replacedByMemoryId,
    })
    .from(log)
    .where(inArray(log.memoryId, ids))
    .orderBy(asc(log.position));
}

let scope: WorkerTestScope;
let otherScope: WorkerTestScope;

async function insertClaim(
  target: WorkerTestScope,
  content: string,
  status: "pending_review" | "active",
  kind: ClaimKind = "fact",
): Promise<string> {
  const [row] = await db
    .insert(schema.memoryClaims)
    .values({
      orgId: target.orgId,
      workspaceId: target.workspaceId,
      sourceId: target.sourceId,
      content,
      kind,
      status,
      embedding: Array(768).fill(0.1),
    })
    .returning({ id: schema.memoryClaims.id });
  return row.id;
}

function buildPayload(
  job: SeededChunk,
  overrides: Partial<CognitiveExtractionPayload>,
): CognitiveExtractionPayload {
  return {
    spanIds: [job.spanId],
    sourceId: job.sourceId,
    orgId: job.orgId,
    workspaceId: job.workspaceId,
    sourceMetadata: {},
    candidateClaims: [],
    extractedClaims: [],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [],
    evidence: [],
    ...overrides,
  };
}

function extracted(id: string, tempId: string, content: string) {
  return {
    id,
    tempId,
    content,
    kind: "fact" as const,
    confidence: 0.9,
    categories: [],
    occurredAt: null,
    forgetAfter: null,
    embedding: Array(768).fill(0.1),
  };
}

describe("Mutation Evaluation & Atomic Status Transition (`evaluateAndApplyMutations`)", () => {
  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope();
    otherScope = await seedWorkerScope();
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope, otherScope]);
  });

  test("past-due active candidates require opt-in at selection and atomic commit", async () => {
    const job = await seedChunk(scope, "Correction to the orchid observation.");
    const target = await insertClaim(scope, "orchid observation", "active");
    const foreign = await insertClaim(
      otherScope,
      "orchid observation",
      "active",
    );
    const pending = await insertClaim(
      scope,
      "orchid observation",
      "pending_review",
    );
    await db
      .update(schema.memoryClaims)
      .set({ forgetAfter: new Date(0) })
      .where(inArray(schema.memoryClaims.id, [target, foreign]));
    const get = (
      candidatePolicy: "history" | "history_metadata" | "standard",
    ) =>
      fetchCandidateClaims({
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        queryText: "orchid observation",
        queryEmbedding: Array(768).fill(0.1),
        retrieval: {
          strategy: "hybrid_recent",
          topK: 25,
          recentK: 5,
          rrfK: 60,
          candidatePolicy,
        },
      });
    expect((await get("standard")).some((x) => x.id === target)).toBe(false);
    const candidates = await get("history_metadata");
    expect(candidates.find((x) => x.id === target)?.forgetAfter).toEqual(
      new Date(0),
    );
    expect(candidates.some((x) => x.id === foreign || x.id === pending)).toBe(
      false,
    );
    expect(
      (await get("history")).find((x) => x.id === target),
    ).not.toHaveProperty("forgetAfter");
    const payload = buildPayload(job, {
      candidateClaims: candidates,
      mutations: [
        {
          action: "retract",
          targetClaimId: target,
          replacementTempId: null,
          retainedEvidence: [],
          reason: "explicit withdrawal",
        },
      ],
    });
    await expect(evaluateAndApplyMutations(payload)).rejects.toThrow(
      "Stale mutation",
    );
    await evaluateAndApplyMutations({ ...payload, allowPastDue: true });
    const [row] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, target));
    expect(row.status).toBe("retracted");
    expect((await get("history")).some((x) => x.id === target)).toBe(false);
  });
  test("a mixed citation carries only verified surviving spans through two updates", async () => {
    const text = "🧪 Pilot uses PostgreSQL and responds in 200ms.";
    const original = await seedChunk(scope, text);
    const old = await insertClaim(scope, text, "active");
    await db.insert(schema.evidence).values({
      claimId: old,
      chunkId: original.chunkId,
      excerpt: text,
      startOffset: 0,
      endOffset: text.length,
    });
    const keep = "Pilot uses PostgreSQL";
    let target = old;
    for (const ms of [350, 410]) {
      const correction = `Latency is ${ms}ms.`;
      const job = await seedChunk(scope, correction);
      const content = `${keep} and responds in ${ms}ms.`;
      const id = await insertClaim(scope, content, "pending_review");
      const candidates = await fetchCandidateClaims({
        ...scope,
        queryText: "Pilot",
        queryEmbedding: Array(768).fill(0.1),
        retrieval: { strategy: "hybrid", topK: 25, recentK: 0, rrfK: 60 },
      });
      expect(
        candidates
          .find((c) => c.id === target)
          ?.priorEvidence?.some((e) => e.includes(keep)),
      ).toBe(true);
      const payload = buildPayload(job, {
        candidateClaims: candidates,
        extractedClaims: [extracted(id, "next", content)],
        mutations: [
          {
            action: "update",
            targetClaimId: target,
            replacementTempId: "next",
            reason: "measurement corrected",
            retainedEvidence: [keep],
          },
        ],
        evidence: [
          {
            claimTempId: "next",
            chunkId: job.chunkId,
            excerpt: correction,
            startOffset: 0,
            endOffset: correction.length,
          },
        ],
      });
      await expect(
        evaluateAndApplyMutations({
          ...payload,
          mutations: [
            { ...payload.mutations[0], retainedEvidence: ["made up"] },
          ],
        }),
      ).rejects.toThrow("Retained citation");
      await evaluateAndApplyMutations(payload);
      await expect(evaluateAndApplyMutations(payload)).rejects.toThrow(
        "Stale mutation",
      );
      const rows = await db
        .select()
        .from(schema.evidence)
        .where(eq(schema.evidence.claimId, id));
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.chunkId === original.chunkId)).toMatchObject({
        excerpt: keep,
        startOffset: text.indexOf(keep),
        endOffset: text.indexOf(keep) + keep.length,
      });
      expect(rows.some((r) => r.excerpt === correction)).toBe(true);
      target = id;
    }
  });

  test("retraction records its reason and expiration closes semantic links without erasing version history", async () => {
    const job = await seedChunk(scope, "I retract that statement.");
    const old = await insertClaim(scope, "Withdrawn", "active");
    const due = await insertClaim(scope, "Due", "active");
    const live = await insertClaim(scope, "Live", "active");
    const foreign = await insertClaim(otherScope, "Other", "active");
    await db
      .update(schema.memoryClaims)
      .set({ forgetAfter: new Date(0) })
      .where(inArray(schema.memoryClaims.id, [due, foreign]));
    await db.insert(schema.memoryRelationships).values(
      (
        [
          [live, old, "CONTRADICTS"],
          [due, live, "DERIVES"],
          [live, due, "UPDATES"],
        ] as const
      ).map(([sourceClaimId, targetClaimId, relation]) => ({
        workspaceId: scope.workspaceId,
        orgId: scope.orgId,
        sourceClaimId,
        targetClaimId,
        relation,
      })),
    );
    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          {
            id: old,
            content: "Withdrawn",
            kind: "fact",
            recordedAt: new Date(),
          },
        ],
        mutations: [
          { targetClaimId: old, action: "retract", reason: "withdrawn" },
        ],
      }),
    );
    const status = async (id: string) =>
      (
        await db
          .select()
          .from(schema.memoryClaims)
          .where(eq(schema.memoryClaims.id, id))
      )[0];
    expect(await status(old)).toMatchObject({
      status: "retracted",
      retractionReason: "withdrawn",
    });
    const before = await fetchCandidateClaims({
      ...scope,
      queryText: "Due",
      queryEmbedding: Array(768).fill(0.1),
      retrieval: { strategy: "hybrid_recent", topK: 25, recentK: 5, rrfK: 60 },
    });
    expect(before.some((c) => c.id === due)).toBe(false);
    expect(await expireDueClaims(scope.workspaceId)).toBe(1);
    expect(await expireDueClaims(scope.workspaceId)).toBe(0);
    expect((await status(due)).status).toBe("expired");
    expect(await changesOf([old, due, live, foreign])).toEqual([
      { memoryId: old, type: "retracted", replacedByMemoryId: null },
      { memoryId: due, type: "expired", replacedByMemoryId: null },
    ]);
    expect((await status(foreign)).status).toBe("active");
    expect((await status(live)).status).toBe("active");
    const links = await db
      .select()
      .from(schema.memoryRelationships)
      .where(inArray(schema.memoryRelationships.sourceClaimId, [live, due]));
    expect(links.filter((l) => !l.txExpiredAt).map((l) => l.relation)).toEqual([
      "UPDATES",
    ]);
  });

  test("flips `pending_review` to `active`, links evidence, and marks the chunk consolidated", async () => {
    const content = "User loves Postgres and pgvector.";
    const job = await seedChunk(scope, content);
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
        evidence: [
          {
            claimTempId: "claim_1",
            chunkId: job.chunkId,
            startOffset: 0,
            endOffset: content.length,
            excerpt: content,
          },
        ],
      }),
    );

    const [claim] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, pendingId));
    expect(claim.status).toBe("active");

    const evidenceRows = await db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.claimId, pendingId));
    expect(evidenceRows.length).toBe(1);
    expect(evidenceRows[0].chunkId).toBe(job.chunkId);

    const [chunk] = await db
      .select()
      .from(schema.ingestionChunks)
      .where(eq(schema.ingestionChunks.chunkId, job.chunkId));
    expect(chunk.dreamStatus).toBe("consolidated");
  });

  test("applies `update` mutations: supersedes the candidate and links replacement claim with an UPDATES edge", async () => {
    const job = await seedChunk(
      scope,
      "User no longer lives in New York, moved to Seattle.",
    );
    const oldClaimId = await insertClaim(
      scope,
      "User lives in New York.",
      "active",
    );
    const replacementId = await insertClaim(
      scope,
      "User lives in Seattle.",
      "pending_review",
    );

    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          {
            id: oldClaimId,
            content: "User lives in New York.",
            kind: "fact",
            recordedAt: new Date(),
          },
        ],
        extractedClaims: [
          extracted(replacementId, "claim_replace", "User lives in Seattle."),
        ],
        mutations: [
          {
            targetClaimId: oldClaimId,
            action: "update",
            replacementTempId: "claim_replace",
            reason: "User moved from New York to Seattle.",
          },
        ],
      }),
    );

    const [superseded] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, oldClaimId));
    expect(superseded.status).toBe("superseded");
    expect(await changesOf([oldClaimId, replacementId])).toEqual([
      { memoryId: replacementId, type: "created", replacedByMemoryId: null },
      {
        memoryId: oldClaimId,
        type: "replaced",
        replacedByMemoryId: replacementId,
      },
    ]);

    const [replacement] = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, replacementId));
    expect(replacement.status).toBe("active");

    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(
        and(
          eq(schema.memoryRelationships.sourceClaimId, replacementId),
          eq(schema.memoryRelationships.targetClaimId, oldClaimId),
          eq(schema.memoryRelationships.relation, "UPDATES"),
        ),
      );
    expect(edges.length).toBe(1);
  });

  test("activates and cites a new claim with the same text as an active claim in the source", async () => {
    const content = "User uses Bun.";
    const job = await seedChunk(scope, content);
    const existingId = await insertClaim(scope, content, "active");
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
        evidence: [
          {
            claimTempId: "claim_1",
            chunkId: job.chunkId,
            startOffset: 0,
            endOffset: content.length,
            excerpt: content,
          },
        ],
      }),
    );

    const activeClaims = await db
      .select({ id: schema.memoryClaims.id })
      .from(schema.memoryClaims)
      .where(
        and(
          eq(schema.memoryClaims.sourceId, scope.sourceId),
          eq(schema.memoryClaims.content, content),
          eq(schema.memoryClaims.status, "active"),
        ),
      );
    expect(activeClaims.map((claim) => claim.id).sort()).toEqual(
      [existingId, pendingId].sort(),
    );

    const evidenceRows = await db
      .select()
      .from(schema.evidence)
      .where(eq(schema.evidence.chunkId, job.chunkId));
    expect(evidenceRows.map((row) => row.claimId)).toEqual([pendingId]);
  });

  test("EXTENDS links a new observation only to a supplied prior", async () => {
    const job = await seedChunk(scope, "The prototype passed testing.");
    const previous = await insertClaim(
      scope,
      "A prototype was built.",
      "active",
    );
    const next = await insertClaim(
      scope,
      "The prototype passed testing.",
      "pending_review",
    );
    const other = await insertClaim(
      scope,
      "Another proposal was drafted.",
      "pending_review",
    );
    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          {
            id: previous,
            content: "A prototype was built.",
            kind: "fact",
            recordedAt: new Date(),
          },
        ],
        extractedClaims: [
          extracted(next, "next", "The prototype passed testing."),
          extracted(other, "other", "Another proposal was drafted."),
        ],
        memoryRelationships: [previous, "other"].map((targetIdOrTempId) => ({
          sourceTempId: "next",
          targetIdOrTempId,
          relation: "EXTENDS" as const,
          reason: "Testing followed construction.",
        })),
      }),
    );
    const links = await db
      .select()
      .from(schema.memoryRelationships)
      .where(eq(schema.memoryRelationships.sourceClaimId, next));
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      targetClaimId: previous,
      relation: "EXTENDS",
    });
  });
  test("skips duplicate active edges instead of aborting the transaction", async () => {
    const job = await seedChunk(scope, "Bun extends JavaScript tooling.");
    const a = await insertClaim(scope, "Bun is a runtime.", "active");
    const b = await insertClaim(scope, "Bun bundles code.", "active");
    const edge = {
      sourceTempId: a,
      targetIdOrTempId: b,
      relation: "DERIVES" as const,
      reason: "Same tool.",
    };

    await evaluateAndApplyMutations(
      buildPayload(job, {
        candidateClaims: [
          { id: a, content: "", kind: "fact", recordedAt: new Date() },
          { id: b, content: "", kind: "fact", recordedAt: new Date() },
        ],
        memoryRelationships: [edge, edge],
      }),
    );

    const edges = await db
      .select()
      .from(schema.memoryRelationships)
      .where(eq(schema.memoryRelationships.sourceClaimId, a));
    expect(edges.length).toBe(1);

    const [chunk] = await db
      .select()
      .from(schema.ingestionChunks)
      .where(eq(schema.ingestionChunks.chunkId, job.chunkId));
    expect(chunk.dreamStatus).toBe("consolidated");
  });

  test("upserts entities case-insensitively and stores quintuplet context and reason", async () => {
    const content = "PostgreSQL powers the memory store.";
    const job = await seedChunk(scope, content);
    const pendingId = await insertClaim(scope, content, "pending_review");

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [extracted(pendingId, "claim_1", content)],
        entityRelationships: [
          {
            subject: "PostgreSQL",
            predicate: "powers",
            object: "memory store",
            context: "engineering",
            reason: "Stated directly.",
            sourceTempId: "claim_1",
          },
          {
            subject: "postgresql ",
            predicate: "uses",
            object: "pgvector",
            context: "engineering",
            reason: "Implied.",
            sourceTempId: "claim_1",
          },
        ],
      }),
    );

    const entities = await db
      .select()
      .from(schema.entities)
      .where(
        and(
          eq(schema.entities.workspaceId, scope.workspaceId),
          eq(schema.entities.normalizedName, "postgresql"),
        ),
      );
    expect(entities.length).toBe(1);
    expect(entities[0].canonicalName).toBe("PostgreSQL");

    const quintuplets = await db
      .select()
      .from(schema.entityRelationships)
      .where(eq(schema.entityRelationships.subjectEntityId, entities[0].id));
    expect(quintuplets.length).toBe(2);
    expect(quintuplets[0].context).toBe("engineering");
    expect(quintuplets.every((q) => q.reason)).toBe(true);
  });

  test("retains separately dated events and independent claim support on entity_relationships", async () => {
    const job = await seedChunk(
      scope,
      "Alice visited Paris in 2024 and again in 2025. Team uses Redis.",
    );
    const v2024Id = await insertClaim(
      scope,
      "Alice visited Paris in 2024.",
      "pending_review",
    );
    const v2025Id = await insertClaim(
      scope,
      "Alice visited Paris in 2025.",
      "pending_review",
    );
    const s1Id = await insertClaim(
      scope,
      "Team uses Redis for caching.",
      "pending_review",
    );

    await evaluateAndApplyMutations(
      buildPayload(job, {
        extractedClaims: [
          {
            ...extracted(v2024Id, "v2024", "Alice visited Paris in 2024."),
            occurredAt: new Date("2024-05-01T00:00:00Z"),
          },
          {
            ...extracted(v2025Id, "v2025", "Alice visited Paris in 2025."),
            occurredAt: new Date("2025-05-01T00:00:00Z"),
          },
          extracted(s1Id, "s1", "Team uses Redis for caching."),
        ],
        entityRelationships: [
          {
            subject: "Alice",
            predicate: "visited",
            object: "Paris",
            context: "travel",
            reason: "2024 visit",
            sourceTempId: "v2024",
          },
          {
            subject: "Alice",
            predicate: "visited",
            object: "Paris",
            context: "travel",
            reason: "2025 visit",
            sourceTempId: "v2025",
          },
          {
            subject: "Team",
            predicate: "uses",
            object: "Redis",
            context: "infra",
            reason: "Claim 1 support",
            sourceTempId: "s1",
          },
        ],
      }),
    );

    const visitRows = await db
      .select({ validAt: schema.entityRelationships.validAt })
      .from(schema.entityRelationships)
      .where(
        inArray(schema.entityRelationships.sourceClaimId, [v2024Id, v2025Id]),
      );
    expect(visitRows).toHaveLength(2);

    // Second independent claim adds its own active edge; superseding s1 keeps s2 alive.
    const job2 = await seedChunk(scope, "Team uses Redis for queues.");
    const s2Id = await insertClaim(
      scope,
      "Team uses Redis for queues.",
      "pending_review",
    );
    await evaluateAndApplyMutations(
      buildPayload(job2, {
        extractedClaims: [extracted(s2Id, "s2", "Team uses Redis for queues.")],
        entityRelationships: [
          {
            subject: "Team",
            predicate: "uses",
            object: "Redis",
            context: "infra",
            reason: "Claim 2 support",
            sourceTempId: "s2",
          },
        ],
      }),
    );

    const job3 = await seedChunk(scope, "Team stopped caching in Redis.");
    await evaluateAndApplyMutations(
      buildPayload(job3, {
        candidateClaims: [
          { id: s1Id, content: "", kind: "fact", recordedAt: new Date() },
        ],
        mutations: [
          {
            targetClaimId: s1Id,
            action: "retract",
            replacementTempId: null,
            reason: "Caching retired",
          },
        ],
      }),
    );

    const redisRows = await db
      .select({
        sourceClaimId: schema.entityRelationships.sourceClaimId,
        txExpiredAt: schema.entityRelationships.txExpiredAt,
      })
      .from(schema.entityRelationships)
      .where(inArray(schema.entityRelationships.sourceClaimId, [s1Id, s2Id]));
    expect(redisRows).toHaveLength(2);
    expect(
      redisRows.find((r) => r.sourceClaimId === s1Id)?.txExpiredAt,
    ).toBeTruthy();
    expect(
      redisRows.find((r) => r.sourceClaimId === s2Id)?.txExpiredAt,
    ).toBeNull();
  });

  test("superseding a claim with a future occurredAt expires txExpiredAt without violating valid interval check", async () => {
    const job1 = await seedChunk(scope, "User starts at Acme in 2030.");
    const futureId = await insertClaim(
      scope,
      "User starts at Acme on 2030-02-01.",
      "pending_review",
    );
    const futureDate = new Date("2030-02-01T00:00:00Z");

    await evaluateAndApplyMutations(
      buildPayload(job1, {
        extractedClaims: [
          {
            ...extracted(
              futureId,
              "future_1",
              "User starts at Acme on 2030-02-01.",
            ),
            occurredAt: futureDate,
          },
        ],
        entityRelationships: [
          {
            subject: "User",
            predicate: "starts_at",
            object: "Acme",
            context: "work",
            reason: "Future start date",
            sourceTempId: "future_1",
          },
        ],
      }),
    );

    const job2 = await seedChunk(scope, "User declined the Acme offer.");
    await evaluateAndApplyMutations(
      buildPayload(job2, {
        candidateClaims: [
          { id: futureId, content: "", kind: "fact", recordedAt: new Date() },
        ],
        mutations: [
          {
            targetClaimId: futureId,
            action: "retract",
            replacementTempId: null,
            reason: "Offer declined before start date",
          },
        ],
      }),
    );

    const [row] = await db
      .select({
        validAt: schema.entityRelationships.validAt,
        invalidAt: schema.entityRelationships.invalidAt,
        txExpiredAt: schema.entityRelationships.txExpiredAt,
      })
      .from(schema.entityRelationships)
      .where(eq(schema.entityRelationships.sourceClaimId, futureId));
    expect(row?.validAt?.toISOString()).toBe(futureDate.toISOString());
    expect(row?.invalidAt).toBeNull();
    expect(row?.txExpiredAt).toBeTruthy();
  });

  test("rejects claim edges that span workspaces at the database level", async () => {
    const mine = await insertClaim(scope, "Workspace A fact.", "active");
    const theirs = await insertClaim(otherScope, "Workspace B fact.", "active");

    let rejection: unknown;
    try {
      await db.insert(schema.memoryRelationships).values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceClaimId: mine,
        targetClaimId: theirs,
        relation: "CONTRADICTS",
      });
    } catch (err) {
      rejection = err;
    }
    expect(rejection).toBeInstanceOf(Error);
  });

  test("does not deadlock with a deletion of the source when claims were dropped", async () => {
    const job = await seedChunk(scope, "Ada lives in Rome.");
    const claimId = await insertClaim(scope, "Ada in Rome", "pending_review");
    const payload = buildPayload(job, {
      extractedClaims: [extracted(claimId, "c1", "Ada in Rome")],
      droppedClaims: [
        {
          content: "Ada is in Rome",
          kind: "fact",
          reason: "duplicate",
          ingestionId: job.ingestionId,
          spanId: job.spanId,
        },
      ],
    });
    let commit: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      // The locks of `SourceService.delete`, with the engine starting between
      await tx
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(eq(schema.sources.id, job.sourceId))
        .for("update");
      commit = evaluateAndApplyMutations(payload);
      commit.catch(() => {}); // Awaited below
      await Bun.sleep(300);
      await tx
        .select({ id: schema.memoryClaims.id })
        .from(schema.memoryClaims)
        .where(eq(schema.memoryClaims.id, claimId))
        .for("update");
    });
    await commit;
    const dropped = await db
      .select({ slice: schema.droppedClaims.ingestionChunkId })
      .from(schema.droppedClaims)
      .where(eq(schema.droppedClaims.ingestionId, job.ingestionId));
    expect(dropped).toEqual([{ slice: job.spanId }]);
  });

  test("deleting a source cascades to its ingestions, chunks and claims", async () => {
    const [source] = await db
      .insert(schema.sources)
      .values({ orgId: scope.orgId, workspaceId: scope.workspaceId })
      .returning();
    const sourceScope = { ...scope, sourceId: source.id };
    const job = await seedChunk(sourceScope, "Ephemeral note.");
    const claimId = await insertClaim(sourceScope, "Ephemeral note.", "active");

    await db.delete(schema.sources).where(eq(schema.sources.id, source.id));

    expect(await getIngestion(job.ingestionId)).toBeUndefined();
    const chunks = await db
      .select()
      .from(schema.chunks)
      .where(eq(schema.chunks.id, job.chunkId));
    expect(chunks.length).toBe(0);
    const claims = await db
      .select()
      .from(schema.memoryClaims)
      .where(eq(schema.memoryClaims.id, claimId));
    expect(claims.length).toBe(0);
  });
});
