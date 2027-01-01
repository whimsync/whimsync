import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { GetEntitySchema, ListEntitiesSchema } from "../schemas/read";
import { entityService } from "../services/entityService";
import type { ValidatedContext, ValidatedIdContext } from "../types";

export class EntityController {
  /** Lists people, projects, tools and so on (`GET /v1/entities`). */
  async list(c: ValidatedContext<"query", typeof ListEntitiesSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await entityService.list(requireScope(c), query);
    return successResponse(c, "Entities retrieved", data);
  }

  /** One entity with its current memories (`GET /v1/entities/:id`). */
  async getById(c: ValidatedIdContext<"query", typeof GetEntitySchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const { id } = c.req.valid("param");
    const data = await entityService.getById(requireScope(c), id, query);
    return successResponse(c, "Entity retrieved", data);
  }
}

export const entityController = new EntityController();
