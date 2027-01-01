import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type {
  IdParamSchema,
  ListChunksSchema,
  ListSourcesSchema,
} from "../schemas/read";
import { sourceImpactService } from "../services/sourceImpactService";
import { sourceService } from "../services/sourceService";
import type { ValidatedContext, ValidatedIdContext } from "../types";

export class SourceController {
  /** Lists sources, last updated first (`GET /v1/sources`). */
  async list(c: ValidatedContext<"query", typeof ListSourcesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await sourceService.list(requireScope(c), query);
    return successResponse(c, "Sources retrieved", data);
  }

  /** Returns one source with its summary (`GET /v1/sources/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await sourceService.getById(requireScope(c), id);
    return successResponse(c, "Source retrieved", data);
  }

  /** Deletes a source and all it holds (`DELETE /v1/sources/:id`). */
  async delete(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    await sourceService.delete(requireScope(c), id);
    return successResponse(c, "Source deleted", { id });
  }

  /** What deleting the source would remove (`GET /v1/sources/:id/impact`). */
  async getImpact(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await sourceImpactService.get(requireScope(c), id);
    return successResponse(c, "Impact retrieved", data);
  }

  /** Reads the source's text (`GET /v1/sources/:id/chunks`). */
  async listChunks(c: ValidatedIdContext<"query", typeof ListChunksSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const { id } = c.req.valid("param");
    const data = await sourceService.listChunks(requireScope(c), id, query);
    return successResponse(c, "Chunks retrieved", data);
  }
}

export const sourceController = new SourceController();
