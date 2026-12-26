import type { DreamChunk } from "./noiseGate";

export type MatchMethod =
  | "exact"
  | "whitespaceNormalized"
  | "markdownNormalized";
interface View {
  text: string;
  offsets: number[];
}

// Remove presentation delimiters only. Never fold words, digits, case or signs.
// JS string indices here and in the chunker are UTF-16 code units.
function view(raw: string, markdown: boolean): View {
  const offsets: number[] = [];
  let text = "";
  const hidden = new Uint8Array(raw.length);
  if (markdown) {
    const hide = (start: number, end: number) => hidden.fill(1, start, end);
    for (const m of raw.matchAll(/<\/?(?:sup|sub|strong|em|b|i|u|mark)>/gi))
      hide(m.index, m.index + m[0].length);
    for (const m of raw.matchAll(
      /(?<![\\\p{L}\p{N}])(\*\*|__|\*|_)(?=\S)([^\r\n]+?)(?<=\S)\1(?![\p{L}\p{N}])/gu,
    )) {
      const end = m.index + m[0].length;
      hide(m.index, m.index + m[1].length);
      hide(end - m[1].length, end);
    }
    for (const m of raw.matchAll(
      /\[(\[[^\]\n]+\]|[^\]\n]+)\]\((?:https?:\/\/|mailto:)[^()\s]+\)/g,
    )) {
      hide(m.index, m.index + 1);
      hide(m.index + 1 + m[1].length, m.index + m[0].length);
    }
    for (const m of raw.matchAll(/^[ \t]*(?:#{1,6}|[-+*•])[ \t]+/gm))
      hide(m.index, m.index + m[0].length);
  }
  for (let i = 0; i < raw.length; i++) {
    if (hidden[i]) continue;
    const ch = raw.charAt(i);
    const space = /\s/.test(ch);
    if (markdown && /[.,;:!?]/.test(ch) && text.endsWith(" ")) {
      text = text.slice(0, -1);
      offsets.pop();
    }
    if (space && text.endsWith(" ")) continue;
    text += space ? " " : ch;
    offsets.push(i);
  }
  return { text, offsets };
}

export function evidenceMatcher(chunks: DreamChunk[]) {
  const views = new Map<DreamChunk, Map<MatchMethod, View>>();
  const byIndex = new Map(chunks.map((c) => [c.index, c]));
  return (index: number, excerpt: string) => {
    if (!excerpt.trim()) return null;
    const declared = byIndex.get(index);
    for (const method of [
      "exact",
      "whitespaceNormalized",
      "markdownNormalized",
    ] as const) {
      const markdown = method === "markdownNormalized";
      // Never discard a destination supplied by the model to force a link match.
      if (markdown && /\]\((?:https?:\/\/|mailto:)/i.test(excerpt)) continue;
      const needle =
        method === "exact" ? excerpt : view(excerpt, markdown).text.trim();
      if (!needle) continue;
      for (const candidates of [
        declared ? [declared] : [],
        chunks.filter((c) => c !== declared),
      ]) {
        let hit:
          | {
              chunk: DreamChunk;
              start: number;
              end: number;
              method: MatchMethod;
            }
          | undefined;
        for (const chunk of candidates) {
          let normalized: View | undefined;
          if (method !== "exact") {
            if (markdown && chunk.context?.contentType === "source_code")
              continue;
            const cache = views.get(chunk) ?? new Map<MatchMethod, View>();
            normalized = cache.get(method) ?? view(chunk.text, markdown);
            cache.set(method, normalized);
            views.set(chunk, cache);
          }
          const haystack = normalized?.text ?? chunk.text;
          const pos = haystack.indexOf(needle);
          if (pos < 0) continue;
          if (hit || haystack.indexOf(needle, pos + 1) >= 0) return null;
          const last = pos + needle.length - 1;
          const start = normalized?.offsets[pos] ?? pos;
          const end = (normalized?.offsets[last] ?? last) + 1;
          hit = { chunk, start, end, method };
        }
        if (hit) return hit;
      }
    }
    return null;
  };
}
