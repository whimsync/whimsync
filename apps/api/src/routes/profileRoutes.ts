import { Hono } from "hono";
import { profileController } from "../controllers/profileController";
import { validate } from "../lib/validate";
import {
  authGuard,
  orgGuard,
  workspaceAuthGuard,
} from "../middleware/authMiddleware";
import { clerkAuth } from "../middleware/clerkAuth";
import { ProfileSchema } from "../schemas/read";
import type { AppVariables } from "../types";

const router = new Hono<{ Variables: AppVariables }>();

router.use("*", clerkAuth, authGuard(), orgGuard());

// Validated first: without a `workspace` the guard would check the default one
router.get(
  "/",
  validate("query", ProfileSchema),
  workspaceAuthGuard("read"),
  (c) => profileController.get(c),
);

export const profileRoutes = router;
