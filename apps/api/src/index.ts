import { Hono } from "hono";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import "./config/embedding";
import { MAX_UPLOAD_BODY_BYTES } from "./config/constants";
import { allowedOrigins } from "./config/cors";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { conflictRoutes } from "./routes/conflictRoutes";
import { entityRoutes } from "./routes/entityRoutes";
import { exportRoutes } from "./routes/exportRoutes";
import { ingestionRoutes } from "./routes/ingestionRoutes";
import { memoryRoutes } from "./routes/memoryRoutes";
import { orgRoutes } from "./routes/orgRoutes";
import { profileRoutes } from "./routes/profileRoutes";
import { sourceRoutes } from "./routes/sourceRoutes";
import { userRoutes } from "./routes/userRoutes";
import { verifyRoutes } from "./routes/verifyRoutes";
import { webhookRoutes } from "./routes/webhookRoutes";
import type { AppVariables } from "./types";

const app = new Hono<{ Variables: AppVariables }>();

// Attach unique request correlation ID
app.use("*", requestId());

// Global CORS configuration for Next.js dashboard / local development
app.use(
  "*",
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
);

app.route("/v1/users", userRoutes);
app.route("/v1/orgs", orgRoutes);
app.route("/v1/memories", memoryRoutes);
app.route("/v1/sources", sourceRoutes);
app.route("/v1/ingestions", ingestionRoutes);
app.route("/v1/conflicts", conflictRoutes);
app.route("/v1/profile", profileRoutes);
app.route("/v1/entities", entityRoutes);
app.route("/v1/webhooks", webhookRoutes);
app.route("/v1/verify", verifyRoutes);
app.route("/v1/exports", exportRoutes);

// Global Error Handler
app.onError(errorHandler);
app.notFound(notFoundHandler);

export { app };

export default {
  port: Number(process.env.PORT) || 3001,
  // Bun rejects bodies over 128 MB by default, below the upload limit. The small
  // margin leaves the 413 to `bodyLimit`, which answers in the error envelope.
  maxRequestBodySize: MAX_UPLOAD_BODY_BYTES + 1024 * 1024,
  fetch: app.fetch,
};
