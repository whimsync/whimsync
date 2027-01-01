import { type Database, db, schema } from "@whimsync/db";
import { and, eq } from "drizzle-orm";

import type {
  OrgMembershipSummary,
  OrgRole,
  OrgWithRole,
  Workspace,
  WorkspaceRole,
} from "../types";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Slug and display name of the workspace provisioned with every org. */
export const DEFAULT_WORKSPACE_SLUG = "default";
const DEFAULT_WORKSPACE_NAME = "Default";

/** Workspace roles allowed to perform each access level. */
export type WorkspacePermission = "read" | "write" | "admin";

const WORKSPACE_ROLES_FOR: Record<WorkspacePermission, WorkspaceRole[]> = {
  read: ["viewer", "editor", "admin"],
  write: ["editor", "admin"],
  admin: ["admin"],
};

export class OrgService {
  /**
   * Verifies that the user is a member of the requested organization (`orgId`),
   * querying directly at the database level using indexed columns (`userId`, `orgId`).
   */
  async verifyOrgMembership(
    userId: string,
    orgId?: string | null,
  ): Promise<OrgMembershipSummary | null> {
    if (!orgId) {
      return null;
    }

    const [membership] = await db
      .select()
      .from(schema.orgMemberships)
      .where(
        and(
          eq(schema.orgMemberships.userId, userId),
          eq(schema.orgMemberships.orgId, orgId),
        ),
      )
      .limit(1);

    if (!membership) {
      return null;
    }

    return {
      orgId: membership.orgId,
      userId: membership.userId,
      role: membership.role,
      joinedAt: membership.joinedAt,
    };
  }

  /**
   * Returns all organization memberships joined with organization metadata for a given user.
   */
  async getUserOrgs(userId: string): Promise<OrgWithRole[]> {
    const rows = await db
      .select({
        org: schema.orgs,
        membership: schema.orgMemberships,
      })
      .from(schema.orgMemberships)
      .innerJoin(schema.orgs, eq(schema.orgMemberships.orgId, schema.orgs.id))
      .where(eq(schema.orgMemberships.userId, userId));

    return rows.map(({ org, membership }) => ({
      id: org.id,
      name: org.name,
      role: membership.role,
      createdAt: org.createdAt,
      joinedAt: membership.joinedAt,
    }));
  }

  /**
   * Returns a specific organization by ID if the user is a member.
   */
  async getOrgById(userId: string, orgId: string): Promise<OrgWithRole | null> {
    const rows = await db
      .select({
        org: schema.orgs,
        membership: schema.orgMemberships,
      })
      .from(schema.orgMemberships)
      .innerJoin(schema.orgs, eq(schema.orgMemberships.orgId, schema.orgs.id))
      .where(
        and(
          eq(schema.orgMemberships.userId, userId),
          eq(schema.orgMemberships.orgId, orgId),
        ),
      )
      .limit(1);

    if (rows.length === 0) {
      return null;
    }

    const { org, membership } = rows[0];
    return {
      id: org.id,
      name: org.name,
      role: membership.role,
      createdAt: org.createdAt,
      joinedAt: membership.joinedAt,
    };
  }

  /**
   * Creates a new team organization, assigns the user as `owner`, and provisions
   * the org's default workspace.
   */
  async createOrg(userId: string, name: string): Promise<OrgWithRole> {
    return await db.transaction(async (tx) => {
      const { org, membership } = await this.provisionOrg(tx, userId, name);
      return {
        id: org.id,
        name: org.name,
        role: membership.role,
        createdAt: org.createdAt,
        joinedAt: membership.joinedAt,
      };
    });
  }

  /**
   * Inside an existing transaction: creates an org owned by `userId`, its
   * default workspace, and an `admin` grant on that workspace for the owner.
   */
  async provisionOrg(tx: Transaction, userId: string, name: string) {
    const [org] = await tx.insert(schema.orgs).values({ name }).returning();

    const [membership] = await tx
      .insert(schema.orgMemberships)
      .values({ orgId: org.id, userId, role: "owner" })
      .returning();

    const [workspace] = await tx
      .insert(schema.workspaces)
      .values({
        orgId: org.id,
        slug: DEFAULT_WORKSPACE_SLUG,
        name: DEFAULT_WORKSPACE_NAME,
        isDefault: true,
      })
      .returning();

    await tx.insert(schema.workspacePermissions).values({
      workspaceId: workspace.id,
      orgId: org.id,
      userId,
      role: "admin",
    });

    return { org, membership, workspace };
  }

  /**
   * Resolves a workspace of `orgId` by slug, or the org's default workspace
   * when no slug is given. Returns null when it does not exist.
   */
  async resolveWorkspace(
    orgId: string,
    slug?: string | null,
  ): Promise<Workspace | null> {
    const [workspace] = await db
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.orgId, orgId),
          slug
            ? eq(schema.workspaces.slug, slug)
            : eq(schema.workspaces.isDefault, true),
        ),
      )
      .limit(1);

    return workspace ?? null;
  }

  /**
   * Checks workspace access. Org owners and admins bypass explicit grants;
   * members need a `workspace_permissions` role that allows the access level
   * (`viewer` reads; `editor` and `admin` read and write).
   */
  async hasWorkspacePermission(
    workspaceId: string,
    userId: string,
    orgRole: OrgRole,
    requiredPermission: WorkspacePermission,
  ): Promise<boolean> {
    if (orgRole === "owner" || orgRole === "admin") {
      return true;
    }

    const [permission] = await db
      .select({ role: schema.workspacePermissions.role })
      .from(schema.workspacePermissions)
      .where(
        and(
          eq(schema.workspacePermissions.workspaceId, workspaceId),
          eq(schema.workspacePermissions.userId, userId),
        ),
      )
      .limit(1);

    if (!permission) {
      return false;
    }

    return WORKSPACE_ROLES_FOR[requiredPermission].includes(permission.role);
  }
}

export const orgService = new OrgService();
