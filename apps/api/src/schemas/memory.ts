import {
  BINARY_EXTENSIONS,
  BLOCKED_EXTENSIONS,
  MAX_FILE_SIZE_BYTES,
  MAX_FILES_PER_REQUEST,
  MAX_TOTAL_BYTES,
} from "@whimsync/core/queue";
import { z } from "zod";
import {
  getExtension,
  isTextLike,
  matchesMagicBytes,
} from "../lib/fileValidation";
import {
  hasNoNul,
  NUL_MESSAGE,
  StorableJsonObjectSchema,
  storableString,
} from "./text";
import { WorkspaceSlugSchema } from "./workspace";

/**
 * Target source of an ingestion. Give `sourceId` or `customId` to append to (or
 * replace) an existing source; with neither, a new source is created. A
 * `customId` that does not exist yet creates a source with that ID.
 */
const SourceTargetFields = {
  // Omitted means the org's default workspace
  workspace: WorkspaceSlugSchema.optional(),
  sourceId: z.uuid().optional(),
  customId: storableString(255).optional(),
  mode: z.enum(["append", "replace"]).default("append"),
  title: storableString(500).optional(),
};

/**
 * What happens after chunking: `memory` (default) also dreams claims from the
 * chunks, `only_rag` stops once chunks are indexed. `dreaming` picks when:
 * `dynamic` (default) debounces per source, `instant` consolidates right away.
 */
const IngestionModeFields = {
  taskType: z.enum(["memory", "only_rag"]).default("memory"),
  dreaming: z.enum(["dynamic", "instant"]).default("dynamic"),
};

const exclusiveSourceTarget = {
  check: (v: { sourceId?: string; customId?: string }) =>
    !(v.sourceId && v.customId),
  message: { message: "Provide either sourceId or customId, not both" },
};

export const CreateMemorySchema = z
  .object({
    text: z
      .string()
      .refine((text) => text.trim().length > 0, "Memory text cannot be empty")
      .max(
        50000,
        "Text is too long (max 50,000 chars). Please use the /upload endpoint for large documents.",
      )
      .refine(hasNoNul, NUL_MESSAGE),
    ...SourceTargetFields,
    ...IngestionModeFields,
    metadata: StorableJsonObjectSchema.optional(),
  })
  .refine(exclusiveSourceTarget.check, exclusiveSourceTarget.message);

export type CreateMemoryInput = z.infer<typeof CreateMemorySchema>;

const SingleFileSchema = z
  .instanceof(File, { message: "Must be a valid file" })
  .refine((file) => file.size > 0, { message: "File is empty", abort: true })
  .refine((file) => !!file.name, {
    message: "File name is missing",
    abort: true,
  })
  .refine((file) => file.size <= MAX_FILE_SIZE_BYTES, {
    message: `Each file must be under ${MAX_FILE_SIZE_BYTES / (1024 * 1024)}MB`,
  })
  .refine(
    (file) => {
      const ext = getExtension(file.name);
      if (ext in BINARY_EXTENSIONS) return true;
      return !BLOCKED_EXTENSIONS.has(ext);
    },
    { message: "File type is not supported" },
  )
  .refine(
    async (file) => {
      const ext = getExtension(file.name);
      const expectedMimes = BINARY_EXTENSIONS[ext];
      if (!expectedMimes) return true;
      return matchesMagicBytes(file, expectedMimes);
    },
    { message: "File content does not match its extension" },
  )
  .refine(
    async (file) => {
      const ext = getExtension(file.name);
      if (ext in BINARY_EXTENSIONS) return true;
      return isTextLike(file);
    },
    { message: "File claims to be text but is not valid UTF-8" },
  );

export const UploadMemorySchema = z
  .object({
    file: z
      .union([SingleFileSchema, z.array(SingleFileSchema)])
      .transform((f) => (Array.isArray(f) ? f : [f]))
      .refine((files) => files.length > 0, {
        message: "At least one file is required",
      })
      .refine((files) => files.length <= MAX_FILES_PER_REQUEST, {
        message: `Cannot upload more than ${MAX_FILES_PER_REQUEST} files at once`,
      })
      .refine(
        (files) => files.reduce((sum, f) => sum + f.size, 0) <= MAX_TOTAL_BYTES,
        {
          message: `Combined upload size exceeds ${MAX_TOTAL_BYTES / (1024 * 1024)}MB`,
        },
      ),
    ...SourceTargetFields,
    ...IngestionModeFields,
    // Multipart fields are strings: metadata is a JSON-encoded object
    metadata: z
      .string()
      .transform((raw, ctx) => {
        try {
          return StorableJsonObjectSchema.parse(JSON.parse(raw));
        } catch {
          ctx.addIssue({
            code: "custom",
            message: "metadata must be a JSON object without NUL characters",
          });
          return z.NEVER;
        }
      })
      .optional(),
    tier: z.enum(["balanced", "max"]).default("balanced"),
  })
  .refine(exclusiveSourceTarget.check, exclusiveSourceTarget.message);

export type UploadMemoryInput = z.infer<typeof UploadMemorySchema>;
