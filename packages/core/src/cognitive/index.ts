import { z } from "zod";

/** Claim kinds accepted by `memory_claims.kind` (Postgres enum `claim_kind`). */
export const CLAIM_KINDS = ["fact", "preference", "decision", "goal"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export interface CandidateRelation {
  id: string;
  relation: "UPDATES" | "CONTRADICTS" | "DERIVES" | "EXTENDS";
  direction: "incoming" | "outgoing";
  status: "active" | "expired" | "superseded";
  /** Present only when the linked claim is not already in `candidates`. */
  occurredAt?: Date | null;
  content?: string;
}

/**
 * Candidate claim passed to the LLM during candidate retrieval (`extractChunkClaims`).
 */
export interface CandidateClaim {
  id: string;
  content: string;
  kind: ClaimKind;
  occurredAt?: Date | null;
  recordedAt: Date;
  forgetAfter?: Date | null;
  /** Graph edges on this candidate; omits duplicate content when the peer is also a candidate. */
  relations?: CandidateRelation[];
  /** Verbatim support for this version (kept on type for callers/tests; not hydrated by default). */
  priorEvidence?: string[];
}

/**
 * Zod schema for chunk-scoped verbatim evidence citations nested under each claim.
 */
export const ProposedClaimEvidenceSchema = z.object({
  chunkIndex: z
    .number()
    .int()
    .min(0)
    .describe(
      "Exact integer N from the `[chunk N]` header in `passages` where this excerpt appears.",
    ),
  excerpt: z
    .string()
    .describe(
      "Exact verbatim, contiguous substring inside `[chunk N]` supporting this claim. Never join separate sentences with '...'; emit a separate item per span.",
    ),
});
export type ProposedClaimEvidence = z.infer<typeof ProposedClaimEvidenceSchema>;

/**
 * Zod schema for proposed new claims extracted from an episode.
 */
export const ProposedClaimSchema = z.object({
  tempId: z
    .string()
    .describe(
      "Unique temporary ID (e.g., 'claim_1') used inside this response to link evidence, relationships, and update mutations.",
    ),
  content: z
    .string()
    .describe(
      "The complete, self-contained claim naming its subject, concrete names/titles/occasions, exact quantities with scope, and stated/resolved dates. For a replacement, restate all still-valid facts from its target and the resulting state. Omit correction history and obsolete values.",
    ),
  kind: z
    .enum(CLAIM_KINDS)
    .describe(
      "Claim classification: 'fact' (established states/events), 'preference' (inclinations), 'decision' (choices), or 'goal' (intended outcomes).",
    ),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe(
      "Confidence score between 0.0 and 1.0 reflecting how directly the cited excerpts support this claim.",
    ),
  categories: z
    .array(z.string())
    .describe("Short high-level topic tags relevant to this claim."),
  occurredAt: z
    .string()
    .nullable()
    .describe(
      "ISO-8601 date or timestamp for when the event/state occurred, including session header dates ('Session date: ...') and resolved relative dates (also keep the date in `content`). Never copy `processing_time` into `occurredAt` or `content`. Null if unsupported.",
    ),
  forgetAfter: z
    .string()
    .nullable()
    .describe(
      "ISO-8601 timestamp after which this claim stops being useful — set for temporary plans, upcoming deadlines, short-lived schedules, or expiring links (use `processing_time` only if no source date exists). Null for durable facts.",
    ),
  evidence: z
    .array(ProposedClaimEvidenceSchema)
    .describe(
      "Verbatim, contiguous chunk citations (`chunkIndex` and `excerpt`) taken strictly from `passages`. `context` is read-only background and is never cited.",
    ),
});
export type ProposedClaim = z.infer<typeof ProposedClaimSchema>;

/**
 * Zod schema for proposed relationships (`memory_relationships`) linking memory claims.
 */
export const ProposedMemoryRelationshipSchema = z.object({
  sourceTempId: z
    .string()
    .describe("The `tempId` of the newly proposed claim acting as the source."),
  targetIdOrTempId: z
    .string()
    .describe(
      "UUID from `candidates` or `tempId` of another new claim. For EXTENDS, MUST be an existing candidate UUID from `candidates`, never a `tempId`.",
    ),
  relation: z
    .enum(["CONTRADICTS", "DERIVES", "EXTENDS"])
    .describe(
      "CONTRADICTS for unresolved conflicting accounts (including explicit denials vs dated claims). DERIVES for an explicitly supported consequence/rationale. EXTENDS for material progress on a supplied candidate UUID. Updates already create automatic UPDATES edges — do not duplicate them here.",
    ),
  reason: z
    .string()
    .describe("Brief justification naming the specific link or conflict."),
});
export type ProposedMemoryRelationship = z.infer<
  typeof ProposedMemoryRelationshipSchema
>;

/**
 * Zod schema for proposed entity quintuplets (`entity_relationships`).
 */
export const ProposedEntityRelationshipSchema = z.object({
  subject: z
    .string()
    .describe(
      "Canonical name of the subject entity (e.g., 'User', 'Bun', 'San Francisco').",
    ),
  predicate: z
    .string()
    .describe(
      "Snake_case predicate connecting subject to object (e.g., 'uses', 'moved_to', 'likes').",
    ),
  object: z
    .string()
    .describe(
      "The object entity name or literal string (e.g., 'TypeScript', '2026').",
    ),
  context: z
    .string()
    .describe(
      "Domain or context where this relationship applies (e.g., 'engineering', 'personal').",
    ),
  reason: z
    .string()
    .describe("Brief reason why this quintuplet is supported by the claim."),
  sourceTempId: z
    .string()
    .describe(
      "The `tempId` of the newly proposed claim from which this quintuplet was derived.",
    ),
});
export type ProposedEntityRelationship = z.infer<
  typeof ProposedEntityRelationshipSchema
>;

/**
 * Zod schema for proposed mutations against existing candidate claims (`mutations`).
 * Includes `retract` for database/engine backwards compatibility; LLM extraction
 * output schema (`CognitiveExtractionResultJsonSchema`) exposes only `update`.
 */
export const ProposedMutationSchema = z.object({
  targetClaimId: z
    .string()
    .describe(
      "Database UUID of the existing candidate claim from `candidates`.",
    ),
  action: z
    .enum(["update", "retract"])
    .describe(
      "Mutation action: 'update' supersedes targetClaimId with a claim in `claims`; 'retract' invalidates targetClaimId with no replacement.",
    ),
  retainedEvidence: z
    .array(z.string())
    .optional()
    .describe(
      "Exact contiguous excerpts from this target's `priorEvidence` still supporting unaffected facts (zero obsolete/conflicting values). Otherwise [].",
    ),
  replacementTempId: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Required for 'update': the `tempId` of the new claim in `claims` containing the complete resulting state.",
    ),
  reason: z
    .string()
    .describe(
      "State which specific assertion became false, outdated, or withdrawn; keep correction history and obsolete values here only.",
    ),
});
export type ProposedMutation = z.infer<typeof ProposedMutationSchema>;

/**
 * LLM-facing mutation schema: restricts structured generation to `update` so
 * a single model pass can never hard-retract unrelated prior candidates, and
 * omits `retainedEvidence` because `priorEvidence` is no longer sent to the LLM.
 */
export const LlmMutationSchema = ProposedMutationSchema.omit({
  retainedEvidence: true,
}).extend({
  action: z
    .enum(["update"])
    .describe(
      "Always 'update' — supersedes targetClaimId with a replacement claim in `claims`. Never attempt to delete unrelated candidates.",
    ),
  replacementTempId: z
    .string()
    .describe(
      "Required: the `tempId` of the new claim in `claims` containing the complete resulting state.",
    ),
});

/**
 * Compact state-machine checklist emitted before `claims` and `mutations` so
 * low/no-thinking models ground candidate matching without open-ended loops.
 */
export const ExtractionPlanSchema = z.object({
  source: z
    .string()
    .describe(
      "One short line: what `passages` contains, speaker/author, and anchor date if stated.",
    ),
  relevantCandidates: z
    .array(z.string())
    .describe(
      "UUIDs from `candidates` whose exact subject and property overlap `passages` (potential updates, extensions, or conflicts). Empty [] if none.",
    ),
  leaveUnchanged: z
    .string()
    .describe(
      "One short phrase noting that unrelated candidates in `candidates` stay active as-is.",
    ),
});

/**
 * Evidence resolved against the consolidated chunks: `chunkId` is the chunk
 * containing the excerpt; offsets are null when it is not verbatim there.
 */
export interface EvidenceWithOffsets {
  claimTempId: string;
  chunkId: string;
  excerpt: string;
  startOffset: number | null;
  endOffset: number | null;
}

/**
 * Master Zod schema representing the single structured response from the consolidation model.
 */
export const CognitiveExtractionResultSchema = z.object({
  plan: ExtractionPlanSchema.optional().describe(
    "Compact checklist filled FIRST before writing claims and mutations. Keep each field to one short line.",
  ),
  claims: z
    .array(ProposedClaimSchema)
    .describe(
      "Newly proposed memory claims from `passages` with inline evidence.",
    ),
  memoryRelationships: z
    .array(ProposedMemoryRelationshipSchema)
    .describe(
      "Semantic relationship edges between claims (CONTRADICTS, DERIVES, EXTENDS).",
    ),
  entityRelationships: z
    .array(ProposedEntityRelationshipSchema)
    .describe("Entity quintuplets grounded in the newly proposed claims."),
  mutations: z
    .array(ProposedMutationSchema)
    .describe(
      "Only prior candidates from `candidates` directly updated by a new claim in `claims`; omit unchanged candidates.",
    ),
});
export type CognitiveExtractionResult = z.infer<
  typeof CognitiveExtractionResultSchema
>;

const LlmExtractionResultSchema = CognitiveExtractionResultSchema.extend({
  mutations: z
    .array(LlmMutationSchema)
    .describe(
      "Only prior candidates from `candidates` directly updated by a new claim in `claims`; omit unchanged candidates. Most candidates naturally stay unchanged.",
    ),
});

/**
 * JSON Schema sent to the consolidation model as `responseJsonSchema` /
 * `json_schema` to enforce structured output. Excludes `retract` so model
 * output can never delete prior candidates.
 * (`zod-to-json-schema` does not support Zod v4 and silently emits an empty schema.)
 */
export const CognitiveExtractionResultJsonSchema = z.toJSONSchema(
  LlmExtractionResultSchema,
);

/**
 * Represents a newly extracted claim that has been durably inserted into `memory_claims`
 * (`status = 'pending_review'`) along with its inline embedding and database UUID.
 */
export interface ExtractedClaimWithEmbedding {
  id: string; // Database UUID assigned upon insertion into `memory_claims` (pending_review)
  tempId: string; // Temporary ID proposed by the LLM (`claim_1`)
  content: string;
  kind: ClaimKind;
  confidence: number;
  categories: string[];
  occurredAt: Date | null;
  forgetAfter: Date | null;
  embedding: number[]; // 768-dim vector embedding (`text-embedding-004`)
}

/**
 * Typed handoff for one consolidation unit (one LLM call over one or more
 * chunks of a source), produced by the consolidation consumer and committed
 * atomically by `evaluateAndApplyMutations` in `apps/worker`.
 */
export interface CognitiveExtractionPayload {
  orgId: string;
  workspaceId: string;
  sourceId: string;
  // Chunks of this unit, marked `consolidated` in the commit transaction
  // `ingestion_chunks` rows the unit consumes, marked consolidated on commit
  spanIds: string[];
  // Source-level metadata merged onto every claim written for this unit
  sourceMetadata: Record<string, unknown>;
  allowPastDue?: boolean;
  candidateClaims: CandidateClaim[];
  extractedClaims: ExtractedClaimWithEmbedding[];
  memoryRelationships: ProposedMemoryRelationship[];
  entityRelationships: ProposedEntityRelationship[];
  mutations: ProposedMutation[];
  evidence: EvidenceWithOffsets[];
}
