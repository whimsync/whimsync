import { and, db, desc, eq, inArray, or, schema, sql } from "@whimsync/db";
import { retrievableClaims } from "@whimsync/retrieval";
import type { z } from "zod";
import type { ProfileSchema } from "../schemas/read";
import type { WorkspaceScope } from "../types";
import { openConflicts } from "./conflictService";

const claims = schema.memoryClaims;
type Kind = (typeof schema.claimKindEnum.enumValues)[number];
type ProfileQuery = Omit<z.infer<typeof ProfileSchema>, "workspace">;

/** Sections in the order they are written, and in which they get their turn. */
const SECTIONS: [Kind, string][] = [
  ["preference", "Preferences"],
  ["decision", "Decisions"],
  ["goal", "Goals"],
  ["fact", "Facts"],
];
/** Newest memories considered per section. */
const MAX_PER_SECTION = 200;
const DISPUTED = " (disputed: another memory disagrees)";

export class ProfileService {
  /**
   * The workspace's current memories as text for a prompt, within `maxLength`
   * characters. Sections take turns adding their newest memory, so many facts
   * cannot crowd out the rest. One that does not fit is passed over.
   */
  async get(scope: WorkspaceScope, { maxLength }: ProfileQuery) {
    const generatedAt = new Date();
    const current = retrievableClaims(scope.workspaceId);
    const [[total], ...sections] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(claims)
        .where(current),
      ...SECTIONS.map(([kind]) =>
        db
          .select({ id: claims.id, content: claims.content })
          .from(claims)
          .where(
            and(eq(claims.orgId, scope.orgId), current, eq(claims.kind, kind)),
          )
          .orderBy(desc(claims.recordedAt), desc(claims.id))
          .limit(MAX_PER_SECTION),
      ),
    ]);
    const disputed = await this.disputedIds(
      scope,
      sections.flat().map((memory) => memory.id),
    );

    const chosen = SECTIONS.map(([kind, title], index) => ({
      kind,
      header: `## ${title}`,
      queue: sections[index] ?? [],
      lines: [] as string[],
      memories: [] as { id: string; kind: Kind; hasConflict: boolean }[],
    }));
    let length = 0;
    for (let turn = 0; turn < MAX_PER_SECTION; turn++) {
      for (const section of chosen) {
        const memory = section.queue[turn];
        if (!memory) continue;
        const hasConflict = disputed.has(memory.id);
        // One line each, so a memory cannot add a heading or a list item
        const line = `- ${memory.content.trim().replace(/\s+/g, " ")}${hasConflict ? DISPUTED : ""}`;
        // Each line ends one, and a section starts after an empty line
        const cost =
          line.length +
          1 +
          (section.lines.length === 0 ? section.header.length + 2 : 0);
        if (length + cost > maxLength) continue;
        length += cost;
        section.lines.push(line);
        section.memories.push({
          id: memory.id,
          kind: section.kind,
          hasConflict,
        });
      }
    }

    const written = chosen.filter((section) => section.lines.length > 0);
    return {
      text: written
        .map(({ header, lines }) => [header, ...lines].join("\n"))
        .join("\n\n"),
      // In the order of the text
      memories: written.flatMap((section) => section.memories),
      totalMemories: total?.count ?? 0,
      generatedAt,
    };
  }

  /** Those of `ids` in an open conflict. */
  private async disputedIds(scope: WorkspaceScope, ids: string[]) {
    if (ids.length === 0) return new Set<string>();
    const edges = schema.memoryRelationships;
    const rows = await db
      .select({ a: edges.sourceClaimId, b: edges.targetClaimId })
      .from(edges)
      .where(
        and(
          openConflicts(scope),
          or(
            inArray(edges.sourceClaimId, ids),
            inArray(edges.targetClaimId, ids),
          ),
        ),
      );
    return new Set(rows.flatMap((row) => [row.a, row.b]));
  }
}

export const profileService = new ProfileService();
