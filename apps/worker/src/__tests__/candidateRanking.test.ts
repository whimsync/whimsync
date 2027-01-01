import { expect, test } from "bun:test";
import { resolveDreamingConfig } from "@whimsync/core";
import {
  balanceCandidates,
  mergePerChunkVectorHits,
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
test("history requires explicit configuration", () => {
  expect(resolveDreamingConfig({}).retrieval.candidatePolicy).toBeUndefined();
  expect(
    resolveDreamingConfig({ DREAM_CANDIDATE_POLICY: "history_metadata" })
      .retrieval.candidatePolicy,
  ).toBe("history_metadata");
  expect(() =>
    resolveDreamingConfig({ DREAM_CANDIDATE_POLICY: "all" }),
  ).toThrow();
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
