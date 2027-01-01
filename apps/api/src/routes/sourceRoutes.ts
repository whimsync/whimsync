import { Hono } from "hono";
import { sourceController } from "../controllers/sourceController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import {
  IdParamSchema,
  ListChunksSchema,
  ListSourcesSchema,
  WorkspaceQuerySchema,
} from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/",
  validate("query", ListSourcesSchema),
  workspaceAuthGuard("read"),
  (c) => sourceController.list(c),
);

router.get(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => sourceController.getById(c),
);

router.get(
  "/:id/chunks",
  validate("param", IdParamSchema),
  validate("query", ListChunksSchema),
  workspaceAuthGuard("read"),
  (c) => sourceController.listChunks(c),
);

router.get(
  "/:id/impact",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => sourceController.getImpact(c),
);

router.delete(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("write"),
  (c) => sourceController.delete(c),
);

export const sourceRoutes = router;
