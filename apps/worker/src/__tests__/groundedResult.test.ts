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

test("groundedResult drops LLM retract mutations while keeping valid updates", () => {
  const claim = {
    tempId: "c1",
    content: "Updated fact",
    confidence: 1,
    kind: "fact" as const,
    categories: [],
    occurredAt: null,
    forgetAfter: null,
    evidence: [{ chunkIndex: 0, excerpt: "Entry 0" }],
  };
  const out = groundedResult(
    {
      claims: [claim],
      mutations: [
        { targetClaimId: "cand-1", action: "retract", reason: "unsupported" },
        {
          targetClaimId: "cand-2",
          action: "update",
          replacementTempId: "c1",
          reason: "value changed",
        },
      ],
      memoryRelationships: [],
      entityRelationships: [],
    },
    chunks,
  );
  expect(out.result.mutations).toEqual([
    {
      targetClaimId: "cand-2",
      action: "update",
      replacementTempId: "c1",
      reason: "value changed",
    },
  ]);
});

test("hybrid fallback keeps paraphrased claims on real in-unit chunks and drops bogus chunkIndex", () => {
  const unitChunks = [
    {
      id: "span-211",
      chunkId: "db-chunk-211",
      ingestionId: "ing-1",
      index: 211,
      text: "how can I leverage the fact that I secured 5 interviews?",
    },
  ];
  const out = groundedResult(
    {
      claims: [
        {
          tempId: "c1",
          content: "Crystal secured 5 interviews.",
          confidence: 1,
          kind: "fact",
          categories: [],
          occurredAt: null,
          forgetAfter: null,
          evidence: [{ chunkIndex: 211, excerpt: "she secured 5 interviews" }],
        },
        {
          tempId: "c2",
          content: "Copied from context summary.",
          confidence: 1,
          kind: "fact",
          categories: [],
          occurredAt: null,
          forgetAfter: null,
          evidence: [{ chunkIndex: 0, excerpt: "she secured 5 interviews" }],
        },
      ],
      mutations: [
        {
          targetClaimId: "old-3",
          action: "update",
          replacementTempId: "c1",
          reason: "3 -> 5 interviews",
        },
      ],
      memoryRelationships: [],
      entityRelationships: [],
    },
    unitChunks,
  );
  expect(out.result.claims.map((c) => c.tempId)).toEqual(["c1"]);
  expect(out.result.mutations).toHaveLength(1);
  expect(out.evidence).toEqual([
    {
      claimTempId: "c1",
      chunkId: "db-chunk-211",
      excerpt: "she secured 5 interviews",
      startOffset: null,
      endOffset: null,
    },
  ]);
  expect(out.diagnostics[0]).toMatchObject({
    proposedClaims: 2,
    acceptedClaims: 1,
    unsupportedClaims: 1,
    evidence: { chunkFallback: 1, unresolved: 1 },
  });
});
