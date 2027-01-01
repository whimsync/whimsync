import type { AppVariables } from "../types";
import { UnauthorizedError } from "./errors";

/** Reads the identity, org and workspace attached by the guard chain. */
export function requireScope(c: {
  get<K extends keyof AppVariables>(key: K): AppVariables[K];
}) {
  const user = c.get("user");
  const orgId = c.get("orgId");
  const workspace = c.get("workspace");

  if (!user || !orgId || !workspace) {
    throw new UnauthorizedError(
      "Unauthorized: Missing identity, org or workspace context",
    );
  }

  return { userId: user.id, orgId, workspaceId: workspace.id };
}
