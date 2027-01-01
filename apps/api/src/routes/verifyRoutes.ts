import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_JSON_BODY_BYTES } from "../config/constants";
import { verifyController } from "../controllers/verifyController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { VerifySchema } from "../schemas/verify";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

router.post(
  "/",
  bodyLimit({ maxSize: MAX_JSON_BODY_BYTES }),
  // Validated first: without a `workspace` the guard would check the default one
  validate("json", VerifySchema),
  workspaceAuthGuard("read", { bodyOnly: true }),
  (c) => verifyController.verify(c),
);

export const verifyRoutes = router;
