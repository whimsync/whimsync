import { successResponse } from "../lib/apiResponse";
import { requireScope } from "../lib/requestScope";
import type { ProfileSchema } from "../schemas/read";
import { profileService } from "../services/profileService";
import type { ValidatedContext } from "../types";

export class ProfileController {
  /** What a workspace knows, as text for a prompt (`GET /v1/profile`). */
  async get(c: ValidatedContext<"query", typeof ProfileSchema>) {
    const { workspace: _, ...query } = c.req.valid("query");
    const data = await profileService.get(requireScope(c), query);
    return successResponse(c, "Profile generated", data);
  }
}

export const profileController = new ProfileController();
