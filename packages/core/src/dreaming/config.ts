import { z } from "zod";

/**
 * One configuration object for the whole Stage 4 dreaming pipeline
 * (filter -> context prep -> prior-claim retrieval -> consolidation).
 *
 * Production resolves it from env (`resolveDreamingConfig(process.env)`);
 * whimsync-evals passes per-run overrides so every strategy can be compared
 * on the same fixtures without touching code.
 */

/** Step 4c: how candidate prior claims are found. */
export const RETRIEVAL_STRATEGIES = ["hybrid", "hybrid_recent"] as const;
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number];

/** Single prompt identity exposed to evaluation tooling. */
export const PROMPT_VARIANTS = ["contextual"] as const;

export const DREAMING_MODES = ["dynamic", "instant"] as const;
export type DreamingMode = (typeof DREAMING_MODES)[number];

const inference = {
  provider: z.enum(["gemini", "openai", "anthropic"]),
  reasoning: z.enum(["default", "minimal", "low", "medium", "high"]),
  /** Legacy Gemini 2.5 token budget; mutually exclusive with explicit `reasoning`. */
  thinkingBudget: z.number().int().min(0).optional(),
};
export type InferenceOptions = Pick<
  DreamingConfig["summary"],
  "provider" | "reasoning" | "thinkingBudget"
>;

function validateInference(
  c: {
    provider: "gemini" | "openai" | "anthropic";
    reasoning: "default" | "minimal" | "low" | "medium" | "high";
    thinkingBudget?: number;
  },
  ctx: z.RefinementCtx,
) {
  if (c.thinkingBudget !== undefined && c.provider !== "gemini") {
    ctx.addIssue({
      code: "custom",
      path: ["thinkingBudget"],
      message: "thinkingBudget is only supported for Gemini 2.5 models",
    });
  }
  if (c.thinkingBudget !== undefined && c.reasoning !== "default") {
    ctx.addIssue({
      code: "custom",
      path: ["thinkingBudget"],
      message:
        "thinkingBudget cannot be combined with an explicit reasoning level",
    });
  }
  if (c.provider === "anthropic" && c.reasoning === "minimal") {
    ctx.addIssue({
      code: "custom",
      path: ["reasoning"],
      message: 'Anthropic does not support reasoning="minimal"',
    });
  }
}

export const DreamingConfigSchema = z.object({
  summary: z
    .object({
      ...inference,
      enabled: z.boolean(),
      model: z.string().min(1),
      timeoutMs: z.number().int().min(100),
    })
    .superRefine(validateInference),
  filter: z.object({
    /** Chunks scoring below this are marked `filtered`. */
    threshold: z.number().min(0).max(1),
    /** Chunks scored per TypeSafe Jev request. */
    batchSize: z.number().int().min(1).max(64),
    /** Per-request timeout; on timeout/error the batch passes (fail-open). */
    timeoutMs: z.number().int().min(100),
    /** Maximum concurrent Jev batch requests per consolidation run. */
    concurrency: z.number().int().min(1).max(32),
    failOpen: z.boolean(),
    /** TypeSafe Jev model name (e.g. `jev-latest`). */
    jevModel: z.string().min(1),
  }),
  context: z.object({
    /** Attach the preceding chunk as read-only context for each unit. */
    attachPrevChunk: z.boolean(),
    targetTokens: z.number().int().positive().optional(),
    /** Maximum kept chunks grouped into one extraction unit. */
    maxGroupChunks: z.union([
      z.number().int().min(1).max(64),
      z.literal("all"),
    ]),
  }),
  retrieval: z.object({
    strategy: z.enum(RETRIEVAL_STRATEGIES),
    topK: z.number().int().min(0).max(100),
    /** Most recent same-source claims added by `hybrid_recent`. */
    recentK: z.number().int().min(0).max(50),
    /** Optional worker candidate selection and history visibility. */
    candidatePolicy: z
      .enum(["standard", "lexical", "history", "history_metadata"])
      .optional(),
    rrfK: z.number().int().min(1),
  }),
  consolidation: z
    .object({
      ...inference,
      model: z.string().min(1),
      promptVariant: z.enum(PROMPT_VARIANTS),
      temperature: z.number().min(0).max(2),
      // On Gemini 3.x, lowering maxOutputTokens starves JSON to ~4% of the cap; use reasoning instead.
      maxOutputTokens: z.union([z.literal(0), z.number().int().min(256)]),
    })
    .superRefine(validateInference)
    .refine((c) => c.provider !== "anthropic" || c.maxOutputTokens > 0, {
      message: "Anthropic requires a positive maxOutputTokens",
    }),
  schedule: z.object({
    /** Flush immediately once pending chunks reach this count. */
    flushChunkThreshold: z.number().int().min(1),
    /** Inactivity wait after the latest chunk while below flush thresholds. */
    inactivityDelayMs: z.number().int().min(0),
    /** Hard ceiling from the oldest pending chunk so slow drips never starve. */
    maxWaitMs: z.number().int().min(0),
  }),
});
export type DreamingConfig = z.infer<typeof DreamingConfigSchema>;

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};
export type DreamingConfigOverrides = DeepPartial<DreamingConfig>;

export const DEFAULT_DREAMING_CONFIG: DreamingConfig = {
  summary: {
    provider: "gemini",
    reasoning: "default",
    enabled: true,
    model: "gemini-3.1-flash-lite",
    timeoutMs: 90000,
  },
  filter: {
    threshold: 0.35,
    batchSize: 25,
    timeoutMs: 15000,
    concurrency: 5,
    failOpen: true,
    jevModel: "jev-latest",
  },
  context: {
    attachPrevChunk: true,
    maxGroupChunks: 4,
  },
  retrieval: {
    strategy: "hybrid_recent",
    topK: 25,
    recentK: 5,
    rrfK: 60,
  },
  consolidation: {
    provider: "gemini",
    reasoning: "default",
    model: "gemini-3.5-flash-lite",
    promptVariant: "contextual",
    temperature: 0,
    maxOutputTokens: 32768,
  },
  schedule: {
    flushChunkThreshold: 15,
    inactivityDelayMs: 180_000,
    maxWaitMs: 900_000,
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : patch) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return out as T;
}

/** Applies overrides (in order) on top of `base` and validates the result. */
export function mergeDreamingConfig(
  base: DreamingConfig,
  ...overrides: (DreamingConfigOverrides | undefined)[]
): DreamingConfig {
  const merged = overrides.reduce<DreamingConfig>(
    (acc, patch) => deepMerge(acc, patch),
    base,
  );
  return DreamingConfigSchema.parse(merged);
}

const num = (v: string | undefined) =>
  v === undefined || v === "" ? undefined : Number(v);
const bool = (v: string | undefined) =>
  v === undefined || v === "" ? undefined : v === "true" || v === "1";

/**
 * Env overrides (`DREAM_*`). `LLM_MODEL` keeps working as the consolidation
 * model so existing deployments don't change behaviour.
 */
export function dreamingOverridesFromEnv(
  env: Record<string, string | undefined>,
): DreamingConfigOverrides {
  return {
    summary: {
      enabled: bool(env.DREAM_SUMMARY_ENABLED),
      provider: (env.DREAM_SUMMARY_PROVIDER || undefined) as
        | InferenceOptions["provider"]
        | undefined,
      reasoning: (env.DREAM_SUMMARY_REASONING || undefined) as
        | InferenceOptions["reasoning"]
        | undefined,
      thinkingBudget: num(env.DREAM_SUMMARY_THINKING_BUDGET),
      model: env.DREAM_SUMMARY_MODEL || undefined,
      timeoutMs: num(env.DREAM_SUMMARY_TIMEOUT_MS),
    },
    filter: {
      threshold: num(env.DREAM_FILTER_THRESHOLD),
      batchSize: num(env.DREAM_FILTER_BATCH_SIZE),
      timeoutMs: num(env.DREAM_FILTER_TIMEOUT_MS),
      concurrency: num(env.DREAM_FILTER_CONCURRENCY),
      failOpen: bool(env.DREAM_FILTER_FAIL_OPEN),
      jevModel: env.JEV_MODEL || undefined,
    },
    context: {
      attachPrevChunk: bool(env.DREAM_CONTEXT_PREV_CHUNK),
      targetTokens: num(env.DREAM_CONTEXT_TARGET_TOKENS),
      maxGroupChunks:
        env.DREAM_CONTEXT_MAX_GROUP_CHUNKS === "all" ||
        (!env.DREAM_CONTEXT_MAX_GROUP_CHUNKS &&
          !!env.DREAM_CONTEXT_TARGET_TOKENS)
          ? "all"
          : num(env.DREAM_CONTEXT_MAX_GROUP_CHUNKS),
    },
    retrieval: {
      strategy: env.DREAM_RETRIEVAL as RetrievalStrategy | undefined,
      topK: num(env.DREAM_RETRIEVAL_TOP_K),
      recentK: num(env.DREAM_RETRIEVAL_RECENT_K),
      candidatePolicy:
        env.DREAM_CANDIDATE_POLICY as DreamingConfig["retrieval"]["candidatePolicy"],
      rrfK: num(env.DREAM_RETRIEVAL_RRF_K),
    },
    consolidation: {
      provider: (env.DREAM_CONSOLIDATION_PROVIDER || undefined) as
        | InferenceOptions["provider"]
        | undefined,
      reasoning: (env.DREAM_CONSOLIDATION_REASONING || undefined) as
        | InferenceOptions["reasoning"]
        | undefined,
      thinkingBudget: num(env.DREAM_CONSOLIDATION_THINKING_BUDGET),
      model: env.DREAM_CONSOLIDATION_MODEL || env.LLM_MODEL || undefined,
      temperature: num(env.DREAM_CONSOLIDATION_TEMPERATURE),
      maxOutputTokens: num(env.DREAM_CONSOLIDATION_MAX_OUTPUT_TOKENS),
    },
    schedule: {
      flushChunkThreshold: num(env.DREAM_FLUSH_CHUNK_THRESHOLD),
      inactivityDelayMs: num(env.DREAM_INACTIVITY_DELAY_MS),
      maxWaitMs: num(env.DREAM_MAX_WAIT_MS),
    },
  };
}

/** Defaults <- env <- explicit overrides. */
export function resolveDreamingConfig(
  env: Record<string, string | undefined> = process.env,
  overrides?: DreamingConfigOverrides,
): DreamingConfig {
  return mergeDreamingConfig(
    DEFAULT_DREAMING_CONFIG,
    dreamingOverridesFromEnv(env),
    overrides,
  );
}

/** Token usage of one model call, for cost accounting. */
export interface ModelUsage {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}
