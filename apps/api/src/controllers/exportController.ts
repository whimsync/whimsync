import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { CreateExportSchema } from "../schemas/export";
import type { IdParamSchema } from "../schemas/read";
import { exportService } from "../services/exportService";
import type { ValidatedContext } from "../types";

export class ExportController {
  /** Starts an export of the workspace's memories (`POST /v1/exports`). */
  async create(c: ValidatedContext<"json", typeof CreateExportSchema>) {
    const { includeInactive } = c.req.valid("json");
    const data = await exportService.create(requireScope(c), includeInactive);
    return successResponse(c, "Export started", data, 202);
  }

  /** One export and its download URL (`GET /v1/exports/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await exportService.getById(requireScope(c), id);
    // The URL works for whoever has it
    c.header("Cache-Control", "no-store");
    return successResponse(c, "Export retrieved", data);
  }
}

export const exportController = new ExportController();
