import type { OrgRole, schema } from "@whimsync/db";

export type { OrgRole, WorkspaceRole } from "@whimsync/db";

export type User = typeof schema.users.$inferSelect;
export type Workspace = typeof schema.workspaces.$inferSelect;

export interface ClerkUserIdentity {
  id: string;
  email?: string;
  name?: string;
  image?: string;
}

export interface ClerkSessionClaims {
  email?: string;
  name?: string;
  image?: string;
  [key: string]: unknown;
}

export interface OrgMembershipSummary {
  orgId: string;
  userId: string;
  role: OrgRole;
  joinedAt: Date;
}

export interface OrgWithRole {
  id: string;
  name: string;
  role: OrgRole;
  createdAt: Date;
  joinedAt: Date;
}

/** The org and workspace a request was authorized for. */
export interface WorkspaceScope {
  orgId: string;
  workspaceId: string;
}

export interface AppVariables {
  user: User;
  orgId: string | null;
  orgRole: OrgRole | null;
  orgMembership: OrgMembershipSummary | null;
  workspace: Workspace | null;
  requestId?: string;
}
