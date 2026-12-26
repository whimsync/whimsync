import { z } from "zod";

export const ContentKind = z.enum([
  "conversation",
  "personal_professional",
  "organizational",
  "technical_documentation",
  "source_code",
  "academic_research",
  "instructional",
  "reference",
  "metadata",
  "other",
]);
export type ContentKind = z.infer<typeof ContentKind>;

export const SummaryResponse = z.object({
  summary: z.string().trim().min(1).max(4000),
  contentType: ContentKind,
});
export const SummaryJsonSchema = z.toJSONSchema(SummaryResponse);
