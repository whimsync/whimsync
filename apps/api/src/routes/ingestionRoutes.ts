import { Hono } from "hono";
import { ingestionController } from "../controllers/ingestionController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import {
  ExplainIngestionSchema,
  IdParamSchema,
  WorkspaceQuerySchema,
} from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => ingestionController.getById(c),
);

router.get(
  "/:id/explain",
  validate("param", IdParamSchema),
  validate("query", ExplainIngestionSchema),
  workspaceAuthGuard("read"),
  (c) => ingestionController.explain(c),
);

export const ingestionRoutes = router;
