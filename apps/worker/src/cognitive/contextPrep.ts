import type { DreamingConfig } from "@whimsync/core";
import type { DreamChunk, FilterDecision } from "./noiseGate";

/**
 * Step 4b: pack kept chunks into extraction units (one LLM call each).
 *
 * Kept chunks are grouped in index order up to `maxGroupChunks` without
 * splitting on filtered chunks. When `attachPrevChunk` is on, the chunk
 * immediately before a unit (whether kept or filtered) is attached as read-only
 * context (never a claim source), followed by the `precedingText` of the
 * unit's chunks.
 */

export interface ExtractionUnit {
  chunks: DreamChunk[];
  prevContext: DreamChunk | null;
}

const utf8Encoder = new TextEncoder();

/**
 * Lightweight tokenizer-free BPE estimate for chunk packing across English,
 * numbers, code/JSON punctuation, and non-ASCII text (more accurate than
 * `bytes / 3`, which overcounts English prose by ~33%).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (const match of text.matchAll(
    /[A-Za-z]+|[0-9]+|[^\p{ASCII}]+|\n+|[^\sA-Za-z0-9\P{ASCII}]+/gu,
  )) {
    const tok = match[0];
    const ch = tok.charCodeAt(0);
    if (ch > 0x7f) {
      tokens += Math.ceil(utf8Encoder.encode(tok).length / 1.8);
    } else if (ch === 10) {
      tokens += Math.ceil(tok.length / 2);
    } else if (ch >= 48 && ch <= 57) {
      tokens += Math.ceil(tok.length / 3);
    } else if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      tokens += tok.length <= 7 ? 1 : Math.ceil(tok.length / 5);
    } else {
      tokens += Math.ceil(tok.length / 2);
    }
  }
  return tokens;
}

export function buildExtractionUnits(
  input: {
    chunks: DreamChunk[];
    decisions: FilterDecision[];
  },
  context: DreamingConfig["context"],
): ExtractionUnit[] {
  const kept = new Map(input.decisions.map((d) => [d.chunkId, d.kept]));
  const sorted = [...input.chunks].sort((a, b) => a.index - b.index);
  const units: ExtractionUnit[] = [];

  // Approximate qualified text only, including chunk labels. Keep oversized spans intact.
  let tokens = 0;
  let current: DreamChunk[] = [];
  let prevContext: DreamChunk | null = null;

  // Text dreamed earlier in the same chunks, ahead of any filtered chunk
  const withPreceding = (): DreamChunk | null => {
    // Slices of one chunk share that text: keep the longest per chunk, which
    // contains the others
    const perChunk = new Map<string, string>();
    for (const { id, chunkId, precedingText } of current) {
      const key = chunkId ?? id;
      if ((precedingText?.length ?? 0) > (perChunk.get(key)?.length ?? 0)) {
        perChunk.set(key, precedingText as string);
      }
    }
    const preceding = context.attachPrevChunk ? [...perChunk.values()] : [];
    if (!preceding.length) return prevContext;
    const first = current[0] as DreamChunk;
    const texts = [...(prevContext ? [prevContext.text] : []), ...preceding];
    return { id: `${first.id}:context`, index: -1, text: texts.join("\n\n") };
  };

  const flush = () => {
    if (current.length) {
      units.push({ chunks: current, prevContext: withPreceding() });
    }
    tokens = 0;
    current = [];
    prevContext = null;
  };

  sorted.forEach((chunk, i) => {
    if (kept.get(chunk.id) === false) {
      return;
    }
    const next = context.targetTokens
      ? estimateTokens(`[chunk ${chunk.index}]\n${chunk.text}\n\n`)
      : 0;
    if (
      current.length &&
      context.targetTokens &&
      tokens + next > context.targetTokens
    )
      flush();
    if (
      context.maxGroupChunks !== "all" &&
      current.length >= context.maxGroupChunks
    ) {
      flush();
    }
    if (!current.length) {
      const before = sorted[i - 1];
      prevContext = context.attachPrevChunk && before ? before : null;
    }
    tokens += next;
    current.push(chunk);
  });
  flush();
  return units;
}

/** Plain concatenation of the unit's chunks (used for retrieval queries). */
export function unitRawText(unit: ExtractionUnit): string {
  return unit.chunks.map((c) => c.text).join("\n\n");
}

/** The text sent as the episode (chunks always tagged `[chunk N]` for evidence). */
export function unitText(unit: ExtractionUnit): string {
  return unit.chunks.map((c) => `[chunk ${c.index}]\n${c.text}`).join("\n\n");
}
