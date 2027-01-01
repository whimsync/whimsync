import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { VerifySchema } from "../schemas/verify";
import { verifyService } from "../services/verifyService";
import type { ValidatedContext } from "../types";

export class VerifyController {
  /** Checks a statement against stored text (`POST /v1/verify`). */
  async verify(c: ValidatedContext<"json", typeof VerifySchema>) {
    const { statement, sourceIds } = c.req.valid("json");
    const data = await verifyService.verify(requireScope(c), {
      statement,
      sourceIds,
    });
    return successResponse(c, "Statement checked", data);
  }
}

export const verifyController = new VerifyController();
