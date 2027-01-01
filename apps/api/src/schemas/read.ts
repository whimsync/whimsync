import { schema } from "@whimsync/db";
import { z } from "zod";
import { ChangesSinceSchema } from "../lib/changeCursor";
import { CursorParamSchema } from "../lib/cursor";
import { hasNoNul, StorableJsonObjectSchema, storableString } from "./text";
import { WorkspaceSlugSchema } from "./workspace";

export const IdParamSchema = z.object({ id: z.uuid() });

/**
 * Reads require `workspace`, as search does, so they never fall back to the
 * default workspace unnoticed. Validate it before `workspaceAuthGuard`.
 */
export const WorkspaceQuerySchema = z.object({
  workspace: WorkspaceSlugSchema,
});

/** A JSON object sent as a query parameter. */
const JsonObjectParamSchema = z.string().transform((raw, ctx) => {
  try {
    return StorableJsonObjectSchema.parse(JSON.parse(raw));
  } catch {
    ctx.addIssue({
      code: "custom",
      message: "Must be a JSON object without NUL characters",
    });
    return z.NEVER;
  }
});

/** A whole number sent as a query parameter. */
const IntegerParamSchema = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().min(min).max(max));

const PageFields = {
  workspace: WorkspaceSlugSchema,
  limit: IntegerParamSchema(1, 100).default(20),
  cursor: CursorParamSchema.optional(),
};

// Strict, so a misspelled filter is an error and not an unfiltered list
export const ListMemoriesSchema = z.strictObject({
  ...PageFields,
  status: z
    .enum(["active", "superseded", "retracted", "expired"])
    .default("active"),
  kind: z.enum(schema.claimKindEnum.enumValues).optional(),
  sourceId: z.uuid().optional(),
  metadata: JsonObjectParamSchema.optional(),
});

export const ListChangesSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  since: ChangesSinceSchema.optional(),
  limit: IntegerParamSchema(1, 500).default(100),
});

export const ListEntitiesSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  limit: IntegerParamSchema(1, 100).default(20),
  type: storableString(100).optional(),
  name: storableString(200).optional(),
  // The normalized name of the last entity, base64url-encoded
  cursor: z
    .string()
    .regex(/^[\w-]+$/)
    .max(10_000)
    .transform((raw) => Buffer.from(raw, "base64url").toString("utf8"))
    .refine(hasNoNul, "Invalid cursor")
    .optional(),
});

export const GetEntitySchema = z.strictObject(PageFields);

export const ProfileSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  maxLength: IntegerParamSchema(100, 50_000).default(4000),
});

export const ListConflictsSchema = z.strictObject({
  ...PageFields,
  sourceId: z.uuid().optional(),
});

export const ExplainIngestionSchema = z.strictObject({
  workspace: WorkspaceSlugSchema,
  limit: IntegerParamSchema(1, 100).default(20),
  // Reads on after this `chunkIndex`
  cursor: IntegerParamSchema(0, 2_147_483_647).optional(),
});

export const ListChunksSchema = z
  .strictObject({
    workspace: WorkspaceSlugSchema,
    limit: IntegerParamSchema(1, 100).default(20),
    // Reads on after this `chunkIndex`
    cursor: IntegerParamSchema(0, 2_147_483_647).optional(),
    around: z.uuid().optional(),
    before: IntegerParamSchema(0, 20).optional(),
    after: IntegerParamSchema(0, 20).optional(),
  })
  .refine((q) => !(q.around && q.cursor !== undefined), {
    message: "Provide either around or cursor, not both",
  })
  .refine(
    (q) => q.around || (q.before === undefined && q.after === undefined),
    { message: "before and after need around" },
  );

export const ListSourcesSchema = z.strictObject({
  ...PageFields,
  customId: storableString(255).optional(),
  taskType: z.enum(schema.taskTypeEnum.enumValues).optional(),
  metadata: JsonObjectParamSchema.optional(),
});
