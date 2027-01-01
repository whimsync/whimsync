import { chunkBm25Ids, chunkVectorHits } from "./chunkSearch";
import { bm25CandidateIds, claimVectorHits } from "./claimSearch";
import type { SearchFilters } from "./filters";
import { reciprocalRankScores, searchQueryText } from "./ranking";
import { attachRelated } from "./related";
import { loadChunks, loadClaims, type SearchResult } from "./results";
import { scoreCandidates } from "./score";
import type { VectorHit } from "./vectorScan";

/** Rows each of the four searches returns before fusion. */
const CANDIDATES_PER_SEARCH = 50;
const RRF_K = 60;

/** Neither an embedding nor any keyword is available to search with. */
export class SearchUnavailableError extends Error {}

/** Ranked ids of the four searches. Vector lists are empty when degraded. */
export interface SearchCandidates {
  claimVector: VectorHit[];
  chunkVector: VectorHit[];
  claimBm25: string[];
  chunkBm25: string[];
}

export interface SearchParams {
  workspaceId: string;
  query: string;
  ranking?: "hybrid" | "cosine" | "rrf";
  allocation?: { claims: number; chunks: number };
  relatedLimit?: number;
  limit: number;
  filters?: SearchFilters;
  /**
   * Drops rows less similar than this, keyword matches included. Unset until
   * whimsync-evals gives a value. Rows without a similarity are kept: all of
   * them when degraded, otherwise keyword matches that have no embedding yet.
   */
  minSimilarity?: number;
}

export interface SearchResponse {
  results: SearchResult[];
  /** The query could not be embedded, so only keywords were searched. */
  degraded: boolean;
}

export type EmbedQuery = (query: string) => Promise<number[]>;

// Claims and chunks are ranked together, so ids carry their type
const claimKey = (id: string) => `claim:${id}`;
const chunkKey = (id: string) => `chunk:${id}`;

/** Collects distances already computed during HNSW scans, keyed like `fuseCandidates`. */
function vectorDistances(candidates: SearchCandidates): Map<string, number> {
  const distances = new Map<string, number>();
  for (const hit of candidates.claimVector) {
    distances.set(claimKey(hit.id), hit.distance);
  }
  for (const hit of candidates.chunkVector) {
    distances.set(chunkKey(hit.id), hit.distance);
  }
  return distances;
}

/** Groups candidate entries by exact score in descending order. */
function groupByScore(scores: Map<string, number>): [string, number][][] {
  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const groups: [string, number][][] = [];
  for (const entry of sorted) {
    const last = groups[groups.length - 1];
    if (last && last[0][1] === entry[1]) {
      last.push(entry);
    } else {
      groups.push([entry]);
    }
  }
  return groups;
}

/**
 * Fuses the four searches into one score per row (`claim:<id>`, `chunk:<id>`).
 * The vector lists are first joined by distance, which is comparable because
 * both use one embedding model. Fused separately they would only alternate: a
 * claim and a chunk never share an id, however relevant each one is.
 */
export function fuseCandidates(
  candidates: SearchCandidates,
): Map<string, number> {
  const vector = [
    ...candidates.claimVector.map((h) => ({ ...h, id: claimKey(h.id) })),
    ...candidates.chunkVector.map((h) => ({ ...h, id: chunkKey(h.id) })),
  ]
    .sort((a, b) => a.distance - b.distance)
    .map((h) => h.id);
  return reciprocalRankScores(
    [
      vector,
      candidates.claimBm25.map(claimKey),
      candidates.chunkBm25.map(chunkKey),
    ],
    RRF_K,
  );
}

/**
 * Loads scored rows in descending score groups until `limit` survive filtering,
 * avoiding fetching the full candidate pool when top results are kept. Full
 * tie groups are loaded together so ordering by similarity, then claims before
 * chunks, matches loading everything at once. When degraded there is no
 * similarity, and the claim and chunk at the same BM25 rank always tie.
 */
export async function loadRanked(
  scores: Map<string, number>,
  params: Omit<SearchParams, "query" | "filters"> & {
    queryEmbedding: number[] | null;
    includeExpired?: boolean;
    tieScores?: Map<string, number>;
    /** Precomputed cosine distances keyed by `claim:<id>` / `chunk:<id>`. */
    knownDistances?: Map<string, number>;
  },
): Promise<SearchResult[]> {
  const { workspaceId, queryEmbedding, minSimilarity, knownDistances } = params;
  if (params.limit <= 0 || scores.size === 0) return [];

  const groups = groupByScore(scores);
  const accepted: SearchResult[] = [];
  const seenChunkTexts = new Set<string>();
  let groupIndex = 0;

  while (accepted.length < params.limit && groupIndex < groups.length) {
    const needed = params.limit - accepted.length;
    const batch: [string, number][] = [];
    while (batch.length < needed && groupIndex < groups.length) {
      batch.push(...groups[groupIndex]);
      groupIndex++;
    }

    const claimIds: string[] = [];
    const chunkIds: string[] = [];
    const claimDistances = new Map<string, number>();
    const chunkDistances = new Map<string, number>();
    const batchScores = new Map<string, number>();
    for (const [key, score] of batch) {
      batchScores.set(key, score);
      const distance = knownDistances?.get(key);
      if (key.startsWith("claim:")) {
        const id = key.slice("claim:".length);
        claimIds.push(id);
        if (distance !== undefined) claimDistances.set(id, distance);
      } else if (key.startsWith("chunk:")) {
        const id = key.slice("chunk:".length);
        chunkIds.push(id);
        if (distance !== undefined) chunkDistances.set(id, distance);
      }
    }

    const rows = (
      await Promise.all([
        loadClaims({
          workspaceId,
          queryEmbedding,
          ids: claimIds,
          knownDistances: claimDistances,
          includeExpired: params.includeExpired,
        }),
        loadChunks({
          workspaceId,
          queryEmbedding,
          ids: chunkIds,
          knownDistances: chunkDistances,
        }),
      ])
    ).flat();

    const scored = rows
      .filter(
        (row) =>
          minSimilarity === undefined ||
          row.similarity === null ||
          row.similarity >= minSimilarity,
      )
      .flatMap((row) => {
        const score = batchScores.get(`${row.type}:${row.id}`);
        return score === undefined ? [] : [{ ...row, score }];
      })
      .sort(
        (a, b) =>
          b.score - a.score ||
          (params.tieScores?.get(`${b.type}:${b.id}`) ?? 0) -
            (params.tieScores?.get(`${a.type}:${a.id}`) ?? 0) ||
          (b.similarity ?? 0) - (a.similarity ?? 0) ||
          Number(a.type === "chunk") - Number(b.type === "chunk") ||
          // Keeps the order stable between identical requests
          a.id.localeCompare(b.id),
      );
    for (const row of scored) {
      if (row.type === "chunk") {
        // Dedup only within the same source so distinct sources with separate
        // metadata/dates never mask one another.
        const key = `${row.sourceId}\0${row.content.trim()}`;
        if (seenChunkTexts.has(key)) continue;
        seenChunkTexts.add(key);
      }
      accepted.push(row);
    }
  }

  return accepted.slice(0, params.limit);
}

/** Runs the four searches. Without an embedding only the BM25 ones run. */
export async function findCandidates(params: {
  workspaceId: string;
  bm25Query: string;
  queryEmbedding: Promise<number[] | null>;
  filters?: SearchFilters;
}): Promise<SearchCandidates> {
  const { workspaceId, bm25Query, filters } = params;
  const scope = { workspaceId, filters, limit: CANDIDATES_PER_SEARCH };
  const vectorSearch = async (
    search: typeof claimVectorHits,
  ): Promise<VectorHit[]> => {
    const queryEmbedding = await params.queryEmbedding;
    return queryEmbedding ? search({ ...scope, queryEmbedding }) : [];
  };
  const [claimVector, chunkVector, claimBm25, chunkBm25] = await Promise.all([
    vectorSearch(claimVectorHits),
    vectorSearch(chunkVectorHits),
    bm25CandidateIds({ ...scope, bm25Query, queryText: "" }),
    chunkBm25Ids({ ...scope, bm25Query }),
  ]);
  return { claimVector, chunkVector, claimBm25, chunkBm25 };
}

/**
 * Hybrid search over a workspace's memory claims and chunks. When the query
 * cannot be embedded it falls back to BM25 alone (`degraded`), and throws
 * `SearchUnavailableError` if there are no keywords either.
 */
export async function searchMemories(
  params: SearchParams,
  embedQuery: EmbedQuery,
): Promise<SearchResponse> {
  const { workspaceId, filters, limit, minSimilarity } = params;
  const bm25Query = searchQueryText(params.query);
  // Not awaited yet: the BM25 searches run while the query is embedded
  const embedding = embedQuery(params.query).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[Search] Query embedding failed: ${reason}`);
    return null;
  });

  const candidates = await findCandidates({
    workspaceId,
    bm25Query,
    filters,
    queryEmbedding: embedding,
  });
  const queryEmbedding = await embedding;
  if (!queryEmbedding && !bm25Query) {
    throw new SearchUnavailableError("The query could not be embedded");
  }

  const knownDistances = vectorDistances(candidates);
  const rrf = fuseCandidates(candidates);
  const scores =
    !queryEmbedding || params.ranking === "rrf"
      ? rrf
      : await scoreCandidates(
          candidates,
          knownDistances,
          workspaceId,
          queryEmbedding,
          params.ranking !== "cosine",
        );
  const options = {
    tieScores: rrf,
    workspaceId,
    limit,
    minSimilarity,
    queryEmbedding,
    knownDistances,
    includeExpired: filters?.includeExpired,
  };
  const allocation = params.allocation;
  if (
    allocation &&
    (allocation.claims + allocation.chunks !== limit ||
      ![allocation.claims, allocation.chunks].every(
        (x) => Number.isInteger(x) && x >= 0,
      ))
  )
    throw new RangeError("Invalid allocation");
  const results = allocation
    ? (
        await Promise.all(
          (["claim", "chunk"] as const).map((type) =>
            loadRanked(
              new Map(
                [...scores].filter(([key]) => key.startsWith(`${type}:`)),
              ),
              {
                ...options,
                limit: type === "claim" ? allocation.claims : allocation.chunks,
              },
            ),
          ),
        )
      ).flat()
    : await loadRanked(scores, options);
  await attachRelated(results, params, queryEmbedding);
  return { results, degraded: queryEmbedding === null };
}
