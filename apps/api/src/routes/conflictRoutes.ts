import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_JSON_BODY_BYTES } from "../config/constants";
import { conflictController } from "../controllers/conflictController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { ResolveConflictSchema } from "../schemas/memory";
import { IdParamSchema, ListConflictsSchema } from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/",
  validate("query", ListConflictsSchema),
  workspaceAuthGuard("read"),
  (c) => conflictController.list(c),
);

router.post(
  "/:id/resolve",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("param", IdParamSchema),
  validate("json", ResolveConflictSchema),
  workspaceAuthGuard("write", { bodyOnly: true }),
  (c) => conflictController.resolve(c),
);

export const conflictRoutes = router;
