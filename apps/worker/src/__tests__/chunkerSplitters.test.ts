import { describe, expect, it } from "bun:test";
import {
  type ChunkItem,
  calculateChunkOffsets,
  headingPrefix,
  MarkdownHeaderSplitter,
  RecursiveJsonSplitter,
  splitJsonContent,
  splitMarkdownContent,
  splitPlainText,
  splitProse,
  splitPureCode,
} from "../chunking";

const PROSE = [
  "The synthesis of ketones via metal homoenolates has not yet been achieved (Scheme 1a).",
  "To address this challenge, we recently developed an efficient protocol for generating these compounds in water.",
  "The method was applied to a range of substrates and gave the products in good yield.",
].join(" ");

const OVERLAP_SENTENCES = [
  "The synthesis of ketones via metal homoenolates has not yet been achieved (Scheme 1a).",
  "To address this challenge, we developed an efficient protocol in water (Condition 2b).",
  "The method was applied to a range of substrates and gave the products in good yield.",
];
const OVERLAP_PROSE = OVERLAP_SENTENCES.join(" ");

describe("prose sentence boundaries", () => {
  it("keeps a sentence-ending period at the end of its own plain text chunk", async () => {
    const chunks = await splitPlainText(PROSE, 120, 0);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.text.endsWith("(Scheme 1a).")).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.text.startsWith(".")).toBe(false);
      expect(chunk.text).toBe(chunk.text.trim());
    }
  });

  it("keeps sentence boundaries intact with default non-zero chunk overlap", async () => {
    const chunks = await splitPlainText(OVERLAP_PROSE, 200);
    const withOffsets = calculateChunkOffsets(OVERLAP_PROSE, chunks);

    // Each sentence is its own chunk; the next one repeats the previous
    // sentence's end, starting at a word
    expect(chunks.length).toBe(3);
    expect(chunks[0]?.text).toBe(OVERLAP_SENTENCES[0]);
    for (const [i, chunk] of chunks.entries()) {
      expect(chunk.text.endsWith(OVERLAP_SENTENCES[i])).toBe(true);
    }
    expect(
      withOffsets.every((chunk) => chunk.offsetsApproximate !== true),
    ).toBe(true);
    for (const chunk of withOffsets) {
      expect(chunk.text.startsWith(".")).toBe(false);
      expect(chunk.text).toBe(chunk.text.trim());
      expect(
        OVERLAP_PROSE.slice(
          chunk.chunkStartOffset ?? 0,
          chunk.chunkEndOffset ?? 0,
        ),
      ).toBe(chunk.text);
    }
  });

  it("keeps it in a markdown prose section too", async () => {
    const markdown = `# Results\n\n${PROSE}`;
    const chunks = await splitMarkdownContent(markdown, 120);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text.startsWith(".")).toBe(false);
      expect(chunk.text).not.toContain(".  ");
    }
    expect(chunks.some((chunk) => chunk.text.endsWith("(Scheme 1a)."))).toBe(
      true,
    );
  });

  it("trims prose and keeps sentence periods around markdown code fences", async () => {
    const markdown = [
      "# Results",
      "",
      PROSE,
      "",
      "```typescript",
      "export function summarizeResult(score: number): number {",
      "  return score * 2;",
      "}",
      "```",
      "",
      PROSE,
    ].join("\n");
    const chunks = await splitMarkdownContent(markdown, 120);

    expect(
      chunks.some(
        (chunk) =>
          body(chunk).startsWith("```typescript") &&
          chunk.text.includes("summarizeResult"),
      ),
    ).toBe(true);
    expect(
      chunks.filter((chunk) => chunk.text.endsWith("(Scheme 1a).")).length,
    ).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.text.startsWith(".")).toBe(false);
      expect(chunk.text).not.toContain(".  ");
      expect(chunk.text).toBe(chunk.text.trim());
    }
  });

  it("splits a long punctuation run without quadratic backtracking", () => {
    const text = ".".repeat(100_000);
    const started = performance.now();
    const spans = splitProse(text, 1000);
    // Quadratic matching took seconds at 40,000 characters
    expect(performance.now() - started).toBeLessThan(1000);
    expect(spans).toHaveLength(100);
    expect(spans.every((s) => s.end - s.start === 1000)).toBe(true);
  });

  it("does not end a sentence at a period before extra spaces and a digit", () => {
    // Cutting after "fig." would leave a 32-character span within budget
    const text = "A long intro sentence about fig.  3 and more details here.";
    const pieces = splitProse(text, 40).map((s) => text.slice(s.start, s.end));
    expect(pieces.some((p) => p.endsWith("fig."))).toBe(false);
    expect(pieces.some((p) => p.includes("fig.  3"))).toBe(true);
  });

  it("keeps every chunk verbatim in the source so offsets stay exact", async () => {
    const chunks = await splitPlainText(PROSE, 120, 0);
    const withOffsets = calculateChunkOffsets(PROSE, chunks);

    expect(
      withOffsets.every((chunk) => chunk.offsetsApproximate !== true),
    ).toBe(true);
    for (const chunk of withOffsets) {
      expect(
        PROSE.slice(chunk.chunkStartOffset ?? 0, chunk.chunkEndOffset ?? 0),
      ).toBe(chunk.text);
    }
  });
});

/** `count` numbered sentences, each about 60 characters. */
const sentences = (count: number, word: string) =>
  Array.from(
    { length: count },
    (_, i) =>
      `${word} sentence ${i} describes the system in detail (fig. ${i}a).`,
  ).join(" ");

const body = (chunk: ChunkItem) =>
  chunk.text.slice(chunk.headingPrefixLength ?? 0);

/** Characters a chunk repeats from the end of the chunk before it. */
const overlapLength = (source: string, prev: ChunkItem, cur: ChunkItem) => {
  const prevEnd = source.indexOf(body(prev)) + body(prev).length;
  return Math.max(0, prevEnd - source.indexOf(body(cur)));
};

describe("MarkdownHeaderSplitter", () => {
  const splitter = new MarkdownHeaderSplitter();

  it("should split markdown by headers and preserve hierarchy in headingPath", () => {
    const md = `# System Architecture

High-level overview.

## Storage Services

Details about storage.

### PostgreSQL Hot Tier

Claims and entities table.

## Worker Pipeline

BullMQ consumers and ingestion.`;

    const sections = splitter.splitText(md);

    expect(sections.length).toBe(4);
    expect(sections[0].headingPath).toBe("# System Architecture");
    expect(sections[0].content).toContain("High-level overview.");

    expect(sections[1].headingPath).toBe(
      "# System Architecture > ## Storage Services",
    );
    expect(sections[1].content).toContain("Details about storage.");

    expect(sections[2].headingPath).toBe(
      "# System Architecture > ## Storage Services > ### PostgreSQL Hot Tier",
    );

    // Sibling H2 should pop previous H2 and H3
    expect(sections[3].headingPath).toBe(
      "# System Architecture > ## Worker Pipeline",
    );
  });

  it("should ignore # comments inside code blocks", () => {
    const md = `# Python Docs

Code snippet:

\`\`\`python
# This is a comment
def test():
    # Another comment
    return True
\`\`\`

## Next Part
Prose content.`;

    const sections = splitter.splitText(md);

    expect(sections.length).toBe(2);
    expect(sections[0].headingPath).toBe("# Python Docs");
    expect(sections[0].content).toContain("# This is a comment");
    expect(sections[1].headingPath).toBe("# Python Docs > ## Next Part");
  });
});

describe("RecursiveJsonSplitter", () => {
  const splitter = new RecursiveJsonSplitter(300);

  it("should return small JSON without splitting", () => {
    const data = { id: 1, name: "Whimsync", active: true };
    const chunks = splitter.splitJson(data);

    expect(chunks.length).toBe(1);
    const parsed = JSON.parse(chunks[0]);
    expect(parsed.name).toBe("Whimsync");
  });

  it("should recursively split large nested objects while retaining parent context", () => {
    const data = {
      tenantId: "org_12345",
      config: {
        theme: "dark",
        features: {
          enableVectorSearch: true,
          enableLiveSync: true,
          maxTokensPerClaim: 4096,
          allowedOrigins: [
            "https://app.whimsync.io",
            "https://api.whimsync.io",
          ],
        },
      },
      metadata: {
        description:
          "This is a long description designed to push the serialized character count well beyond the 300 character maximum limit for our recursive JSON splitter test.",
        tags: ["memory", "agentic", "cognitive", "postgres", "vector"],
      },
    };

    const chunks = splitter.splitJson(data);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunkStr of chunks) {
      const parsed = JSON.parse(chunkStr);
      expect(typeof parsed).toBe("object");
      expect(chunkStr.length).toBeLessThanOrEqual(500);
    }
  });
});

describe("AST Code Splitter & Markdown Rehydration", () => {
  it("should split pure code using code-chunk AST", async () => {
    const tsCode = `export class MemoryManager {
  private cache = new Map<string, any>();

  async getMemory(id: string): Promise<any> {
    if (this.cache.has(id)) {
      return this.cache.get(id);
    }
    return null;
  }

  async saveMemory(id: string, value: any): Promise<void> {
    this.cache.set(id, value);
  }
}
`;
    const chunks = await splitPureCode(tsCode, "typescript", 600);
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    expect(chunks[0].text).toContain("MemoryManager");
  });

  it("should split markdown with embedded code fences and rehydrate code-chunk AST", async () => {
    const md = `# Overview

Here is our primary service:

\`\`\`typescript
export class DataService {
  async fetchData(id: string): Promise<string> {
    return "data_" + id;
  }
}
\`\`\`

## Summary
Done!`;

    const chunks = await splitMarkdownContent(md, 600);
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const hasCodeChunk = chunks.some(
      (c) => c.text.includes("DataService") && c.text.includes("fetchData"),
    );
    expect(hasCodeChunk).toBe(true);
  });

  it("should split CRLF (Windows \\r\\n) markdown documents into hierarchical sections", () => {
    const crlfMd =
      "# Project Chimera\r\n\r\nIntro text\r\n\r\n## 1. Background\r\n\r\nBackground details\r\n\r\n### 1.1 Scope\r\n\r\nScope details\r\n\r\n## 2. Roadmap\r\n\r\nRoadmap details";
    const splitter = new MarkdownHeaderSplitter();
    const sections = splitter.splitText(crlfMd);

    expect(sections.length).toBe(4);
    expect(sections[0].headingPath).toBe("# Project Chimera");
    expect(sections[1].headingPath).toBe(
      "# Project Chimera > ## 1. Background",
    );
    expect(sections[2].headingPath).toBe(
      "# Project Chimera > ## 1. Background > ### 1.1 Scope",
    );
    expect(sections[3].headingPath).toBe("# Project Chimera > ## 2. Roadmap");
  });
});

describe("Conditional overlap", () => {
  it("marks blank-line splits as paragraph breaks and others as inline", () => {
    const text = `${sentences(3, "One")}\n\n${sentences(8, "Two")}`;
    const spans = splitProse(text, 250);
    expect(spans[0].breakBefore).toBeNull();
    expect(spans[1].breakBefore).toBe("paragraph");
    expect(spans.slice(2).every((s) => s.breakBefore === "inline")).toBe(true);
  });

  it("plain text: no overlap after a blank line, 100–200 chars mid-paragraph", async () => {
    const source = `${sentences(30, "First")}\n\n${sentences(30, "Second")}`;
    const chunks = await splitPlainText(source, 800);
    expect(chunks.length).toBeGreaterThan(3);

    const secondStarts = chunks.findIndex((c) => c.text.startsWith("Second"));
    expect(
      overlapLength(source, chunks[secondStarts - 1], chunks[secondStarts]),
    ).toBe(0);

    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].text.length).toBeLessThanOrEqual(800);
      if (i === secondStarts) continue;
      const overlap = overlapLength(source, chunks[i - 1], chunks[i]);
      expect(overlap).toBeGreaterThanOrEqual(100);
      expect(overlap).toBeLessThanOrEqual(200);
      // Starts at a sentence start
      expect(chunks[i].text).toMatch(/^(First|Second) sentence/);
    }
  });

  it("JSON and code that fall back to plain text get no overlap", async () => {
    const prose = sentences(30, "Fallback");
    const invalidJson = `{ ${prose}`;
    // Guard: with overlap allowed, this text would get it
    expect(await splitPlainText(prose, 600)).not.toEqual(
      await splitPlainText(prose, 600, 0),
    );

    expect(await splitJsonContent(invalidJson, 600)).toEqual(
      await splitPlainText(invalidJson, 600, 0),
    );
    // code-chunk has no grammar for COBOL, so the AST split throws
    expect(await splitPureCode(prose, "cobol", 600)).toEqual(
      await splitPlainText(prose, 600, 0),
    );
  });

  it("Markdown: overlap only within a paragraph, never across headings or code", async () => {
    const source = [
      "# Doc",
      "",
      sentences(25, "Long"),
      "",
      "## Next",
      "",
      "Opening line of the next section.",
      "",
      "```python",
      "def handler(event):",
      "    return event",
      "```",
      "",
      sentences(2, "After"),
    ].join("\n");
    const chunks = await splitMarkdownContent(source, 600);

    const longChunks = chunks.filter((c) => body(c).startsWith("Long"));
    expect(longChunks.length).toBeGreaterThan(1);
    for (let i = 1; i < longChunks.length; i++) {
      const overlap = overlapLength(source, longChunks[i - 1], longChunks[i]);
      expect(overlap).toBeGreaterThanOrEqual(100);
      expect(overlap).toBeLessThanOrEqual(200);
    }

    const nextSection = chunks.find((c) => body(c).startsWith("## Next"));
    expect(body(nextSection as ChunkItem)).not.toContain("Long sentence");
    // Short prose + code in the same section pack cleanly without repeating text.
    expect(body(nextSection as ChunkItem)).toContain("```python");
    expect(body(nextSection as ChunkItem)).toContain("After sentence 0");
    expect(
      chunks.filter((c) => c.text.includes("After sentence 0")),
    ).toHaveLength(1);
  });

  it("overlap comes from the previous body, not its heading prefix", async () => {
    const chunks = await splitMarkdownContent(
      `# Doc\n\n## Part\n\n${sentences(30, "Text")}`,
      500,
    );
    expect(chunks.length).toBeGreaterThan(2);
    const part = chunks.filter((c) => c.headingPath === "# Doc > ## Part");
    expect(part.length).toBeGreaterThan(2);
    // The opening chunk merges the contiguous ancestor heading; continuations
    // only prepend the innermost heading prefix.
    expect(part[0].text.startsWith("# Doc\n\n## Part\n\n")).toBe(true);
    for (const chunk of part.slice(1)) {
      expect(chunk.text).not.toContain("# Doc");
    }
    for (const chunk of part) {
      expect(chunk.text.split("## Part").length - 1).toBe(1);
    }
  });

  it("overlap never repeats the section's heading line", async () => {
    // Small chunks: the first chunk of the section is shorter than the overlap
    const source = `## Short heading\n\n${sentences(12, "Body")}`;
    const chunks = await splitMarkdownContent(source, 240);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks.slice(1)) {
      expect(body(chunk)).not.toContain("## Short heading");
    }
  });
});

describe("Heading prefix in Markdown chunks", () => {
  const source = [
    "# Guide",
    "",
    "Intro.",
    "",
    "## Install",
    "",
    sentences(25, "Install"),
  ].join("\n");

  it("prepends only the innermost heading, without repeating the section's own heading", async () => {
    const chunks = await splitMarkdownContent(source, 600);
    const install = chunks.filter(
      (c) => c.headingPath === "# Guide > ## Install",
    );
    expect(install.length).toBeGreaterThan(1);

    // The first chunk already starts with "## Install"
    expect(install[0].text.startsWith("## Install\n\n")).toBe(true);
    expect(install[0].headingPrefixLength).toBeUndefined();
    expect(install[0].text.split("## Install").length - 1).toBe(1);
    for (const chunk of install.slice(1)) {
      expect(chunk.text.startsWith("## Install\n\n")).toBe(true);
      expect(chunk.headingPrefixLength).toBe("## Install\n\n".length);
    }
    for (const chunk of install) expect(chunk.text).not.toContain("# Guide");
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(600);
    }
  });

  it("caps a long heading at a quarter of the chunk size, and ignores its parents", async () => {
    const headings = Array.from(
      { length: 6 },
      (_, i) =>
        `${"#".repeat(i + 1)} Level ${i + 1} heading with a long descriptive title`,
    );
    expect(headingPrefix(headings, 150)).toBe(`${headings[5]}\n\n`);
    const truncated = headingPrefix(headings, 30);
    expect(truncated.length).toBeLessThanOrEqual(30);
    expect(truncated).toMatch(/^###### Level 6 .*…\n\n$/);
    expect(headingPrefix(headings, 3)).toBe("");
    expect(headingPrefix([], 150)).toBe("");

    const chunks = await splitMarkdownContent(
      `${headings.join("\n\n")}\n\n${sentences(20, "Deep")}`,
      600,
    );
    for (const chunk of chunks) {
      expect(chunk.headingPrefixLength ?? 0).toBeLessThanOrEqual(150);
      expect(chunk.text.length).toBeLessThanOrEqual(600);
    }
  });

  it("leaves JSON, code and plain-text chunks without a heading prefix", async () => {
    const json = await splitJsonContent('{"a": 1, "b": [1, 2, 3]}', 600);
    const code = await splitPureCode(
      "export const answer = 42;\n",
      "typescript",
      600,
    );
    const plain = await splitPlainText(sentences(3, "Plain"), 600);
    for (const chunk of [...json, ...code, ...plain]) {
      expect(chunk.headingPath ?? null).toBeNull();
      expect(chunk.headingPrefixLength).toBeUndefined();
    }
  });

  it("gets exact offsets for chunks with a heading prefix and overlap", async () => {
    const chunks = calculateChunkOffsets(
      source,
      await splitMarkdownContent(source, 600),
    );
    let lastStart = -1;
    for (const chunk of chunks) {
      expect(chunk.offsetsApproximate).toBe(false);
      expect(
        source.slice(chunk.chunkStartOffset ?? -1, chunk.chunkEndOffset ?? -1),
      ).toBe(body(chunk));
      expect(chunk.chunkStartOffset as number).toBeGreaterThan(lastStart);
      lastStart = chunk.chunkStartOffset as number;
    }
  });
});

describe("Orphan merging", () => {
  it("merges a tiny tail into the previous chunk verbatim", async () => {
    // Two ~280-char paragraphs and a short tail, split at blank lines
    const source = [
      "# Doc",
      "",
      sentences(4, "Para one"),
      "",
      sentences(4, "Para two"),
      "",
      "Tail note.",
    ].join("\n");
    const chunks = calculateChunkOffsets(
      source,
      await splitMarkdownContent(source, 400),
    );
    const tail = chunks.find((c) => body(c).includes("Tail note."));
    expect(body(tail as ChunkItem).length).toBeGreaterThan(100);
    expect(tail?.offsetsApproximate).toBe(false);
    expect(chunks.filter((c) => body(c) === "Tail note.")).toHaveLength(0);
  });
});

describe("Size limits and section boundaries", () => {
  it("merges an ancestor heading into the first child chunk and leaves continuation chunks clean", async () => {
    const parent = `# ${"Parent heading words ".repeat(2).trim()}`;
    const source = `${parent}\n\n### Child\n\n${sentences(10, "Child")}`;
    for (const size of [160, 200, 240, 300]) {
      const chunks = await splitMarkdownContent(source, size);
      const child = chunks.filter((c) => c.headingPath?.endsWith("### Child"));
      expect(child[0].text.startsWith(`${parent}\n\n### Child`)).toBe(true);
      // Merged orphans may reach 1.5×; nothing goes past it
      for (const chunk of child) {
        expect(chunk.text.length).toBeLessThanOrEqual(Math.floor(size * 1.5));
        expect(chunk.headingPath).toBe(`${parent} > ### Child`);
      }
      for (const chunk of child.slice(1)) {
        expect(chunk.text).not.toContain(parent);
      }
    }
  });

  it("budgets the whole gap between a heading and its body", async () => {
    const source = `# Title\n${"\n".repeat(2000)}A short body paragraph.`;
    const chunks = await splitMarkdownContent(source);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1200);
    }
    expect(chunks.some((c) => c.text.endsWith("A short body paragraph."))).toBe(
      true,
    );
  });

  it("keeps a section's heading line with the text after it", async () => {
    const source = `# Guide\n\n## Install\n\n${sentences(60, "Install")}`;
    const chunks = await splitMarkdownContent(source);
    const install = chunks.filter((c) => c.headingPath?.endsWith("## Install"));
    expect(
      body(install[0]).startsWith(
        "# Guide\n\n## Install\n\nInstall sentence 0",
      ),
    ).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1200);
    }
  });

  it("plain-text chunks start at word boundaries for every chunk size", async () => {
    const source = Array.from(
      { length: 120 },
      (_, i) => `epsilon alpha${i} delta lambda${i}`,
    ).join(" ");
    for (const size of [120, 160, 240, 400, 800]) {
      const chunks = calculateChunkOffsets(
        source,
        await splitPlainText(source, size),
      );
      for (const chunk of chunks) {
        const start = chunk.chunkStartOffset as number;
        expect(start === 0 || /\s/.test(source[start - 1])).toBe(true);
        expect(chunk.text.length).toBeLessThanOrEqual(size);
      }
    }
  });

  it("drops a heading-only body before a code fence", async () => {
    const source = [
      "# Guide",
      "",
      "Intro text for the guide.",
      "",
      "## Install",
      "",
      "```python",
      "def install():",
      "    return True",
      "```",
    ].join("\n");
    const chunks = await splitMarkdownContent(source, 600);
    expect(chunks.some((c) => body(c).trim() === "## Install")).toBe(false);
    const code = chunks.find((c) => c.text.includes("def install"));
    expect(code?.text.startsWith("## Install\n\n```python")).toBe(true);
    expect(code?.headingPath).toBe("# Guide > ## Install");
  });

  it("keeps a heading before a code fence when the prefix would truncate it", async () => {
    const heading = `# ${"word ".repeat(78)}UNIQUETAIL`;
    const chunks = await splitMarkdownContent(
      `${heading}\n\n\`\`\`ts\nconst a = 1;\n\`\`\``,
    );
    expect(chunks.some((c) => c.text.includes("UNIQUETAIL"))).toBe(true);
  });

  it("adds no overlap across a blank line with Windows line endings", async () => {
    const first = "Alpha sentence here. ".repeat(45).trim();
    const second = "Bravo sentence here. ".repeat(45).trim();
    const chunks = await splitPlainText(`${first}\r\n\r\n${second}`, 1200);
    expect(chunks.map((c) => c.text)).toEqual([first, second]);
  });

  it("packs short sibling sections with the same heading within maxChunkSize", async () => {
    const source =
      "# Doc\n\n## Notes\n\nFirst note.\n\n## Notes\n\nSecond note.";
    const chunks = calculateChunkOffsets(
      source,
      await splitMarkdownContent(source, 600),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0].headingPath).toBe("# Doc > ## Notes");
    expect(chunks[0].text).toBe(source);
    expect(chunks[0].offsetsApproximate).toBe(false);
  });

  it("merges ancestor headings into chunk 0 while skipping empty siblings and trailing headings", async () => {
    const source = [
      "### Parent Section",
      "",
      "#### Child One",
      "First subsection body text.",
      "",
      "### Empty Sibling",
      "",
      "### Final Section",
      "Final body text.",
      "",
      "### Trailing Empty Heading",
    ].join("\n");
    const chunks = calculateChunkOffsets(
      source,
      await splitMarkdownContent(source, 600),
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0].headingPath).toBe("### Parent Section > #### Child One");
    expect(chunks[0].text).toBe(
      "### Parent Section\n\n#### Child One\nFirst subsection body text.",
    );
    expect(chunks[1].headingPath).toBe("### Final Section");
    expect(chunks[1].text).toBe("### Final Section\nFinal body text.");
    for (const chunk of chunks) {
      expect(chunk.offsetsApproximate).toBe(false);
      expect(
        source.slice(chunk.chunkStartOffset ?? -1, chunk.chunkEndOffset ?? -1),
      ).toBe(body(chunk));
    }
  });

  it("packs compact # Project Apollo sections together and keeps headingPath when split", async () => {
    const compact = [
      "# Project Apollo",
      "## Status",
      "Launch on June 1.",
      "## Budget",
      "$50k remaining.",
    ].join("\n");
    const compactChunks = calculateChunkOffsets(
      compact,
      await splitMarkdownContent(compact, 600),
    );
    expect(compactChunks).toHaveLength(1);
    expect(compactChunks[0].text).toBe(compact);
    expect(compactChunks[0].headingPath).toBe("# Project Apollo");
    expect(compactChunks[0].offsetsApproximate).toBe(false);

    const large = [
      "# Project Apollo",
      "## Status",
      sentences(8, "Status"),
      "## Budget",
      sentences(8, "Budget"),
    ].join("\n");
    const largeChunks = calculateChunkOffsets(
      large,
      await splitMarkdownContent(large, 600),
    );
    expect(largeChunks.length).toBeGreaterThanOrEqual(2);
    expect(largeChunks[0].text).toContain("# Project Apollo");
    expect(largeChunks[0].text).toContain("## Status");
    const budget = largeChunks.find((c) => c.text.includes("## Budget"));
    expect(budget?.headingPath).toBe("# Project Apollo > ## Budget");
    for (const chunk of largeChunks) {
      expect(chunk.offsetsApproximate).toBe(false);
      expect(
        large.slice(chunk.chunkStartOffset ?? -1, chunk.chunkEndOffset ?? -1),
      ).toBe(body(chunk));
    }
  });

  it("packs same-section intro prose with its code fence and packs short sibling ### sections", async () => {
    const source = [
      "### 2. Improving `autocomplete.js`",
      "",
      "To handle the \"TypeError: Cannot read property 'name' of undefined\" error, add null checks:",
      "",
      "```javascript",
      "async function fetchAutocompleteResults(inputValue) {",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal JS snippet under test
      "  const res = await fetch(`/geo?q=${inputValue}`);",
      "  return (await res.json()).filter(Boolean);",
      "}",
      "```",
      "",
      "### 3. Responsive Layout",
      "",
      "Ensure media queries target mobile screens:",
      "",
      "```css",
      "@media (max-width: 767px) { body { font-size: 14px; } }",
      "```",
      "",
      "### 4. Alternatives",
      "",
      "Consider pagination or infinite scrolling for large result sets.",
    ].join("\n");
    const chunks = calculateChunkOffsets(
      source,
      await splitMarkdownContent(source, 1200),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe(source);
    expect(chunks[0].text).not.toContain("# snippet.javascript");
    expect(chunks[0].offsetsApproximate).toBe(false);
    expect(chunks[0].text.split("### 2. Improving").length - 1).toBe(1);
  });

  it("skips AST parsing for unsupported fence languages like mermaid even when oversized (#161)", async () => {
    const mermaid = `\`\`\`mermaid\nflowchart TD\n${Array.from(
      { length: 40 },
      (_, i) => `  N${i}["Step ${i}"] --> N${i + 1}["Step ${i + 1}"]`,
    ).join("\n")}\n\`\`\``;
    const source = `# Architecture\n\n${mermaid}`;
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    };
    try {
      const chunks = await splitMarkdownContent(source, 400);
      expect(chunks.some((c) => c.text.includes("```mermaid"))).toBe(true);
      expect(warns.some((w) => w.includes("AST failed"))).toBe(false);
    } finally {
      console.warn = origWarn;
    }
  });

  it("uses code-chunk AST splitting when a supported code fence exceeds maxChunkSize", async () => {
    const js = [
      "export function alpha(x) {",
      ...Array.from({ length: 12 }, (_, i) => `  const a${i} = x + ${i};`),
      "  return a0;",
      "}",
      "",
      "export function beta(y) {",
      ...Array.from({ length: 12 }, (_, i) => `  const b${i} = y * ${i};`),
      "  return b0;",
      "}",
    ].join("\n");
    const chunks = await splitMarkdownContent(
      `# Helpers\n\n\`\`\`javascript\n${js}\n\`\`\``,
      350,
    );
    expect(
      chunks.filter((c) => c.text.includes("```javascript")).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("keeps headings when a document has no body text at all", async () => {
    const chunks = await splitMarkdownContent("# Only A Heading", 600);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("# Only A Heading");
  });
});
