import { and, db, eq, schema } from "@whimsync/db";
import { NotFoundError } from "../lib/errors";
import type { WorkspaceScope } from "../types";

const { ingestions } = schema;

/**
 * What went wrong, by stage. `ingestions.error_message` holds raw exception
 * text (queries, hosts, provider responses), so it is never returned.
 */
function describeFailure(row: {
  status: (typeof ingestions.$inferSelect)["status"];
  dreamingStatus: (typeof ingestions.$inferSelect)["dreamingStatus"];
}) {
  if (row.status === "failed") {
    return {
      stage: "indexing" as const,
      message: "The content could not be processed and is not searchable.",
    };
  }
  if (row.dreamingStatus === "failed") {
    return {
      stage: "dreaming" as const,
      message:
        "The content is searchable, but memories could not be extracted from all of it.",
    };
  }
  return null;
}

export class IngestionService {
  async getById(scope: WorkspaceScope, id: string) {
    const [row] = await db
      .select({
        id: ingestions.id,
        sourceId: ingestions.sourceId,
        operation: ingestions.operation,
        sourceType: ingestions.sourceType,
        fileName: ingestions.fileName,
        taskType: ingestions.taskType,
        status: ingestions.status,
        dreamingStatus: ingestions.dreamingStatus,
        totalChunks: ingestions.totalChunks,
        processedChunks: ingestions.processedChunks,
        failedChunks: ingestions.failedChunks,
        repeatedIngestionIds: ingestions.repeatedIngestionIds,
        createdAt: ingestions.createdAt,
        completedAt: ingestions.completedAt,
      })
      .from(ingestions)
      .where(
        and(
          eq(ingestions.id, id),
          eq(ingestions.workspaceId, scope.workspaceId),
        ),
      );
    if (!row) throw new NotFoundError("Ingestion");
    return { ...row, error: describeFailure(row) };
  }
}

export const ingestionService = new IngestionService();
