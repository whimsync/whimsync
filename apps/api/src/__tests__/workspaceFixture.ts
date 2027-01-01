import { db, schema } from "@whimsync/db";
import { app } from "../index";
import { orgService } from "../services/orgService";
import { userService } from "../services/userService";
import { cleanupStaleTestRows, cleanupUsersAndOrgs } from "./testUtils";

// biome-ignore lint/suspicious/noExplicitAny: Test JSON payload inspection
export type Json = any;

type Values<Table extends { $inferInsert: object }> = Partial<
  Table["$inferInsert"]
>;

/**
 * An org with two workspaces, for tests that insert rows directly: `scope`
 * (slug `slug`) and `otherScope` (slug `other`). `memberId` belongs to the org
 * and is a viewer of `other`. Call `cleanup` in `afterAll`.
 */
export async function createWorkspaceFixture() {
  await cleanupStaleTestRows();
  const ownerId = `memory-test-user-${crypto.randomUUID()}`;
  const memberId = `memory-member-user-${crypto.randomUUID()}`;
  for (const id of [ownerId, memberId]) {
    await userService.findOrProvisionUser({
      id,
      email: `${id}@whimsync.test`,
      name: "Test User",
    });
  }
  const orgId = (await orgService.getUserOrgs(ownerId))[0].id;
  await db
    .insert(schema.orgMemberships)
    .values({ orgId, userId: memberId, role: "member" });
  const main = await orgService.resolveWorkspace(orgId, undefined);
  if (!main) throw new Error("No default workspace");
  const [other] = await db
    .insert(schema.workspaces)
    .values({ orgId, slug: "other", name: "Other" })
    .returning();
  const scope = { orgId, workspaceId: main.id };
  const otherScope = { orgId, workspaceId: other.id };
  await db
    .insert(schema.workspacePermissions)
    .values({ ...otherScope, userId: memberId, role: "viewer" });

  const request = async (
    method: string,
    path: string,
    init: { body?: object; userId?: string } = {},
  ) => {
    const res = await app.request(`/v1${path}`, {
      method,
      headers: {
        "x-test-clerk-user-id": init.userId ?? ownerId,
        "x-org-id": orgId,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body
        ? JSON.stringify({ workspace: main.slug, ...init.body })
        : undefined,
    });
    return { status: res.status, json: (await res.json()) as Json };
  };

  return {
    ownerId,
    memberId,
    slug: main.slug,
    scope,
    otherScope,
    request,

    /** GET in the main workspace, unless `query` names another. */
    get: (path: string, query: Record<string, string> = {}, userId?: string) =>
      request(
        "GET",
        `${path}?${new URLSearchParams({ workspace: main.slug, ...query })}`,
        { userId },
      ),

    async addSource(
      values: Values<typeof schema.sources> = {},
      target = scope,
    ) {
      const [row] = await db
        .insert(schema.sources)
        .values({ ...target, title: "Notes", ...values })
        .returning();
      return row;
    },

    async addClaim(
      sourceId: string,
      values: Values<typeof schema.memoryClaims> = {},
      target = scope,
    ) {
      const [row] = await db
        .insert(schema.memoryClaims)
        .values({
          ...target,
          sourceId,
          content: "A fact",
          kind: "fact",
          status: "active",
          ...values,
        })
        .returning();
      return row;
    },

    async addChunk(
      sourceId: string,
      chunkIndex: number,
      rawText: string,
      target = scope,
    ) {
      const [row] = await db
        .insert(schema.chunks)
        .values({
          ...target,
          sourceId,
          chunkIndex,
          rawText,
          chunkEndOffset: rawText.length,
          status: "completed",
        })
        .returning();
      return row;
    },

    /** An edge between two claims of the same workspace. */
    async addEdge(
      sourceClaimId: string,
      targetClaimId: string,
      values: Values<typeof schema.memoryRelationships> = {},
    ) {
      const [row] = await db
        .insert(schema.memoryRelationships)
        .values({
          ...scope,
          sourceClaimId,
          targetClaimId,
          relation: "CONTRADICTS",
          ...values,
        })
        .returning();
      return row;
    },

    cleanup: () => cleanupUsersAndOrgs([ownerId, memberId]),
  };
}

export type WorkspaceFixture = Awaited<
  ReturnType<typeof createWorkspaceFixture>
>;
