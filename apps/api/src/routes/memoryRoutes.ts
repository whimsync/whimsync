import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  MAX_BATCH_BODY_BYTES,
  MAX_JSON_BODY_BYTES,
  MAX_UPLOAD_BODY_BYTES,
} from "../config/constants";
import { memoryController } from "../controllers/memoryController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import {
  CorrectMemorySchema,
  CreateMemoriesSchema,
  CreateMemorySchema,
  ForgetMemoriesSchema,
  ForgetMemorySchema,
  UploadMemorySchema,
} from "../schemas/memory";
import {
  IdParamSchema,
  ListChangesSchema,
  ListMemoriesSchema,
  WorkspaceQuerySchema,
} from "../schemas/read";
import { SearchSchema } from "../schemas/search";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

router.post(
  "/",
  // Size limits run before the workspace guard reads the body
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  workspaceAuthGuard("write"),
  validate("json", CreateMemorySchema),
  (c) => memoryController.ingestText(c),
);

router.post(
  "/batch",
  bodyLimit({ maxSize: MAX_BATCH_BODY_BYTES }),
  validate("json", CreateMemoriesSchema),
  workspaceAuthGuard("write", { bodyOnly: true }),
  (c) => memoryController.ingestTexts(c),
);

router.post(
  "/batch/forget",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("json", ForgetMemoriesSchema),
  workspaceAuthGuard("write", { bodyOnly: true }),
  (c) => memoryController.forgetMany(c),
);

router.post(
  "/upload",
  bodyLimit({ maxSize: MAX_UPLOAD_BODY_BYTES }),
  workspaceAuthGuard("write"),
  validate("form", UploadMemorySchema),
  (c) => memoryController.ingestFiles(c),
);

router.post(
  "/search",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  // Validated first: without a `workspace` the guard would check the default one
  validate("json", SearchSchema),
  workspaceAuthGuard("read", { bodyOnly: true }),
  (c) => memoryController.search(c),
);

router.get(
  "/",
  validate("query", ListMemoriesSchema),
  workspaceAuthGuard("read"),
  (c) => memoryController.list(c),
);

// Before `/:id`, which would match it
router.get(
  "/changes",
  validate("query", ListChangesSchema),
  workspaceAuthGuard("read"),
  (c) => memoryController.listChanges(c),
);

router.get(
  "/:id",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => memoryController.getById(c),
);

router.patch(
  "/:id",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("param", IdParamSchema),
  validate("json", CorrectMemorySchema),
  workspaceAuthGuard("write", { bodyOnly: true }),
  (c) => memoryController.correct(c),
);

router.get(
  "/:id/evidence",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => memoryController.getEvidence(c),
);

router.get(
  "/:id/history",
  validate("param", IdParamSchema),
  validate("query", WorkspaceQuerySchema),
  workspaceAuthGuard("read"),
  (c) => memoryController.getHistory(c),
);

router.post(
  "/:id/forget",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  validate("param", IdParamSchema),
  validate("json", ForgetMemorySchema),
  workspaceAuthGuard("write", { bodyOnly: true }),
  (c) => memoryController.forget(c),
);

export const memoryRoutes = router;
