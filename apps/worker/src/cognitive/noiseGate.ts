import type { DreamingConfig, ModelUsage } from "@whimsync/core";
import {
  createJevClient,
  type JevCaller,
  type NoulQuestion,
} from "../services/jevClient";

/**
 * Step 4a: drop noisy chunks before consolidation using TypeSafe Jev.
 *
 * Each batch sends `state: { chunks, rubrics }` and one `noul` question
 * (`chunk_0` .. `chunk_{n-1}`) referencing `chunks[i]` and `rubrics.*`.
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
    "Does this chunk contain at least one substantive, standalone fact about a specific subject's own situation (a person, the user, a company, team, project, or product) worth storing as an atomic memory?",
  focus:
    "Judge by the strongest single claim, ignoring surrounding headers, footers, page numbers, or broken tables. The subject may be named explicitly or referenced in context ('I', 'the Company', 'the project'). Separate situated facts about a specific actor from general domain knowledge and document metadata.",
  true: "States a concrete state, trait, recurring pattern, preference, decision, plan, expectation, metric, constraint, or dated event belonging to a specific subject—even without numbers (e.g., a user's tool preference, a team's launch delay, a company's seasonal sales pattern, or its financial exposure).",
  false:
    "Contains no entity-specific memory. General educational, scientific, or technical knowledge, definitions, tutorials, and research findings are false even if they include numbers or academic 'we' (describing a general method or result is not an entity memory). Also false: title/author blocks, garbled OCR, tables of contents, exhibit/filing indexes (even when rows list entity names and dates), legal boilerplate, and chat filler.",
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

/** Builds the `{ state, questions }` payload for one Jev batch request. */
export function buildJevBatchPayload(batch: DreamChunk[]): {
  state: { chunks: string[]; rubrics: typeof JEV_NOISE_RUBRICS };
  questions: Record<string, NoulQuestion>;
} {
  return {
    state: {
      chunks: batch.map((c) => c.text),
      rubrics: JEV_NOISE_RUBRICS,
    },
    questions: Object.fromEntries(
      batch.map((_, i) => [
        chunkKey(i),
        {
          type: "noul" as const,
          instructions: {
            question: "`rubrics.question`",
            focus: "`rubrics.focus`",
            chunk: `\`chunks[${i}]\``,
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
