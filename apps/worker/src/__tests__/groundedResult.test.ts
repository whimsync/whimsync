import { expect, test } from "bun:test";
import type { CognitiveExtractionResult } from "@whimsync/core";
import { groundedResult } from "../cognitive/consolidator";

const chunks = [{ id: "0", index: 0, text: "Entry 0" }];
test("uncited claims cannot supersede priors or anchor dangling edges", () => {
  const claim = {
    tempId: "a",
    content: "Ledger",
    confidence: 1,
    kind: "fact" as const,
    categories: [],
    occurredAt: null,
    forgetAfter: null,
    evidence: [{ chunkIndex: 0, excerpt: "Entry 0" }],
  };
  const proposals: CognitiveExtractionResult = {
    claims: [
      claim,
      { ...claim, tempId: "b", content: "Missing", evidence: [] },
      { ...claim, tempId: "c" },
    ],
    mutations: [
      {
        targetClaimId: "old",
        action: "update",
        replacementTempId: "b",
        reason: "unverified",
      },
    ],
    memoryRelationships: [
      {
        sourceTempId: "a",
        targetIdOrTempId: "b",
        relation: "DERIVES",
        reason: "missing",
      },
    ],
    entityRelationships: [],
  };
  const out = groundedResult(proposals, chunks);
  expect(out.result.claims).toEqual([claim]);
  expect(out.result.memoryRelationships).toHaveLength(0);
  expect(out.result.mutations).toHaveLength(0);
  expect(out.evidence).toHaveLength(1);
  expect(out.diagnostics[0]).toMatchObject({
    proposedClaims: 3,
    acceptedClaims: 1,
    duplicateClaims: 1,
    unsupportedClaims: 1,
  });
});
