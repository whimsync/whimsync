import { Hono } from "hono";
import { entityController } from "../controllers/entityController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import {
  GetEntitySchema,
  IdParamSchema,
  ListEntitiesSchema,
} from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/",
  validate("query", ListEntitiesSchema),
  workspaceAuthGuard("read"),
  (c) => entityController.list(c),
);

router.get(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", GetEntitySchema),
  workspaceAuthGuard("read"),
  (c) => entityController.getById(c),
);

export const entityRoutes = router;
