# Whimsync Retrieval (`@whimsync/retrieval`)

Hybrid search over memory claims and chunks. Used by `apps/api` (memory search), `apps/worker` (prior-claim retrieval) and `whimsync-evals`. The Gemini client and embedding helpers live in [`@whimsync/ai`](../ai/README.md).

## How search works

`searchMemories(params, embedQuery)` in [`src/search.ts`](src/search.ts):

1. **Prepare:** `searchQueryText()` turns the query into BM25 terms, and `embedQuery` is invoked (callers supply the timeout).
2. **Search:** four searches run in parallel, vector (HNSW) and BM25 (ParadeDB) over both claims and chunks, 50 rows each.
3. **Rank** the union by the requested method, reusing vector distances and scoring missing keyword-hit distances in batches.
4. **Load:** rows are loaded in descending score groups (keeping full tie groups together) until `limit` survive filtering, reusing distances already computed by vector search, dropping outdated chunks, ordering equal scores by similarity and then claims before chunks, and cutting to `limit`.

If the embedding fails, only BM25 runs and the response has `degraded: true`. With no keywords either, it throws `SearchUnavailableError`.

## Query options

The search API defaults to 20 primary results. The request must include the workspace slug and query. Choose the ranking via `ranking`.

- `hybrid` adds up to 0.03 to cosine similarity for a BM25 hit. The bonus is 0.3 divided by (10 + zero-based rank within its type).
- `cosine` orders the same eligible union by similarity.
- `rrf` keeps the original reciprocal rank fusion. It also resolves exact score ties and supplies the fallback when embedding fails.

The default allocation is pooled. For separate quotas pass `allocation: {claims: 10, chunks: 10}`. Both counts must sum to the limit. Results are grouped claims first and unused slots remain empty. There is no external model reranker enabled.

Use `filters.includeExpired` to include expired and overdue claims with a temporal label. Archived expired claims rely on vector recall. Superseded, retracted and pending claims stay excluded. The chunk evidence gate remains in force.

Set `relatedLimit` to 1–10 to attach a bounded number of additional unique claims across the entire response. Zero or omitted disables expansion. Relationships are one-hop direct memory edges or claims citing a returned chunk. Each attachment identifies direction relative to the parent, source, time and effective status. The same workspace, source, metadata and expiry restrictions apply. Expansion does not recursively load other results.

For newly indexed stores only, `EMBEDDING_FORMAT=retrieval` selects paired query and document prefixes. Existing installations default to raw text. Keep API and workers aligned and fully re-embed both claim and chunk corpora before switching formats.

## Outdated facts

A chunk is looked up through `evidence` to find the claims taken from it. Claims that are `superseded`, `retracted`, `expired` or past `forget_after` are outdated.

| Claims citing the chunk | Result |
|---|---|
| All outdated | Dropped |
| Some outdated | Kept, with `hasOutdatedFacts: true` |
| None outdated, or no claims | Kept |

This covers cited chunks only. Another chunk that repeats an outdated fact is still returned.

## Tests

Tests need the Postgres from `docker-compose.yml`, but no Gemini key.

```bash
bun run test:retrieval   # from the repository root
```
