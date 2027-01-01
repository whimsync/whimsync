import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { ResolveConflictSchema } from "../schemas/memory";
import type { ListConflictsSchema } from "../schemas/read";
import { conflictService } from "../services/conflictService";
import type { ValidatedContext, ValidatedIdContext } from "../types";

export class ConflictController {
  /** Lists memories that disagree, newest first (`GET /v1/conflicts`). */
  async list(c: ValidatedContext<"query", typeof ListConflictsSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await conflictService.list(requireScope(c), query);
    return successResponse(c, "Conflicts retrieved", data);
  }

  /** Keeps one of the two memories (`POST /v1/conflicts/:id/resolve`). */
  async resolve(c: ValidatedIdContext<"json", typeof ResolveConflictSchema>) {
    const { keepMemoryId, reason } = c.req.valid("json");
    const data = await conflictService.resolve(
      requireScope(c),
      c.req.valid("param").id,
      keepMemoryId,
      reason,
    );
    return successResponse(c, "Conflict resolved", data);
  }
}

export const conflictController = new ConflictController();
