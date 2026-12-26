import type {
  ProposedEntityRelationship,
  ProposedMutation,
} from "@whimsync/core";

export interface ValidatedMutations {
  valid: ProposedMutation[];
  rejected: { mutation: ProposedMutation; reason: string }[];
}

const normalizeTriplePart = (value: string) =>
  value.trim().replace(/\s+/g, " ").toLowerCase();

/** Builds the canonical deduplication key for a literal entity quintuplet. */
export function entityTripleKey(
  subject: string,
  predicate: string,
  object: string,
  occurredAt?: Date | string | null,
): string {
  const base = `${normalizeTriplePart(subject)}|${normalizeTriplePart(predicate)}|${normalizeTriplePart(object)}`;
  if (!occurredAt) return base;
  const iso =
    occurredAt instanceof Date ? occurredAt.toISOString() : occurredAt.trim();
  return iso ? `${base}|${iso}` : base;
}

export interface DedupeEntityOptions {
  /** Event timestamps keyed by `sourceTempId`, so separately dated events do not collapse. */
  occurredAtByTempId?: ReadonlyMap<string, Date | null>;
  /** Preserve identical triples backed by distinct supporting claims (`sourceTempId`). */
  perSource?: boolean;
}

/**
 * Drops empty/incomplete or duplicate `(subject, predicate, object)` triples
 * within one extraction unit (case- and whitespace-insensitive).
 * Pass `occurredAtByTempId` / `perSource` when separately dated events or
 * independent supporting claims must stay distinct.
 */
export function dedupeEntityRelationships(
  relationships: ProposedEntityRelationship[],
  options: DedupeEntityOptions = {},
): ProposedEntityRelationship[] {
  const seen = new Set<string>();
  const out: ProposedEntityRelationship[] = [];
  for (const er of relationships) {
    const subject = er.subject.trim();
    const predicate = er.predicate.trim();
    const object = er.object.trim();
    if (!subject || !predicate || !object) continue;
    const occurredAt = options.occurredAtByTempId?.get(er.sourceTempId) ?? null;
    const baseKey = entityTripleKey(subject, predicate, object, occurredAt);
    const key = options.perSource ? `${er.sourceTempId}|${baseKey}` : baseKey;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...er, subject, predicate, object });
  }
  return out;
}

/**
 * Deterministic pre-commit validation so invalid or ambiguous mutations never
 * supersede active claims without a valid replacement.
 * - `targetClaimId` must belong to the unit's `candidateClaims`.
 * - Each `targetClaimId` may appear at most once per unit (all duplicates rejected).
 * - `update` requires a unique `replacementTempId` present in `extractedClaims`.
 * - `retract` must not specify a `replacementTempId`.
 */
export function validateMutations(
  mutations: ProposedMutation[],
  candidateIds: Set<string>,
  extractedTempIds: Set<string>,
  duplicateTempIds: Set<string> = new Set(),
): ValidatedMutations {
  const counts = new Map<string, number>();
  for (const m of mutations) {
    counts.set(m.targetClaimId, (counts.get(m.targetClaimId) ?? 0) + 1);
  }

  const valid: ProposedMutation[] = [];
  const rejected: { mutation: ProposedMutation; reason: string }[] = [];
  for (const mutation of mutations) {
    if ((counts.get(mutation.targetClaimId) ?? 0) > 1) {
      rejected.push({
        mutation,
        reason: "targetClaimId appears multiple times in the same unit",
      });
      continue;
    }
    if (!candidateIds.has(mutation.targetClaimId)) {
      rejected.push({
        mutation,
        reason: "targetClaimId is not in the unit's candidateClaims",
      });
      continue;
    }
    if (mutation.action === "update") {
      const repl = mutation.replacementTempId?.trim();
      if (!repl) {
        rejected.push({
          mutation,
          reason: "update mutation is missing replacementTempId",
        });
        continue;
      }
      if (duplicateTempIds.has(repl) || !extractedTempIds.has(repl)) {
        rejected.push({
          mutation,
          reason:
            "update replacementTempId does not uniquely resolve to a new claim",
        });
        continue;
      }
    } else if (
      mutation.action !== "retract" ||
      mutation.replacementTempId?.trim() ||
      mutation.retainedEvidence?.length
    ) {
      rejected.push({
        mutation,
        reason: "retract requires no replacement or retained evidence",
      });
      continue;
    }
    valid.push(
      mutation.action === "update"
        ? { ...mutation, replacementTempId: mutation.replacementTempId?.trim() }
        : mutation,
    );
  }
  return { valid, rejected };
}
