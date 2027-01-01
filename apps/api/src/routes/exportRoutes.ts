import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_JSON_BODY_BYTES } from "../config/constants";
import { exportController } from "../controllers/exportController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { CreateExportSchema } from "../schemas/export";
import { IdParamSchema, WorkspaceQuerySchema } from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.post(
  "/",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("json", CreateExportSchema),
  workspaceAuthGuard("admin", { bodyOnly: true }),
  (c) => exportController.create(c),
);

router.get(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("admin"),
  (c) => exportController.getById(c),
);

export const exportRoutes = router;
