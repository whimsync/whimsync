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
  const encoder = new TextEncoder();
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
      ? Math.ceil(
          encoder.encode(`[chunk ${chunk.index}]\n${chunk.text}\n\n`).length /
            3,
        )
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
