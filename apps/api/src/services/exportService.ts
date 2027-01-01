import { EXPORT_QUEUE, exportKey } from "@whimsync/core";
import { and, db, eq, schema, sql } from "@whimsync/db";
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
} from "../lib/errors";
import { exportQueue } from "../lib/queue";
import type { WorkspaceScope } from "../types";
import { storageService } from "./storageService";

const jobs = schema.exports;

const DOWNLOAD_SECONDS = 15 * 60;

export class ExportService {
  /** Starts an export, unless the workspace has an unfinished one. */
  async create(
    scope: WorkspaceScope & { userId: string },
    includeInactive: boolean,
  ) {
    const { orgId, workspaceId, userId } = scope;
    const [row] = await db
      .insert(jobs)
      .values({ orgId, workspaceId, createdByUserId: userId, includeInactive })
      // The unique index allows one unfinished export per workspace
      .onConflictDoNothing()
      .returning({
        id: jobs.id,
        status: jobs.status,
        createdAt: jobs.createdAt,
      });
    if (!row) {
      throw new ConflictError("An export of this workspace is still running.");
    }
    try {
      await exportQueue.add(EXPORT_QUEUE, { exportId: row.id });
    } catch (err) {
      console.error(`[Exports] Could not queue ${row.id}:`, err);
      await db
        .update(jobs)
        .set({
          status: "failed",
          errorMessage: "The export could not be started. Please try again.",
          completedAt: sql`now()`,
        })
        .where(eq(jobs.id, row.id));
      throw new ServiceUnavailableError(
        "The export could not be started. Please try again.",
      );
    }
    return row;
  }

  /** One export, with a new download URL if its file is there. */
  async getById({ workspaceId }: WorkspaceScope, id: string) {
    const [row] = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, id), eq(jobs.workspaceId, workspaceId)));
    if (!row) throw new NotFoundError("Export");
    const secondsLeft = row.expiresAt
      ? Math.floor((row.expiresAt.getTime() - Date.now()) / 1000)
      : 0;
    const ready = row.status === "completed" && secondsLeft > 0;
    return {
      id: row.id,
      status: row.status === "completed" && !ready ? "expired" : row.status,
      includeInactive: row.includeInactive,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
      expiresAt: row.expiresAt,
      sizeBytes: row.sizeBytes,
      memoryCount: row.memoryCount,
      errorMessage: row.errorMessage,
      downloadUrl: ready
        ? await storageService.signedDownloadUrl(
            exportKey(row),
            `memories-${row.id}.jsonl`,
            Math.min(DOWNLOAD_SECONDS, secondsLeft),
          )
        : null,
    };
  }
}

export const exportService = new ExportService();
