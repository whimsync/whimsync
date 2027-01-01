import {
  generateTextEmbedding,
  generateTextEmbeddingsBatch,
} from "@whimsync/ai";

const EMBEDDING_TIMEOUT_MS = 5000;

// A request waits for these, so they give up after a few seconds
const timeout = () => ({
  abortSignal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
});

/** Embeds a text to search with. */
export const embedQueryWithTimeout = (text: string): Promise<number[]> =>
  generateTextEmbedding(text, timeout());

/** Embeds a text to store, as the worker does for the memories it writes. */
export async function embedDocumentWithTimeout(
  text: string,
): Promise<number[]> {
  const [embedding] = await generateTextEmbeddingsBatch([text], timeout());
  return embedding;
}
