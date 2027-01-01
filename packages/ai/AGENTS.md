# Whimsync AI — Agent Coding Rules (`packages/ai`)

See [README.md](./README.md) for what lives here.

- **Dependencies:** Provider SDKs (`@google/genai`) and types from `@whimsync/core` — never import `@whimsync/db`, `@whimsync/retrieval`, or `apps/*`.
- **Pure Config Checks:** `assertEmbeddingConfig()` checks env vars without constructing or caching the `GoogleGenAI` client.
- **Old Paths:** `apps/worker/src/services/{aiClient,embeddingService,structuredInference}.ts` re-export this package for `whimsync-evals` and worker test mocks; keep them.
- **Embedding Format:** Queries and stored rows must use the same model and matching text format. Changing either means re-embedding all claims and chunks.
