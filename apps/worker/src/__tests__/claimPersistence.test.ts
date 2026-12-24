import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

mock.module("../services/embeddingService", () => ({
  generateTextEmbedding: async (): Promise<number[]> => Array(768).fill(0.3),
  generateTextEmbeddingsBatch: async (texts: string[]): Promise<number[][]> =>
    texts.map(() => Array(768).fill(0.3)),
}));

import type { ProposedClaim } from "@whimsync/core";
import { db, eq, inArray, schema } from "@whimsync/db";
import {
  discardPendingClaims,
  persistPendingClaims,
} from "../services/claimPersistence";
import {
  cleanupWorkerScopes,
  seedWorkerScope,
  type WorkerTestScope,
} from "./testUtils";

function proposedClaim(tempId: string, content: string): ProposedClaim {
  return {
    tempId,
    content,
    kind: "fact",
    confidence: 0.9,
    categories: [],
    occurredAt: null,
    forgetAfter: null,
    evidence: [],
  };
}

describe("Claim persistence (`persistPendingClaims` / `discardPendingClaims`)", () => {
  let scope: WorkerTestScope;

  beforeAll(async () => {
    await cleanupWorkerScopes();
    scope = await seedWorkerScope({ flavor: "integration" });
  });

  afterAll(async () => {
    await cleanupWorkerScopes([scope]);
  });

  test("writes pending rows with the source's metadata and discards only those still pending", async () => {
    const claims = [
      proposedClaim("claim_1", "User prefers Ascending ID locks."),
      proposedClaim("claim_2", "User dislikes unordered deletes."),
    ];
    const extracted = await persistPendingClaims({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      claims,
    });
    expect(extracted.length).toBe(2);

    const pendingRows = await db
      .select()
      .from(schema.memoryClaims)
      .where(
        inArray(
          schema.memoryClaims.id,
          extracted.map((c) => c.id),
        ),
      );
    expect(pendingRows.length).toBe(2);
    expect(pendingRows.every((row) => row.status === "pending_review")).toBe(
      true,
    );
    expect(
      pendingRows.every(
        (row) =>
          (row.metadata as Record<string, unknown>)?.flavor === "integration",
      ),
    ).toBe(true);

    // Simulate one claim already activated by a later successful commit:
    // cleanup must keep it and drop only the still-pending row.
    await db
      .update(schema.memoryClaims)
      .set({ status: "active" })
      .where(eq(schema.memoryClaims.id, extracted[0].id));

    await discardPendingClaims({
      sourceId: scope.sourceId,
      claimIds: extracted.map((c) => c.id),
    });

    const remaining = await db
      .select({
        id: schema.memoryClaims.id,
        status: schema.memoryClaims.status,
      })
      .from(schema.memoryClaims)
      .where(
        inArray(
          schema.memoryClaims.id,
          extracted.map((c) => c.id),
        ),
      );
    expect(remaining.length).toBe(1);
    expect(remaining[0].id).toBe(extracted[0].id);
    expect(remaining[0].status).toBe("active");
  });

  test("leaves claims of other sources untouched and tolerates empty input", async () => {
    const extracted = await persistPendingClaims({
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      claims: [proposedClaim("claim_3", "User keeps unrelated rows.")],
    });
    const [row] = await db
      .insert(schema.memoryClaims)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        content: "Pending claim another run owns.",
        kind: "fact",
        status: "pending_review",
        embedding: Array(768).fill(0.1),
      })
      .returning({ id: schema.memoryClaims.id });

    await discardPendingClaims({
      sourceId: scope.sourceId,
      claimIds: extracted.map((c) => c.id),
    });

    const survivors = await db
      .select({ id: schema.memoryClaims.id })
      .from(schema.memoryClaims)
      .where(
        inArray(schema.memoryClaims.id, [
          row.id,
          ...extracted.map((c) => c.id),
        ]),
      );
    expect(survivors.length).toBe(1);
    expect(survivors[0].id).toBe(row.id);

    await discardPendingClaims({ sourceId: scope.sourceId, claimIds: [] });
  });
});
