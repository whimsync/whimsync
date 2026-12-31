import { expect, test } from "bun:test";
import { formatEmbeddingInput } from "./embeddingService";

test("retrieval formatting is opt-in and pairs document and query inputs", () => {
  expect(formatEmbeddingInput("a", "document", "raw")).toBe("a");
  expect(formatEmbeddingInput("a", "query", "raw")).toBe("a");
  expect(formatEmbeddingInput("a", "query", "retrieval")).toBe(
    "task: search result | query: a",
  );
  expect(formatEmbeddingInput("a", "document", "retrieval")).toBe(
    "title: none | text: a",
  );
  expect(() => formatEmbeddingInput("a", "query", "invalid")).toThrow();
});
