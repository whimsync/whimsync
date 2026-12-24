import type { DreamingConfig, ModelUsage } from "@whimsync/core";
import {
  createJevClient,
  type JevCaller,
  type NoulQuestion,
} from "../services/jevClient";

/**
 * Step 4a: drop noisy chunks before consolidation using TypeSafe Jev.
 *
 * Each batch sends `state: { rubrics, c0, c1, ... }` and one `noul` question
 * (`chunk_0` .. `chunk_{n-1}`) targeting `` `c{i}` `` directly (named keys avoid
 * the cross-chunk score bleeding seen with `chunks[i]` array indexing while
 * keeping surrounding entries in `state` for pronoun/reference resolution).
 * A failed or timed-out batch passes all its chunks (`score = null`) when
 * `failOpen` is set, so ingestion never stalls on the filter.
 */

export interface DreamChunk {
  /** Unique per entry; the consolidation consumer passes span IDs. */
  id: string;
  /** The `chunks` row behind this text, when it differs from `id`. */
  chunkId?: string;
  /** Where `text` starts within that row's text. */
  offset?: number;
  /** Already-dreamed text just before this one, for coreference only. */
  precedingText?: string | null;
  /** Position within the source; chunks are scored in this order. */
  index: number;
  text: string;
  /** Pre-computed Stage 3 chunk embedding reused by Step 4c retrieval. */
  embedding?: number[] | null;
}

export interface FilterDecision {
  chunkId: string;
  score: number | null;
  kept: boolean;
}

export interface FilterResult {
  decisions: FilterDecision[];
  usage: ModelUsage[];
  errors: string[];
  latencyMs: number;
}

export interface NoiseGateDeps {
  jev?: JevCaller;
}

export const JEV_NOISE_RUBRICS = {
  question:
    "Does THIS entry itself introduce at least one new, actor-specific memory worth recording—semantic/static, episodic, actor-owned procedural (own workflow/habit/SOP), or dynamic/temporal/bi-temporal—using surrounding entries only to resolve references?",
  true: "Contains a new fact, preference, relationship, constraint, meaningful experience/milestone, actor-owned/adopted workflow, habit, or internal SOP, or a consequential state change, plan, deadline, or temporary condition belonging to a specific actor (person, user, team, company, project)—even when embedded in a question/request or referring back to a prior entry ('the first one', 'it', 'that').",
  false:
    "Pure social filler, greetings, thanks, praise, cheerleading, or reactions/echoes with no new fact; purely descriptive photo/media captions; assistant-/third-party-authored advice, drills, numbered guides, checklists, recipes, templates, recommendations, or continuation bullets (even tailored to the user's topic) unless the actor explicitly adopts them here; bare one-off requests with no actor fact; or document metadata/TOC/legal boilerplate. Never inherit relevance from another entry.",
} as const;

/** Splits sorted chunks into fixed-size batches. */
export function planBatches(
  chunks: DreamChunk[],
  batchSize: number,
): DreamChunk[][] {
  const sorted = [...chunks].sort((a, b) => a.index - b.index);
  const batches: DreamChunk[][] = [];
  for (let i = 0; i < sorted.length; i += batchSize) {
    batches.push(sorted.slice(i, i + batchSize));
  }
  return batches;
}

const chunkKey = (index: number) => `chunk_${index}`;
const stateEntryKey = (index: number) => `c${index}`;

/** Builds the `{ state, questions }` payload for one Jev batch request. */
export function buildJevBatchPayload(batch: DreamChunk[]): {
  state: {
    rubrics: typeof JEV_NOISE_RUBRICS;
    [entryKey: string]: string | typeof JEV_NOISE_RUBRICS;
  };
  questions: Record<string, NoulQuestion>;
} {
  return {
    state: {
      rubrics: JEV_NOISE_RUBRICS,
      ...Object.fromEntries(batch.map((c, i) => [stateEntryKey(i), c.text])),
    },
    questions: Object.fromEntries(
      batch.map((_, i) => [
        chunkKey(i),
        {
          type: "noul" as const,
          instructions: {
            rule: "`rubrics.question`",
            target: `\`${stateEntryKey(i)}\` ONLY (other c* keys are read-only context for pronouns)`,
          },
          criteria: {
            true: "`rubrics.true`",
            false: "`rubrics.false`",
          },
        },
      ]),
    ),
  };
}

function addUsage(
  usage: ModelUsage[],
  model: string,
  input: number,
  output: number,
) {
  const row = usage.find((u) => u.model === model);
  if (row) {
    row.calls++;
    row.inputTokens += input;
    row.outputTokens += output;
  } else {
    usage.push({ model, calls: 1, inputTokens: input, outputTokens: output });
  }
}

export async function filterChunks(
  input: { chunks: DreamChunk[] },
  config: DreamingConfig["filter"],
  deps: NoiseGateDeps = {},
): Promise<FilterResult> {
  const start = performance.now();
  const usage: ModelUsage[] = [];
  const errors: string[] = [];

  if (input.chunks.length === 0) {
    return {
      decisions: [],
      usage,
      errors,
      latencyMs: performance.now() - start,
    };
  }

  const jev = deps.jev ?? createJevClient();
  const batches = planBatches(input.chunks, config.batchSize);
  const results: FilterDecision[][] = new Array(batches.length);
  const batchErrors: (string | undefined)[] = new Array(batches.length);

  const scoreBatch = async (batchIndex: number): Promise<FilterDecision[]> => {
    const batch = batches[batchIndex] as DreamChunk[];
    try {
      const { state, questions } = buildJevBatchPayload(batch);
      const res = await jev({
        model: config.jevModel,
        state,
        questions,
        timeoutMs: config.timeoutMs,
      });
      addUsage(usage, res.model, res.inputTokens, res.outputTokens);

      return batch.map((c, i) => {
        const score = res.answers[chunkKey(i)];
        // A chunk the model skipped or returned non-finite for falls back to failOpen.
        if (typeof score !== "number" || !Number.isFinite(score)) {
          return { chunkId: c.id, score: null, kept: config.failOpen };
        }
        return { chunkId: c.id, score, kept: score >= config.threshold };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!config.failOpen) throw err;
      batchErrors[batchIndex] = message;
      return batch.map((c) => ({
        chunkId: c.id,
        score: null,
        kept: true,
      }));
    }
  };

  let next = 0;
  const workerCount = Math.min(Math.max(1, config.concurrency), batches.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < batches.length) {
        const i = next++;
        results[i] = await scoreBatch(i);
      }
    }),
  );

  for (const err of batchErrors) {
    if (err) errors.push(err);
  }

  return {
    decisions: results.flat(),
    usage,
    errors,
    latencyMs: performance.now() - start,
  };
}
