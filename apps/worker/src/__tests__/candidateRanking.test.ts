import { expect, test } from "bun:test";
import { resolveDreamingConfig } from "@whimsync/core";
import {
  balanceCandidates,
  mergePerChunkBm25Ranks,
  mergePerChunkVectorHits,
  rankHybridCandidates,
} from "../cognitive/candidateRanking";

test("lexical promotion preserves recent pins and the existing budget", () => {
  const base = ["a", "b", "c", "d", "e", "recent"];
  const docs = [
    { id: "z", content: "orchid blooming" },
    { id: "y", content: "orchid costs" },
  ];
  expect(
    balanceCandidates(base, ["recent"], docs, ["new orchid blooming"], 5),
  ).toEqual(["a", "b", "c", "d", "z", "recent"]);
  expect(balanceCandidates(base, ["recent"], docs, ["unrelated"], 5)).toEqual(
    base,
  );
  expect(balanceCandidates(base, ["recent"], docs, ["orchid"], 0)).toEqual(
    base,
  );
});
test("unicode matching deduplicates pins without losing ranked results", () => {
  const docs = [
    { id: "recent", content: "東京" },
    { id: "z", content: "東京 宿泊" },
  ];
  const base = ["a", "b", "c", "d", "e", "recent"];
  const result = balanceCandidates(base, ["recent"], docs, ["東京 宿泊"], 5);
  expect(result).toEqual(["a", "b", "c", "d", "z", "recent"]);
  expect(new Set(result).size).toBe(base.length);
});
test("candidatePolicy env branching is removed in favor of one fixed policy", () => {
  expect("candidatePolicy" in resolveDreamingConfig({}).retrieval).toBe(false);
  expect(
    "candidatePolicy" in
      resolveDreamingConfig({ DREAM_CANDIDATE_POLICY: "history_metadata" })
        .retrieval,
  ).toBe(false);
});

test("per-chunk BM25 pooling keeps each claim's best rank", () => {
  const ranks = mergePerChunkBm25Ranks([
    ["c1", "c2", "c3"],
    ["c4", "c2", "c5"],
  ]);
  expect(ranks.get("c1")).toBe(0);
  expect(ranks.get("c4")).toBe(0);
  expect(ranks.get("c2")).toBe(1);
  expect(ranks.get("c3")).toBe(2);
  expect(ranks.get("c5")).toBe(2);
});

test("rankHybridCandidates prevents weak BM25 hits from displacing strong vector matches and appends pins", () => {
  const distances = new Map([
    ["strong-1", 0.08], // sim 0.92
    ["strong-2", 0.12], // sim 0.88
    ["weak-lex", 0.65], // sim 0.35 even at BM25 rank 0!
  ]);
  const bm25 = new Map([
    ["weak-lex", 0], // bonus +0.03 -> 0.38
    ["strong-2", 1], // bonus +0.027 -> 0.907
  ]);
  expect(
    rankHybridCandidates(distances, bm25, 2, ["recent-1", "strong-1"]),
  ).toEqual(["strong-1", "strong-2", "recent-1"]);
});

test("per-chunk vector pooling keeps each claim's closest chunk distance", () => {
  const merged = mergePerChunkVectorHits(
    [
      [
        { id: "c1", distance: 0.4 },
        { id: "c2", distance: 0.15 },
      ],
      [
        { id: "c1", distance: 0.08 },
        { id: "c3", distance: 0.2 },
      ],
      [
        { id: "c4", distance: 0.2 },
        { id: "c5", distance: 0.5 },
      ],
    ],
    4,
  );
  expect(merged).toEqual(["c1", "c2", "c3", "c4"]);
  expect(mergePerChunkVectorHits([], 5)).toEqual([]);
  expect(mergePerChunkVectorHits([[{ id: "c1", distance: 0.1 }]], 0)).toEqual(
    [],
  );
});
