import { WEBHOOK_EVENTS, webhookUrlProblem } from "@whimsync/core";
import { z } from "zod";
import { hasNoNul, NUL_MESSAGE } from "./text";
import { WorkspaceSlugSchema } from "./workspace";

export const CreateWebhookSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  url: z
    .string()
    .max(2048)
    .refine(hasNoNul, NUL_MESSAGE)
    .superRefine((url, ctx) => {
      const problem = webhookUrlProblem(url);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1)
    .transform((events) => [...new Set(events)]),
});
