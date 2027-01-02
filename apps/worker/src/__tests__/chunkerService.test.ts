import { describe, expect, it } from "bun:test";
import { chunkerEngine, type PositionedChunk } from "../chunking";

/**
 * The offset contract every route must keep: spans inside the source, start
 * offsets that never decrease, and exact spans that slice back to the text.
 */
function expectPositioned(source: string, chunks: PositionedChunk[]) {
  expect(chunks.length).toBeGreaterThan(0);
  let previousStart = 0;
  for (const chunk of chunks) {
    expect(chunk.chunkStartOffset).toBeGreaterThanOrEqual(previousStart);
    expect(chunk.chunkEndOffset).toBeGreaterThanOrEqual(chunk.chunkStartOffset);
    expect(chunk.chunkEndOffset).toBeLessThanOrEqual(source.length);
    if (!chunk.offsetsApproximate) {
      // The span covers the chunk body; a heading-path prefix (#75) is not in the source.
      expect(chunk.text).toEndWith(
        source.slice(chunk.chunkStartOffset, chunk.chunkEndOffset),
      );
    }
    previousStart = chunk.chunkStartOffset;
  }
}

const LEDGER_JSON = JSON.stringify({
  tenant: "org_12345",
  features: {
    vectorSearch: "Searches claims by embedding similarity. ".repeat(4),
    liveSync: "Streams new claims to connected clients. ".repeat(4),
  },
  tags: ["memory", "graph"],
});

const MEMORY_MANAGER_TS = `export class MemoryManager {
  private cache = new Map<string, string>();

  get(id: string): string | undefined {
    return this.cache.get(id);
  }

  set(id: string, value: string): void {
    this.cache.set(id, value);
  }
}

export function createManager(): MemoryManager {
  return new MemoryManager();
}
`;

const LEDGER_PROSE = [
  "The ledger stores every payment. Each entry is immutable once written. Corrections are new entries that reference the original.",
  "Audits replay the ledger from the start. A mismatch stops the audit.",
].join("\n\n");

describe("chunkerEngine.process", () => {
  it("splits Markdown by headers, keeps heading paths and code fences", async () => {
    const markdown = `# Sorting Algorithms Guide

Welcome to the algorithms guide.

## Quick Sort Implementation

Here is the quick sort in Python:

\`\`\`python
def quick_sort(arr):
    if len(arr) <= 1:
        return arr
    pivot = arr[len(arr) // 2]
    left = [x for x in arr if x < pivot]
    middle = [x for x in arr if x == pivot]
    right = [x for x in arr if x > pivot]
    return quick_sort(left) + middle + quick_sort(right)

if __name__ == "__main__":
    data = [34, 7, 23, 32, 5, 62]
    print(quick_sort(data))
\`\`\`

## Performance Considerations

Quick Sort has an average time complexity of O(n log n).
`;

    const chunks = await chunkerEngine.process(markdown, {
      fileExtension: ".md",
    });

    expect(chunks.length).toBe(2);
    const codeChunk = chunks.find((c) => c.text.includes("quick_sort"));
    expect(codeChunk?.text).toContain("## Quick Sort Implementation");
    expect(codeChunk?.text).toContain("Here is the quick sort in Python:");
    expect(codeChunk?.text).toContain("Performance Considerations");
    expect(codeChunk?.headingPath).toBe("# Sorting Algorithms Guide");
    expectPositioned(markdown, chunks);
  });

  it("splits a .json file into valid JSON chunks that cover every top-level key", async () => {
    const chunks = await chunkerEngine.process(LEDGER_JSON, {
      fileExtension: ".json",
      maxChunkSize: 300,
    });

    expect(chunks.length).toBeGreaterThan(1);
    const keys = new Set<string>();
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(300);
      expect(chunk.headingPath).toBeNull();
      for (const key of Object.keys(JSON.parse(chunk.text))) keys.add(key);
    }
    expect([...keys].sort()).toEqual(["features", "tags", "tenant"]);
    expectPositioned(LEDGER_JSON, chunks);
  });

  it("detects JSON without an extension and splits it the same way", async () => {
    const [byContent, byExtension] = await Promise.all([
      chunkerEngine.process(LEDGER_JSON, { maxChunkSize: 300 }),
      chunkerEngine.process(LEDGER_JSON, {
        fileExtension: ".json",
        maxChunkSize: 300,
      }),
    ]);
    expect(byContent).toEqual(byExtension);
  });

  it("splits extensionless code along AST boundaries with signature context", async () => {
    const chunks = await chunkerEngine.process(MEMORY_MANAGER_TS, {
      maxChunkSize: 200,
    });

    // The plain-text fallback would carry no code-chunk "Defines:" context
    expect(chunks.length).toBe(2);
    expect(chunks[0].text).toContain("Defines: class MemoryManager");
    expect(chunks[1].text).toContain("Defines: function createManager");
    expect(chunks.every((c) => c.headingPath === null)).toBe(true);
    expectPositioned(MEMORY_MANAGER_TS, chunks);
  });

  it("falls back to plain text on sentence boundaries with exact offsets", async () => {
    const chunks = await chunkerEngine.process(LEDGER_PROSE, {
      maxChunkSize: 120,
    });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.headingPath).toBeNull();
      expect(chunk.offsetsApproximate).toBe(false);
      expect(chunk.text).toMatch(/\.$/);
    }
    expect(chunks.at(-1)?.text).toBe(
      "Audits replay the ledger from the start. A mismatch stops the audit.",
    );
    expectPositioned(LEDGER_PROSE, chunks);
  });
});
