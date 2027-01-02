import { chunk as codeChunk } from "code-chunk";
import { detectPureCodeLanguage } from "../detectors/languageDetector";
import { CHUNK_SIZE, type ChunkItem, type HeaderSplitSection } from "../types";
import { resolveAstLanguage } from "./codeSplitter";
import {
  maxOverlapFor,
  overlapStart,
  type ProseBreak,
  type ProseSpan,
  splitProse,
} from "./proseSplitter";

/**
 * Structural line-by-line state machine for Markdown documents:
 * - Scans lines tracking code fence boundaries (``` or ~~~) so comments (# python) are never mistaken for headers.
 * - Hierarchically tracks #, ##, ###, #### headers, automatically popping deeper/sibling headers.
 * - Retains original markdown header text and symbols in content.
 */
export class MarkdownHeaderSplitter {
  splitText(markdown: string): HeaderSplitSection[] {
    const lines = markdown.split(/\r?\n/);
    const sections: Array<{
      section: HeaderSplitSection;
      headingOnly: boolean;
      level: number;
    }> = [];

    // Header stack stores current hierarchical path: { level, heading }
    let headerStack: Array<{ level: number; heading: string }> = [];
    let currentLines: string[] = [];
    let pendingAncestors: Array<{ level: number; lines: string[] }> = [];
    let inCodeFence = false;

    const flushSection = () => {
      if (currentLines.length > 0) {
        const text = currentLines.join("\n").trim();
        if (text) {
          const own = headerStack[headerStack.length - 1];
          const headingOnly = own !== undefined && text === own.heading;
          if (headingOnly) {
            // Keep contiguous ancestor heading-only sections (preserving exact
            // blank lines) to merge into their first child body chunk. If a
            // sibling or shallower heading follows, discard the empty heading.
            if (
              pendingAncestors.length > 0 &&
              pendingAncestors[pendingAncestors.length - 1].level >= own.level
            ) {
              pendingAncestors = [];
            }
            pendingAncestors.push({
              level: own.level,
              lines: [...currentLines],
            });
          } else {
            let mergedLines = currentLines;
            if (
              own !== undefined &&
              pendingAncestors.length > 0 &&
              pendingAncestors.every((p) => p.level < own.level)
            ) {
              mergedLines = [
                ...pendingAncestors.flatMap((p) => p.lines),
                ...currentLines,
              ];
            }
            pendingAncestors = [];
            sections.push({
              section: {
                content: mergedLines.join("\n").trim(),
                headingPath:
                  headerStack.length > 0
                    ? headerStack.map((h) => h.heading).join(" > ")
                    : null,
                headings: headerStack.map((h) => h.heading),
              },
              headingOnly: false,
              level: own?.level ?? 0,
            });
          }
        }
        currentLines = [];
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();

      // Toggle code fence boundary (``` or ~~~)
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inCodeFence = !inCodeFence;
        currentLines.push(line);
        continue;
      }

      // If inside code fence, line is code/comment, not a markdown header
      if (inCodeFence) {
        currentLines.push(line);
        continue;
      }

      // Match ATX headers (# to ######)
      const headerMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (headerMatch) {
        const level = headerMatch[1].length;
        const headingText = trimmed;

        flushSection();

        // Pop headers at same or deeper level
        headerStack = headerStack.filter((h) => h.level < level);
        headerStack.push({ level, heading: headingText });

        // Retain header line in section content for citation fidelity
        currentLines.push(line);
      } else {
        currentLines.push(line);
      }
    }

    flushSection();
    // If the entire document consists solely of headings (no body sections),
    // emit the buffered heading lines so input isn't lost.
    if (sections.length === 0 && pendingAncestors.length > 0) {
      return [
        {
          content: pendingAncestors
            .flatMap((p) => p.lines)
            .join("\n")
            .trim(),
          headingPath:
            headerStack.length > 0
              ? headerStack.map((h) => h.heading).join(" > ")
              : null,
          headings: headerStack.map((h) => h.heading),
        },
      ];
    }
    return sections.map((entry) => entry.section);
  }
}

/** Share of `maxChunkSize` the heading prepended to a chunk may take. */
const MAX_HEADING_PREFIX_SHARE = 0.25;
/**
 * Bodies shorter than this are orphans: 100 characters at the default chunk
 * size, scaled down for smaller sizes so ordinary sentences are not merged.
 */
const minOrphanChars = (maxChunkSize: number) =>
  Math.min(100, Math.floor(maxChunkSize / 12));
const PLACEHOLDER_PATTERN = /(\[\[WHIMSYNC_CODE_BLOCK_\d+\]\])/;

/**
 * Heading prepended to a Markdown chunk: the innermost (most recent) one, then
 * a blank line. It is truncated with "…" when that exceeds `maxLength`. Empty
 * when there are no headings or no room for one. The full hierarchy is kept in
 * `ChunkItem.headingPath` only.
 */
export function headingPrefix(headings: string[], maxLength: number): string {
  const end = "\n\n";
  const heading = headings[headings.length - 1];
  if (heading === undefined) return "";
  if (heading.length + end.length <= maxLength) return `${heading}${end}`;
  const room = maxLength - end.length - 1;
  return room > 0 ? `${heading.slice(0, room).trimEnd()}…${end}` : "";
}

interface FenceInfo {
  placeholder: string;
  lang: string;
  code: string;
  /** Exact verbatim fenced text from the original markdown document. */
  raw: string;
}

/** A chunk body before overlap and its heading are added. */
interface BodyChunk {
  text: string;
  headingPath: string | null;
  headings: string[];
  isCode: boolean;
  /** True when an AST-contextualized code fence altered text from source. */
  astWrapped?: boolean;
  /** First body of its section; it starts with the section's own heading. */
  opensSection: boolean;
  /** Prose block the body was cut from, and its `[start, end)` span in it. */
  block?: { id: number; text: string };
  start: number;
  end: number;
  breakBefore: ProseBreak | null;
  /** Length of the section's heading prefix, and its overlap allowance. */
  prefixLength: number;
  maxOverlap: number;
}

/**
 * Splits a prose block. When it starts with the section's heading line, the
 * text after the heading is split with room left for it and the heading joins
 * the first span, so it never ends up as a fragment of its own. A heading
 * whose line and following whitespace exceed `maxHeadingLength` is split like
 * any other text.
 */
function splitSectionProse(
  text: string,
  budget: number,
  heading: string | null | undefined,
  maxHeadingLength: number,
): ProseSpan[] {
  const leading = text.length - text.trimStart().length;
  const headingEnd = text.indexOf("\n", leading);
  const startsWithHeading =
    heading !== null &&
    heading !== undefined &&
    headingEnd !== -1 &&
    text.slice(leading, headingEnd).trim() === heading;
  if (!startsWithHeading) {
    return splitProse(text, budget);
  }
  // The first span keeps the heading line and all whitespace up to the body,
  // so budget that whole gap, not just one blank line
  const gap = text.slice(headingEnd).search(/\S/);
  const bodyStart = gap === -1 ? text.length : headingEnd + gap;
  const headingRoom = bodyStart - leading;
  if (headingRoom > maxHeadingLength) {
    return splitProse(text, budget);
  }

  const spans = splitProse(text, budget - headingRoom, bodyStart);
  if (spans.length === 0) {
    return splitProse(text, budget);
  }
  spans[0].start = leading;
  return spans;
}

/**
 * Returns code-chunk AST splits only when the fence exceeds `maxChunkSize` and
 * its language is supported by `code-chunk`. Small fences and unsupported
 * languages (e.g. `mermaid`, `css`, `bash`, `sql`, `yaml`) stay verbatim with
 * exact offsets and zero spurious AST-failure warnings.
 */
async function fenceChunks(
  fence: FenceInfo,
  index: number,
  maxChunkSize: number,
): Promise<Array<{ text: string; astWrapped: boolean }>> {
  if (fence.raw.length <= maxChunkSize) {
    return [{ text: fence.raw, astWrapped: false }];
  }
  const astLanguage = resolveAstLanguage(fence.lang);
  if (!astLanguage) {
    return [{ text: fence.raw, astWrapped: false }];
  }
  const wrap = (code: string) => `\`\`\`${fence.lang}\n${code}\n\`\`\``;
  try {
    const chunks = await codeChunk(`snippet.${astLanguage}`, fence.code, {
      language: astLanguage,
      maxChunkSize: Math.max(1, maxChunkSize - wrap("").length),
      contextMode: "full",
      siblingDetail: "signatures",
    });
    const wrapped = chunks.map(
      (c: { contextualizedText?: string; text: string }) => ({
        text: wrap(c.contextualizedText || c.text),
        astWrapped: true,
      }),
    );
    console.log(
      `[MarkdownSplitter] Fence #${index + 1} (${astLanguage}): AST generated ${wrapped.length} chunk(s)`,
    );
    return wrapped;
  } catch {
    console.warn(
      `[MarkdownSplitter] Fence #${index + 1} (${astLanguage}) AST failed. Using raw fence.`,
    );
    return [{ text: fence.raw, astWrapped: false }];
  }
}

/**
 * Absorbs tiny fragments (under `minOrphanChars`) into the neighbouring body
 * cut from the same prose block, as long as the result, with its heading
 * prefix and any overlap it will receive, stays within 1.5× `maxChunkSize`.
 * Merging widens the span, so the text stays verbatim. Bodies of different
 * sections (even sibling sections with the same heading) and code chunks are
 * never merged.
 */
function mergeOrphanedChunks(
  chunks: BodyChunk[],
  maxChunkSize: number,
): BodyChunk[] {
  const maxMergedSize = Math.floor(maxChunkSize * 1.5);
  const minOrphan = minOrphanChars(maxChunkSize);
  const result: BodyChunk[] = [];

  for (const chunk of chunks) {
    const prev = result[result.length - 1];
    if (!prev) {
      result.push({ ...chunk });
      continue;
    }

    const isOrphan =
      prev.text.length < minOrphan || chunk.text.length < minOrphan;
    const block = prev.block;
    const sameBlock = block !== undefined && block.id === chunk.block?.id;
    const mergedText = block?.text.slice(prev.start, chunk.end) ?? "";
    const incomingOverlap = prev.breakBefore === "inline" ? prev.maxOverlap : 0;
    const withinBudget =
      prev.prefixLength + incomingOverlap + mergedText.length <= maxMergedSize;

    if (isOrphan && sameBlock && withinBudget) {
      prev.text = mergedText;
      prev.end = chunk.end;
    } else {
      result.push({ ...chunk });
    }
  }

  return result;
}

function leadingHeadingEnd(text: string, ownHeading: string): number {
  let offset = 0;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    const trimmed = line.trim();
    if (trimmed === ownHeading) return end + (end < text.length ? 1 : 0);
    if (trimmed !== "" && !/^#{1,6}\s+/.test(trimmed)) return 0;
    offset = end + 1;
  }
  return 0;
}

/**
 * Splits Markdown text:
 * 1. Extracts all code fences (```lang ... ```).
 * 2. Runs MarkdownHeaderSplitter along #, ## ... preserving hierarchical header
 *    paths and merging contiguous ancestor heading lines into the first child.
 * 3. Splits each section's prose into verbatim spans and its code fences into
 *    code-chunk AST chunks, leaving room for the heading and overlap.
 * 4. Merges orphaned fragments into their neighbours.
 * 5. Starts each prose chunk cut mid-paragraph with ~150 characters of the
 *    previous chunk (100–200, from a sentence or word start); none after a
 *    blank line, heading or code fence.
 * 6. Prepends the section's own (innermost) heading, except on the chunk that
 *    already starts with it. `headingPath` keeps the full hierarchy.
 *
 * Heading, overlap and body together stay within `maxChunkSize`, except
 * code chunks with large AST context and merged orphans (up to 1.5×).
 */
export async function splitMarkdownContent(
  markdownText: string,
  maxChunkSize: number = CHUNK_SIZE,
): Promise<ChunkItem[]> {
  // 1. Extract all code fences into placeholders
  const fences: FenceInfo[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;

  const processedText = markdownText.replace(
    fenceRegex,
    (match, rawLang, code) => {
      const placeholder = `[[WHIMSYNC_CODE_BLOCK_${fences.length}]]`;
      let lang = rawLang?.trim()?.toLowerCase() ?? "";
      if (!lang) {
        const detected = detectPureCodeLanguage(code);
        if (detected) {
          lang = detected;
          console.log(
            `[MarkdownSplitter] Fence #${fences.length + 1} had no language tag; detected '${lang}' from code`,
          );
        }
      }
      fences.push({ placeholder, lang, code: code.trim(), raw: match });
      return placeholder;
    },
  );

  if (fences.length > 0) {
    console.log(
      `[MarkdownSplitter] Extracted ${fences.length} code fence(s) for AST processing`,
    );
  }
  const fenceByPlaceholder = new Map(fences.map((f, i) => [f.placeholder, i]));

  // 2. Split Markdown structure using MarkdownHeaderSplitter
  const sections = new MarkdownHeaderSplitter().splitText(processedText);
  console.log(
    `[MarkdownSplitter] Split markdown into ${sections.length} header section(s)`,
  );

  // 3. Cut each section into bodies
  const maxPrefixLength = Math.floor(maxChunkSize * MAX_HEADING_PREFIX_SHARE);
  const bodies: BodyChunk[] = [];
  let blockId = 0;

  for (const section of sections) {
    const prefixLength = headingPrefix(
      section.headings,
      maxPrefixLength,
    ).length;
    const available = Math.max(1, maxChunkSize - prefixLength);
    const maxOverlap = maxOverlapFor(available);
    const base = {
      headingPath: section.headingPath,
      headings: section.headings,
      prefixLength,
      maxOverlap,
    };
    const sectionStart = bodies.length;

    for (const part of section.content.split(PLACEHOLDER_PATTERN)) {
      const fenceIndex = fenceByPlaceholder.get(part);
      if (fenceIndex !== undefined) {
        for (const piece of await fenceChunks(
          fences[fenceIndex],
          fenceIndex,
          available,
        )) {
          bodies.push({
            ...base,
            text: piece.text,
            isCode: true,
            astWrapped: piece.astWrapped,
            opensSection: false,
            start: 0,
            end: piece.text.length,
            breakBefore: null,
          });
        }
        continue;
      }

      // Prose: keep room for overlap only when the block has to be split
      const block = { id: blockId++, text: part };
      const fitsWhole = part.trim().length <= available;
      const budget = fitsWhole ? available : available - maxOverlap;
      for (const span of splitSectionProse(
        part,
        budget,
        fitsWhole ? null : section.headings[section.headings.length - 1],
        maxPrefixLength,
      )) {
        bodies.push({
          ...base,
          text: part.slice(span.start, span.end),
          isCode: false,
          opensSection: false,
          block,
          start: span.start,
          end: span.end,
          breakBefore: span.breakBefore,
        });
      }
    }

    // A body holding only the section's heading (before a code fence) is
    // dropped when the next body's heading prefix carries it in full. A heading
    // too long for that is kept, so its text is still embedded.
    const ownHeading = section.headings[section.headings.length - 1];
    const first = bodies[sectionStart];
    if (
      first &&
      !first.isCode &&
      bodies[sectionStart + 1]?.isCode &&
      first.text.trim() === ownHeading &&
      headingPrefix(section.headings, maxPrefixLength).includes(ownHeading)
    ) {
      bodies.splice(sectionStart, 1);
    }
    if (bodies.length > sectionStart) bodies[sectionStart].opensSection = true;
  }

  // 4. Absorb orphaned fragments
  const merged = mergeOrphanedChunks(bodies, maxChunkSize);
  const orphansMerged = bodies.length - merged.length;

  // 5 & 6. Add overlap to mid-paragraph cuts, then the heading
  const draftChunks = merged.map((body, i) => {
    let text = body.text;
    const prev = merged[i - 1];
    if (
      body.breakBefore === "inline" &&
      body.block &&
      prev?.block?.id === body.block.id
    ) {
      // Overlap never repeats the section's heading line(s)
      const prevOwnHeading = prev.headings[prev.headings.length - 1];
      const headingLineEnd =
        prev.opensSection && prevOwnHeading !== undefined
          ? leadingHeadingEnd(prev.text, prevOwnHeading)
          : 0;
      const from = overlapStart(
        body.block.text,
        Math.max(prev.start, Math.min(headingLineEnd, body.start)),
        body.start,
        body.maxOverlap,
      );
      text = body.block.text.slice(from, body.end);
    }

    const ownHeading = body.headings[body.headings.length - 1];
    const startsWithOwnHeading =
      body.opensSection &&
      ownHeading !== undefined &&
      leadingHeadingEnd(text, ownHeading) > 0;
    const prefix = startsWithOwnHeading
      ? ""
      : headingPrefix(body.headings, maxPrefixLength);

    return {
      text: `${prefix}${text}`,
      rawBody: text,
      headingPath: body.headingPath,
      headings: body.headings,
      astWrapped: body.astWrapped === true,
      hasOverlap:
        body.breakBefore === "inline" &&
        body.block !== undefined &&
        prev?.block?.id === body.block.id,
      ...(prefix ? { headingPrefixLength: prefix.length } : {}),
    };
  });

  // 7. Pack adjacent small chunks within `maxChunkSize` when they belong to the
  // same section (e.g. intro prose + its code fence) or are sibling sections
  // sharing the same parent prefix and heading level (e.g. short ### 2, ### 3,
  // ### 4 subsections). Drops redundant heading prefixes and preserves exact
  // source whitespace whenever both chunks are contiguous verbatim slices.
  const headingLevel = (h?: string) => h?.match(/^(#{1,6})\s/)?.[1].length ?? 0;
  interface PackMeta {
    headingPath: string | null;
    packParent: string | null;
    packLevel: number;
    astWrapped: boolean;
  }
  const makeMeta = (draft: (typeof draftChunks)[number]): PackMeta => ({
    headingPath: draft.headingPath,
    packParent:
      draft.headings.length > 0
        ? draft.headings.slice(0, -1).join(" > ")
        : null,
    packLevel:
      draft.headings.length > 0
        ? headingLevel(draft.headings[draft.headings.length - 1])
        : 0,
    astWrapped: draft.astWrapped,
  });
  const canPack = (a: PackMeta, b: (typeof draftChunks)[number]) => {
    if (a.astWrapped || b.astWrapped || b.hasOverlap) return false;
    if (a.headingPath !== null && a.headingPath === b.headingPath) return true;
    if (a.packParent === null || b.headings.length === 0) return false;
    const bParent = b.headings.slice(0, -1).join(" > ");
    return (
      a.packParent === bParent &&
      a.packLevel === headingLevel(b.headings[b.headings.length - 1])
    );
  };
  const mergedHeadingPath = (
    a: PackMeta,
    b: (typeof draftChunks)[number],
  ): string | null => {
    if (a.headingPath === b.headingPath) return a.headingPath;
    return a.packParent && a.packParent.length > 0 ? a.packParent : null;
  };

  const finalChunks: ChunkItem[] = [];
  const draftMeta = new WeakMap<ChunkItem, PackMeta>();
  let cursor = 0;
  let lastEnd = -1;
  for (const draft of draftChunks) {
    const start = draft.astWrapped
      ? -1
      : markdownText.indexOf(draft.rawBody, cursor);
    const prev = finalChunks[finalChunks.length - 1];
    const prevMeta = prev ? draftMeta.get(prev) : undefined;
    const gap =
      lastEnd >= 0 && start >= lastEnd
        ? markdownText.slice(lastEnd, start)
        : "";
    const contiguous = lastEnd >= 0 && start >= lastEnd && /^\s*$/.test(gap);
    if (
      prev &&
      prevMeta &&
      contiguous &&
      canPack(prevMeta, draft) &&
      prev.text.length + gap.length + draft.rawBody.length <= maxChunkSize
    ) {
      prev.text = `${prev.text}${gap}${draft.rawBody}`;
      prev.headingPath = mergedHeadingPath(prevMeta, draft);
      draftMeta.set(prev, {
        ...prevMeta,
        headingPath: prev.headingPath,
      });
      cursor = start + draft.rawBody.length;
      lastEnd = cursor;
      continue;
    }
    const item: ChunkItem = {
      text: draft.text,
      headingPath: draft.headingPath,
      ...(draft.headingPrefixLength
        ? { headingPrefixLength: draft.headingPrefixLength }
        : {}),
    };
    finalChunks.push(item);
    draftMeta.set(item, makeMeta(draft));
    if (start >= 0) {
      cursor = start + draft.rawBody.length;
      lastEnd = cursor;
    } else {
      lastEnd = -1;
    }
  }

  console.log(
    `[MarkdownSplitter] Assembled ${finalChunks.length} final chunk(s) across ${sections.length} header section(s)${orphansMerged > 0 ? ` (merged ${orphansMerged} orphaned fragment(s))` : ""}`,
  );
  return finalChunks;
}
