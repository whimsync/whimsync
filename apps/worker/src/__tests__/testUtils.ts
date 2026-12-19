import crypto from "node:crypto";
import {
  db,
  eq,
  inArray,
  like,
  lockNextChunkIndex,
  schema,
} from "@whimsync/db";

/** IDs of a seeded user, org, default workspace and source. */
export interface WorkerTestScope {
  userId: string;
  orgId: string;
  workspaceId: string;
  sourceId: string;
}

const TEST_USER_PREFIX = "worker-test-";

/**
 * Seeds the rows every pipeline table hangs off: a user, their org and owner
 * membership, a default workspace, and one source with `metadata`.
 */
export async function seedWorkerScope(
  metadata: Record<string, unknown> = {},
): Promise<WorkerTestScope> {
  const userId = `${TEST_USER_PREFIX}${crypto.randomUUID()}`;

  return db.transaction(async (tx) => {
    await tx
      .insert(schema.users)
      .values({ id: userId, email: `${userId}@whimsync.test` });
    const [org] = await tx
      .insert(schema.orgs)
      .values({ name: "Worker Test Org" })
      .returning();
    await tx
      .insert(schema.orgMemberships)
      .values({ orgId: org.id, userId, role: "owner" });
    const [workspace] = await tx
      .insert(schema.workspaces)
      .values({
        orgId: org.id,
        slug: "default",
        name: "Default",
        isDefault: true,
      })
      .returning();
    const [source] = await tx
      .insert(schema.sources)
      .values({
        orgId: org.id,
        workspaceId: workspace.id,
        createdByUserId: userId,
        metadata,
      })
      .returning();

    return {
      userId,
      orgId: org.id,
      workspaceId: workspace.id,
      sourceId: source.id,
    };
  });
}

/** One seeded chunk with its scope. */
export interface SeededChunk {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  ingestionId: string;
  chunkId: string;
  spanId: string;
  rawText: string;
}

/**
 * Creates an indexed inline-text ingestion of `text` in the scope's source
 * with one chunk covering it. `dreamStatus` defaults to `queued` (claimed by
 * a consolidation run).
 */
export async function seedChunk(
  scope: WorkerTestScope,
  text: string,
  dreamStatus: "pending" | "queued" = "queued",
): Promise<SeededChunk> {
  return db.transaction(async (tx) => {
    const [ingestion] = await tx
      .insert(schema.ingestions)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        sourceType: "inline_text",
        rawText: text,
        status: "completed",
        totalChunks: 1,
        processedChunks: 1,
        dreamingStatus: dreamStatus === "queued" ? "dreaming" : "pending",
      })
      .returning({ id: schema.ingestions.id });
    const [chunk] = await tx
      .insert(schema.chunks)
      .values({
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        sourceId: scope.sourceId,
        chunkIndex: await lockNextChunkIndex(tx, scope.sourceId),
        chunkStartOffset: 0,
        chunkEndOffset: text.length,
        rawText: text,
        status: "completed",
      })
      .returning({ id: schema.chunks.id });
    const [span] = await tx
      .insert(schema.ingestionChunks)
      .values({
        sourceId: scope.sourceId,
        ingestionId: ingestion.id,
        chunkId: chunk.id,
        chunkStartOffset: 0,
        chunkEndOffset: text.length,
        taskType: "memory",
        dreamStatus,
      })
      .returning({ id: schema.ingestionChunks.id });

    return {
      orgId: scope.orgId,
      workspaceId: scope.workspaceId,
      sourceId: scope.sourceId,
      ingestionId: ingestion.id,
      chunkId: chunk.id,
      spanId: span.id,
      rawText: text,
    };
  });
}

/** Reads one ingestion row (status and counters). */
export async function getIngestion(ingestionId: string) {
  const [row] = await db
    .select()
    .from(schema.ingestions)
    .where(eq(schema.ingestions.id, ingestionId));
  return row;
}

/**
 * Deletes the orgs of the given scopes (cascading to every pipeline row)
 * and their users. With no scopes, removes leftovers of earlier runs.
 */
export async function cleanupWorkerScopes(
  scopes: WorkerTestScope[] = [],
): Promise<void> {
  const userIds =
    scopes.length > 0
      ? scopes.map((s) => s.userId)
      : (
          await db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(like(schema.users.id, `${TEST_USER_PREFIX}%`))
        ).map((u) => u.id);
  if (userIds.length === 0) return;

  const memberships = await db
    .select({ orgId: schema.orgMemberships.orgId })
    .from(schema.orgMemberships)
    .where(inArray(schema.orgMemberships.userId, userIds));
  const orgIds = Array.from(new Set(memberships.map((m) => m.orgId)));

  if (orgIds.length > 0) {
    await db.delete(schema.orgs).where(inArray(schema.orgs.id, orgIds));
  }
  await db.delete(schema.users).where(inArray(schema.users.id, userIds));
}
