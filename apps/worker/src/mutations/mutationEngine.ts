import type {
  CognitiveExtractionPayload,
  ProposedMutation,
} from "@whimsync/core";
import { and, asc, db, eq, inArray, schema, sql } from "@whimsync/db";
import { markSpansConsolidated } from "../services/dreamProgress";

/**
 * Mutation Evaluation & Atomic Status Transition
 *
 * Executes a single atomic database transaction applying proposed mutations against candidate claims,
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
  for (const claim of payload.extractedClaims) {
    tempIdToUUID.set(claim.tempId, claim.id);
  }

  // Also pre-seed known candidate claims so edges between old and new resolve cleanly
  for (const candidate of payload.candidateClaims) {
    tempIdToUUID.set(candidate.id, candidate.id);
  }

  await db.transaction(async (tx) => {
    // Lock every claim this unit changes in ID order, as an append's metadata
    // sync does, so transactions sharing claims cannot deadlock
    const changedClaimIds = [
      ...payload.mutations.map((m) => m.targetClaimId),
      ...payload.extractedClaims.map((c) => c.id),
    ];
    if (changedClaimIds.length > 0) {
      await tx
        .select({ id: schema.memoryClaims.id })
        .from(schema.memoryClaims)
        .where(
          and(
            eq(schema.memoryClaims.workspaceId, payload.workspaceId),
            inArray(schema.memoryClaims.id, changedClaimIds),
          ),
        )
        .orderBy(asc(schema.memoryClaims.id))
        .for("no key update");
    }

    // 1. Supersede existing active candidate claims targeted by update/delete mutations
    const appliedUpdates: ProposedMutation[] = [];
    for (const mutation of payload.mutations) {
      const [superseded] = await tx
        .update(schema.memoryClaims)
        .set({ status: "superseded", updatedAt: new Date() })
        .where(
          and(
            eq(schema.memoryClaims.id, mutation.targetClaimId),
            eq(schema.memoryClaims.workspaceId, payload.workspaceId),
            eq(schema.memoryClaims.status, "active"),
          ),
        )
        .returning({ id: schema.memoryClaims.id });

      if (mutation.action === "update" && superseded) {
        appliedUpdates.push(mutation);
      }
    }

    // 2. Activate the pending claims persisted for this unit.
    if (payload.extractedClaims.length > 0) {
      await tx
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
        );
    }

    // 2b. Link replacement claims to the candidates they superseded.
    const updateEdges = [];
    for (const mutation of appliedUpdates) {
      const replacementUUID = mutation.replacementTempId
        ? tempIdToUUID.get(mutation.replacementTempId)
        : undefined;
      if (!replacementUUID || replacementUUID === mutation.targetClaimId) {
        continue;
      }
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
    const evidenceToInsert = [];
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
      const sourceUUID = tempIdToUUID.get(rel.sourceTempId);
      const targetUUID =
        tempIdToUUID.get(rel.targetIdOrTempId) ?? rel.targetIdOrTempId;

      if (sourceUUID && targetUUID && sourceUUID !== targetUUID) {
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

    // 5. Upsert subject entities and insert quintuplets
    for (const er of payload.entityRelationships) {
      const sourceUUID = tempIdToUUID.get(er.sourceTempId);
      if (!sourceUUID) {
        continue;
      }

      const [subject] = await tx
        .insert(schema.entities)
        .values({
          ...scope,
          canonicalName: er.subject.trim(),
          normalizedName: schema.normalizeEntityName(er.subject),
        })
        .onConflictDoUpdate({
          target: [schema.entities.workspaceId, schema.entities.normalizedName],
          set: { lastSeenAt: sql`now()`, updatedAt: sql`now()` },
        })
        .returning({ id: schema.entities.id });

      await tx.insert(schema.entityRelationships).values({
        ...scope,
        subjectEntityId: subject.id,
        predicate: er.predicate,
        objectEntityId: null,
        objectLiteral: er.object,
        context: er.context,
        reason: er.reason,
        sourceClaimId: sourceUUID,
        confidence: 1.0,
        validAt: new Date(),
      });
    }

    // 6. Mark the unit's chunks consolidated
    await markSpansConsolidated(tx, payload.spanIds);
  });

  console.log(
    `[MutationEngine] Committed atomic transaction for ${payload.spanIds.length} slice(s) of source ${payload.sourceId}.`,
  );
}
