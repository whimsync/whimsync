import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { ExplainIngestionSchema, IdParamSchema } from "../schemas/read";
import { ingestionExplainService } from "../services/ingestionExplainService";
import { ingestionService } from "../services/ingestionService";
import type { ValidatedContext, ValidatedIdContext } from "../types";

export class IngestionController {
  /** Progress and outcome of an ingestion (`GET /v1/ingestions/:id`). */
  async getById(c: ValidatedContext<"param", typeof IdParamSchema>) {
    const { id } = c.req.valid("param");
    const data = await ingestionService.getById(requireScope(c), id);
    return successResponse(c, "Ingestion retrieved", data);
  }

  /** What became of its text (`GET /v1/ingestions/:id/explain`). */
  async explain(c: ValidatedIdContext<"query", typeof ExplainIngestionSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const { id } = c.req.valid("param");
    const data = await ingestionExplainService.explain(
      requireScope(c),
      id,
      query,
    );
    return successResponse(c, "Explanation retrieved", data);
  }
}

export const ingestionController = new IngestionController();
