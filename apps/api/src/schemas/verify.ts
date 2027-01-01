import { z } from "zod";
import { SearchSchema } from "./search";
import { storableString } from "./text";

export const VerifySchema = z.strictObject({
  statement: storableString(2000),
  workspace: SearchSchema.shape.workspace,
  sourceIds: SearchSchema.shape.sourceIds,
});
