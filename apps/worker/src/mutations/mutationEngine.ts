import type {
  CognitiveExtractionPayload,
  ProposedMutation,
} from "@whimsync/core";
import {
  and,
  asc,
  db,
  eq,
  gt,
  inArray,
  isNull,
  type MemoryChange,
  or,
  recordMemoryChanges,
  schema,
  sql,
} from "@whimsync/db";
import { markSpansConsolidated } from "../services/dreamProgress";
import { retainedCitations, retireEdges } from "./claimLifecycle";
import {
  dedupeEntityRelationships,
  entityTripleKey,
  validateMutations,
} from "./validateMutations";

export {
  dedupeEntityRelationships,
  entityTripleKey,
  type ValidatedMutations,
  validateMutations,
} from "./validateMutations";

/**
 * Mutation Evaluation & Atomic Status Transition
 *
 * Executes a single atomic database transaction applying validated mutations against candidate claims,
 * flipping `pending_review` claims to `active`, linking
 * `evidence`, `memory_relationships` (including `UPDATES` for update mutations),
 * `entity_relationships`, and marking the unit's chunks `consolidated`.
 */
export async function evaluateAndApplyMutations(
  payload: CognitiveExtractionPayload,
): Promise<void> {
  const scope = { orgId: payload.orgId, workspaceId: payload.workspaceId };

  // Map linking `tempId` proposed by LLM to the actual Postgres UUID (`memory_claims.id`)
  const tempIdToUUID = new Map<string, string>();
  const extractedTempIds = new Set<string>();
  const duplicateTempIds = new Set<string>();
  for (const claim of payload.extractedClaims) {
    if (extractedTempIds.has(claim.tempId)) {
      duplicateTempIds.add(claim.tempId);
      console.warn(
        `[MutationEngine] Duplicate tempId '${claim.tempId}' in source ${payload.sourceId}.`,
      );
    }
    extractedTempIds.add(claim.tempId);
    tempIdToUUID.set(claim.tempId, claim.id);
  }

  // Also pre-seed known candidate claims so edges between old and new resolve cleanly
  const candidateIds = new Set<string>();
  for (const candidate of payload.candidateClaims) {
    if (extractedTempIds.has(candidate.id))
      throw Error("Candidate and temporary claim IDs overlap");
    candidateIds.add(candidate.id);
    if (
      !duplicateTempIds.has(candidate.id) &&
      !extractedTempIds.has(candidate.id)
    ) {
      tempIdToUUID.set(candidate.id, candidate.id);
    }
  }

  const { valid: validMutations, rejected } = validateMutations(
    payload.mutations,
    candidateIds,
    extractedTempIds,
    duplicateTempIds,
  );
  if (rejected.length || duplicateTempIds.size)
    throw Error("Invalid mutation or ambiguous claim ID");

  const linkedCandidates = new Set(
    payload.memoryRelationships
      .flatMap((r) => [r.sourceTempId, r.targetIdOrTempId])
      .filter((id) => candidateIds.has(id)),
  );
  const claimById = new Map(
    payload.extractedClaims.map((claim) => [claim.id, claim]),
  );

  await db.transaction(async (tx) => {
    const now = new Date();
    // The source first, as elsewhere. Dropped claims reference it, and locking
    // it only then would deadlock with a deletion that waits for our claims.
    await tx
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(eq(schema.sources.id, payload.sourceId))
      .for("key share");
    // Lock every claim this unit changes in ID order, as an append's metadata
    // sync does, so transactions sharing claims cannot deadlock
    const changedClaimIds = [
      ...linkedCandidates,
      ...validMutations.map((m) => m.targetClaimId),
      ...payload.extractedClaims.map((c) => c.id),
    ];
    if (changedClaimIds.length > 0) {
      const locked = await tx
        .select({
          id: schema.memoryClaims.id,
          status: schema.memoryClaims.status,
          forgetAfter: schema.memoryClaims.forgetAfter,
        })
        .from(schema.memoryClaims)
        .where(
          and(
            eq(schema.memoryClaims.workspaceId, payload.workspaceId),
            inArray(schema.memoryClaims.id, changedClaimIds),
          ),
        )
        .orderBy(asc(schema.memoryClaims.id))
        .for("no key update");
      const live = new Set(
        locked
          .filter(
            (row) =>
              row.status === "active" &&
              (payload.allowPastDue ||
                !row.forgetAfter ||
                row.forgetAfter > now),
          )
          .map((row) => row.id),
      );
      for (const id of linkedCandidates)
        if (!live.has(id)) linkedCandidates.delete(id);
    }

    // 1. Require the selected version to still be live at commit.
    const appliedUpdates: ProposedMutation[] = [];
    const supersededIds: string[] = [];
    for (const mutation of validMutations) {
      const [superseded] = await tx
        .update(schema.memoryClaims)
        .set({
          status: mutation.action === "update" ? "superseded" : "retracted",
          retractionReason:
            mutation.action === "retract" ? mutation.reason : null,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.memoryClaims.id, mutation.targetClaimId),
            eq(schema.memoryClaims.workspaceId, payload.workspaceId),
            eq(schema.memoryClaims.status, "active"),
            payload.allowPastDue
              ? undefined
              : or(
                  isNull(schema.memoryClaims.forgetAfter),
                  gt(schema.memoryClaims.forgetAfter, sql`now()`),
                ),
          ),
        )
        .returning({ id: schema.memoryClaims.id });

      if (!superseded) throw Error("Stale mutation target");
      supersededIds.push(superseded.id);
      if (mutation.action === "update") {
        appliedUpdates.push(mutation);
      }
    }

    await retireEdges(tx, payload.workspaceId, supersededIds);

    // 2. Activate the pending claims persisted for this unit.
    if (payload.extractedClaims.length > 0) {
      const activated = await tx
        .update(schema.memoryClaims)
        .set({ status: "active", updatedAt: new Date() })
        .where(
          and(
            eq(schema.memoryClaims.workspaceId, scope.workspaceId),
            eq(schema.memoryClaims.sourceId, payload.sourceId),
            eq(schema.memoryClaims.status, "pending_review"),
            inArray(
              schema.memoryClaims.id,
              payload.extractedClaims.map((claim) => claim.id),
            ),
          ),
        )
        .returning({ id: schema.memoryClaims.id });
      if (activated.length !== payload.extractedClaims.length)
        throw Error("Missing pending claim");
    }

    // 2b. Link replacement claims to the candidates they superseded.
    const evidenceToInsert: (typeof schema.evidence.$inferInsert)[] = [];
    const updateEdges = [];
    for (const mutation of appliedUpdates) {
      const replacementUUID = mutation.replacementTempId
        ? tempIdToUUID.get(mutation.replacementTempId)
        : undefined;
      if (!replacementUUID || replacementUUID === mutation.targetClaimId) {
        continue;
      }
      evidenceToInsert.push(
        ...(await retainedCitations(
          tx,
          payload.workspaceId,
          mutation.targetClaimId,
          replacementUUID,
          mutation.retainedEvidence ?? [],
        )),
      );
      updateEdges.push({
        ...scope,
        sourceClaimId: replacementUUID,
        targetClaimId: mutation.targetClaimId,
        relation: "UPDATES" as const,
        confidence: 1.0,
        reason: mutation.reason,
        validAt: new Date(),
      });
    }
    if (updateEdges.length > 0) {
      await tx
        .insert(schema.memoryRelationships)
        .values(updateEdges)
        .onConflictDoNothing();
    }

    // 3. Evidence citations linking active claims to the chunk holding each excerpt
    for (const ev of payload.evidence) {
      const targetUUID = tempIdToUUID.get(ev.claimTempId);
      if (targetUUID) {
        evidenceToInsert.push({
          claimId: targetUUID,
          chunkId: ev.chunkId,
          startOffset: ev.startOffset,
          endOffset: ev.endOffset,
          excerpt: ev.excerpt,
          confidence: 1.0,
        });
      }
    }
    if (evidenceToInsert.length > 0) {
      await tx.insert(schema.evidence).values(evidenceToInsert);
    }

    // 4. memory_relationships edges between claims (duplicates of active edges are skipped)
    const relsToInsert = [];
    for (const rel of payload.memoryRelationships) {
      if (rel.relation === "EXTENDS" && !candidateIds.has(rel.targetIdOrTempId))
        continue;
      const sourceUUID = tempIdToUUID.get(rel.sourceTempId);
      const targetUUID = tempIdToUUID.get(rel.targetIdOrTempId);
      if (!targetUUID || !sourceUUID)
        throw Error("Unknown semantic edge endpoint");
      if (
        supersededIds.includes(sourceUUID) ||
        supersededIds.includes(targetUUID)
      )
        continue;

      if (
        [sourceUUID, targetUUID].some(
          (id) => candidateIds.has(id) && !linkedCandidates.has(id),
        )
      )
        continue;
      if (sourceUUID !== targetUUID) {
        relsToInsert.push({
          ...scope,
          sourceClaimId: sourceUUID,
          targetClaimId: targetUUID,
          relation: rel.relation,
          confidence: 1.0,
          reason: rel.reason,
          validAt: new Date(),
        });
      }
    }
    if (relsToInsert.length > 0) {
      await tx
        .insert(schema.memoryRelationships)
        .values(relsToInsert)
        .onConflictDoNothing();
    }

    // 5. Upsert subject entities and insert deduplicated quintuplets grounded in their source claim.
    // Deduplicate per supporting claim and event timestamp so separately dated events
    // and independent active claims survive superseding/deleting another claim.
    const occurredAtByTempId = new Map(
      payload.extractedClaims.map((claim) => [claim.tempId, claim.occurredAt]),
    );
    const uniqueEntityRels = dedupeEntityRelationships(
      payload.entityRelationships,
      { occurredAtByTempId, perSource: true },
    );
    const activeRelKeys = new Set<string>();
    for (const er of uniqueEntityRels) {
      const sourceUUID = tempIdToUUID.get(er.sourceTempId);
      if (!sourceUUID) {
        continue;
      }
      const sourceClaim = claimById.get(sourceUUID);
      const validAt = sourceClaim?.occurredAt ?? now;
      const confidence = sourceClaim?.confidence ?? 1.0;

      const [subject] = await tx
        .insert(schema.entities)
        .values({
          ...scope,
          canonicalName: er.subject,
          normalizedName: schema.normalizeEntityName(er.subject),
        })
        .onConflictDoUpdate({
          target: [schema.entities.workspaceId, schema.entities.normalizedName],
          set: { lastSeenAt: sql`now()`, updatedAt: sql`now()` },
        })
        .returning({ id: schema.entities.id });

      const normalizedPredicate = er.predicate.toLowerCase();
      const relKey = `${sourceUUID}|${entityTripleKey(
        er.subject,
        normalizedPredicate,
        er.object,
        sourceClaim?.occurredAt,
      )}`;
      if (activeRelKeys.has(relKey)) continue;

      // Skip duplicating an active relationship already backed by the same claim
      // unless it represents a separately dated event.
      if (!sourceClaim?.occurredAt) {
        const [existingRel] = await tx
          .select({ id: schema.entityRelationships.id })
          .from(schema.entityRelationships)
          .where(
            and(
              eq(schema.entityRelationships.workspaceId, payload.workspaceId),
              eq(schema.entityRelationships.subjectEntityId, subject.id),
              eq(schema.entityRelationships.sourceClaimId, sourceUUID),
              sql`lower(${schema.entityRelationships.predicate}) = ${normalizedPredicate}`,
              sql`lower(regexp_replace(trim(${schema.entityRelationships.objectLiteral}), '\\s+', ' ', 'g')) = ${er.object.replace(/\s+/g, " ").toLowerCase()}`,
              isNull(schema.entityRelationships.txExpiredAt),
            ),
          )
          .limit(1);
        if (existingRel) {
          activeRelKeys.add(relKey);
          continue;
        }
      }

      activeRelKeys.add(relKey);
      await tx.insert(schema.entityRelationships).values({
        ...scope,
        subjectEntityId: subject.id,
        predicate: er.predicate,
        objectEntityId: null,
        objectLiteral: er.object,
        context: er.context,
        reason: er.reason,
        sourceClaimId: sourceUUID,
        confidence,
        validAt,
      });
    }

    // 6. Mark the unit's chunks consolidated, and keep what was not saved
    await markSpansConsolidated(tx, payload.spanIds);

    if (payload.droppedClaims?.length) {
      await tx.insert(schema.droppedClaims).values(
        payload.droppedClaims.map(({ spanId, ...dropped }) => ({
          ...scope,
          ...dropped,
          sourceId: payload.sourceId,
          ingestionChunkId: spanId,
        })),
      );
    }

    // 7. Log what changed. Last, because it locks the workspace's log.
    await recordMemoryChanges(tx, [
      ...payload.extractedClaims.map(
        (claim): MemoryChange => ({
          ...scope,
          memoryId: claim.id,
          type: "created",
        }),
      ),
      ...validMutations.map(
        (mutation): MemoryChange => ({
          ...scope,
          memoryId: mutation.targetClaimId,
          ...(mutation.action === "update"
            ? {
                type: "replaced",
                replacedByMemoryId: mutation.replacementTempId
                  ? tempIdToUUID.get(mutation.replacementTempId)
                  : null,
              }
            : { type: "retracted" }),
        }),
      ),
    ]);
  });

  console.log(
    `[MutationEngine] Committed atomic transaction for ${payload.spanIds.length} slice(s) of source ${payload.sourceId}.`,
  );
}
