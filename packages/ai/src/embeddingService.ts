import { getAiClient } from "./aiClient";

/** Keep this setting identical across the indexing workers and search API. */
export function formatEmbeddingInput(
  text: string,
  role: "query" | "document",
  format = process.env.EMBEDDING_FORMAT ?? "raw",
) {
  if (format === "raw") return text;
  if (format !== "retrieval")
    throw Error("Invalid EMBEDDING_FORMAT. Expected raw or retrieval.");
  return (
    (role === "query"
      ? "task: search result | query: "
      : "title: none | text: ") + text
  );
}

/** Texts per embedContent request (Gemini accepts up to 100). */
const EMBED_BATCH_SIZE = 100;

/**
 * One Content per text. A bare string array is sent as a single multimodal
 * input by newer models (gemini-embedding-2), which then return one vector.
 */
async function executeEmbedContent(texts: string[], abortSignal?: AbortSignal) {
  const ai = getAiClient();
  return ai.models.embedContent({
    model: process.env.EMBEDDING_MODEL as string,
    contents: texts.map((text) => ({ role: "user", parts: [{ text }] })),
    config: {
      outputDimensionality: 768,
      abortSignal,
    },
  });
}

/** Fails when the embedding client is not configured, for checks at startup. */
export function assertEmbeddingConfig(): void {
  formatEmbeddingInput("", "query");
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY environment variable is missing.");
  }
  if (!process.env.EMBEDDING_MODEL) {
    throw new Error("EMBEDDING_MODEL environment variable is missing.");
  }
}

export async function generateTextEmbedding(
  text: string,
  options: { abortSignal?: AbortSignal } = {},
): Promise<number[]> {
  const response = await executeEmbedContent(
    [formatEmbeddingInput(text, "query")],
    options.abortSignal,
  );

  // @ts-expect-error Compatibility with different versions of @google/genai EmbedContentResponse
  const values = response.embedding?.values || response.embeddings?.[0]?.values;
  if (!values) {
    throw new Error("Failed to generate embedding vector from Gemini API.");
  }
  return values;
}

/** Embeds texts in order, up to EMBED_BATCH_SIZE per request. */
export async function generateTextEmbeddingsBatch(
  texts: string[],
  options: { abortSignal?: AbortSignal } = {},
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
    const response = await executeEmbedContent(
      batch.map((t) => formatEmbeddingInput(t, "document")),
      options.abortSignal,
    );
    const vectors = response.embeddings?.map((e) => e.values) ?? [];
    if (
      vectors.length !== batch.length ||
      vectors.some((v) => !v || v.length === 0)
    ) {
      throw new Error(
        `Embedding batch returned ${vectors.length} vectors for ${batch.length} texts.`,
      );
    }
    out.push(...(vectors as number[][]));
  }
  return out;
}
