import { z } from "zod";
import { StorableJsonObjectSchema, storableString } from "./text";
import { WorkspaceSlugSchema } from "./workspace";

export const SearchSchema = z
  .object({
    query: storableString(2000),
    // Required, unlike for ingestion: a search never falls back to the default
    // workspace unnoticed
    workspace: WorkspaceSlugSchema,
    sourceIds: z
      .array(z.uuid())
      .min(1)
      .max(50)
      .transform((ids) => [...new Set(ids)])
      .optional(),
    limit: z.number().int().min(1).max(50).default(20),
    ranking: z.enum(["hybrid", "cosine", "rrf"]).optional(),
    allocation: z
      .strictObject({
        claims: z.number().int().min(0).max(50),
        chunks: z.number().int().min(0).max(50),
      })
      .optional(),
    relatedLimit: z.number().int().min(0).max(10).optional(),
    // Strict, so a misspelled filter is an error and not an unfiltered search
    filters: z
      .strictObject({
        includeExpired: z.boolean().optional(),
        metadata: StorableJsonObjectSchema.optional(),
      })
      .optional(),
  })
  .refine(
    (x) =>
      !x.allocation || x.allocation.claims + x.allocation.chunks === x.limit,
    { message: "Allocation must sum to limit", path: ["allocation"] },
  );
