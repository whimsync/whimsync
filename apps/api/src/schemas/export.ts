import { z } from "zod";
import { WorkspaceSlugSchema } from "./workspace";

export const CreateExportSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  includeInactive: z.boolean().default(false),
});
