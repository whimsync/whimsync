# Whimsync AI (`@whimsync/ai`)

Shared Gemini client and text embedding helpers used by `apps/api` (query embeddings and `POST /v1/verify`), `apps/worker` (indexing embeddings and structured LLM inference), and `whimsync-evals`.

Kept separate from `@whimsync/core` (no provider SDK dependencies) and `@whimsync/retrieval` (so LLM inference and write-time indexing do not depend on retrieval).
