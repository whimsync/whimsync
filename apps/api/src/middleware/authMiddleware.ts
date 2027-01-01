import { getAuth } from "@clerk/hono";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../lib/errors";
import { WorkspaceSelectorSchema } from "../schemas/workspace";
import { orgService, type WorkspacePermission } from "../services/orgService";
import { userService } from "../services/userService";

import type { AppVariables, ClerkSessionClaims } from "../types";

/**
 * Identity Guard (`authGuard`):
 * 1. Checks `getAuth(c)` from Clerk middleware.
 * 2. Runs `findOrProvisionUser()` to ensure user and personal org exist in Postgres.
 * 3. Attaches `c.set("user", user)`.
 */
export const authGuard = () =>
  createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
    const auth = getAuth(c);

    if (!auth?.userId) {
      throw new UnauthorizedError("Unauthorized: Missing authentication token");
    }

    const claims = auth.sessionClaims as ClerkSessionClaims | undefined;
    const email = claims?.email;
    const name = claims?.name;
    const image = claims?.image;

    const user = await userService.findOrProvisionUser({
      id: auth.userId,
      email,
      name,
      image,
    });

    c.set("user", user);
    await next();
  });

/**
 * Organization Scope Guard (`orgGuard`):
 * 1. Strictly requires `x-org-id` header on all org-scoped endpoints.
 * 2. Verifies the user is actually a member of the requested organization.
 * 3. Attaches `c.set("orgId")`, `c.set("orgRole")`, and `c.set("orgMembership")`.
 */
export const orgGuard = () =>
  createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
    const user = c.get("user");
    if (!user) {
      throw new UnauthorizedError(
        "Unauthorized: Identity context required before org resolution",
      );
    }

    const requestedOrgId = c.req.header("x-org-id");
    if (!requestedOrgId) {
      throw new ValidationError(
        "x-org-id header is required for org-scoped endpoints.",
      );
    }
    if (!z.uuid().safeParse(requestedOrgId).success) {
      throw new ValidationError("x-org-id header must be an org UUID.");
    }

    const membership = await orgService.verifyOrgMembership(
      user.id,
      requestedOrgId,
    );

    if (!membership) {
      throw new ForbiddenError(
        "Forbidden: User is not a member of the requested organization",
      );
    }

    c.set("orgId", membership.orgId);
    c.set("orgRole", membership.role);
    c.set("orgMembership", membership);

    await next();
  });

/**
 * Reads the raw `workspace` value from the query/path parameter or the
 * `workspace` field of a JSON or multipart body (undefined when absent). Hono
 * caches parsed bodies, so the validator downstream reads the same body
 * without re-consuming it. With `bodyOnly` the URL is ignored.
 */
async function readWorkspaceField(
  c: Context<{ Variables: AppVariables }>,
  bodyOnly: boolean,
): Promise<unknown> {
  if (!bodyOnly) {
    const fromUrl = c.req.query("workspace") ?? c.req.param("workspace");
    if (fromUrl !== undefined) {
      return fromUrl;
    }
  }

  if (!["POST", "PUT", "PATCH"].includes(c.req.method)) {
    return undefined;
  }

  const contentType = c.req.header("content-type") ?? "";
  try {
    if (contentType.includes("application/json")) {
      const body = await c.req.json();
      return body?.workspace ?? undefined;
    }
    if (contentType.includes("multipart/form-data")) {
      return (await c.req.formData()).get("workspace") ?? undefined;
    }
  } catch {
    // Malformed bodies are rejected by the route validator
  }
  return undefined;
}

/**
 * Workspace Scope Guard (`workspaceAuthGuard`):
 * 1. Resolves the target workspace by slug within the active org, or the org's
 *    default workspace when no slug is given (404 if it does not exist).
 * 2. Checks the caller's access level. Org owners and admins bypass explicit
 *    grants; members need a workspace role (`viewer` reads, `editor`/`admin` write).
 * 3. Attaches `c.set("workspace")`.
 *
 * `bodyOnly` is for routes whose schema requires `workspace` in the body: a
 * `?workspace=` cannot then select another workspace than the validated one.
 */
export const workspaceAuthGuard = (
  requiredPermission: WorkspacePermission,
  { bodyOnly = false }: { bodyOnly?: boolean } = {},
) =>
  createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
    const orgId = c.get("orgId");
    const user = c.get("user");
    const orgRole = c.get("orgRole");

    if (!orgId || !user || !orgRole) {
      throw new UnauthorizedError("Unauthorized or missing org context");
    }

    // Validated here, before any lookup, so a malformed slug is a 400 rather
    // than a 404 and an empty one never falls back to the default workspace
    const { workspace: slug } = WorkspaceSelectorSchema.parse({
      workspace: await readWorkspaceField(c, bodyOnly),
    });
    const workspace = await orgService.resolveWorkspace(orgId, slug);
    if (!workspace) {
      throw new NotFoundError(
        slug ? `Workspace '${slug}'` : "Default workspace",
      );
    }

    const hasAccess = await orgService.hasWorkspacePermission(
      workspace.id,
      user.id,
      orgRole,
      requiredPermission,
    );

    if (!hasAccess) {
      throw new ForbiddenError(
        `Forbidden: Missing '${requiredPermission}' permission on workspace '${workspace.slug}'`,
      );
    }

    c.set("workspace", workspace);
    await next();
  });
