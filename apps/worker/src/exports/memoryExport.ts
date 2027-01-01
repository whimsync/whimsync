import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EXPORTS_ROOT, exportKey } from "@whimsync/core";
import {
  and,
  asc,
  db,
  eq,
  gt,
  inArray,
  lt,
  ne,
  or,
  schema,
  sql,
} from "@whimsync/db";
import { retrievableClaims } from "@whimsync/retrieval";

const { chunks, evidence, memoryClaims, memoryRelationships, sources } = schema;
const jobs = schema.exports;

const PAGE_SIZE = 500;
const KEEP_FILE_DAYS = 7;
const KEEP_ROW_DAYS = 30;
/** An export this old lost its job, and would block the next one. */
const STUCK_HOURS = 6;
const EXPORT_KEY =
  /^exports\/[^/]+\/[^/]+\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;

type Export = typeof jobs.$inferSelect;

export interface ExportStorage {
  uploadFromPath(key: string, path: string, type: string): Promise<void>;
  deleteObjects(keys: string[]): Promise<void>;
  listObjects(prefix: string): AsyncIterable<{ key: string }>;
}

function groupBy<Row, Item>(
  rows: Row[],
  key: (row: Row) => string,
  item: (row: Row) => Item,
): Map<string, Item[]> {
  const groups = new Map<string, Item[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(item(row));
    else groups.set(key(row), [item(row)]);
  }
  return groups;
}

/**
 * Pages of a workspace's memories, one JSON object per line. They all come
 * from one snapshot, whatever changes meanwhile. Never pending memories.
 */
export async function* exportLines(
  { workspaceId, includeInactive }: Export,
  tx: Pick<typeof db, "select">,
  pageSize = PAGE_SIZE,
): AsyncGenerator<{ text: string; count: number }> {
  let after: string | undefined;
  for (;;) {
    const page = await tx
      .select({
        id: memoryClaims.id,
        content: memoryClaims.content,
        kind: memoryClaims.kind,
        status: sql<string>`CASE WHEN ${memoryClaims.status} = 'active' AND ${memoryClaims.forgetAfter} <= now() THEN 'expired' ELSE ${memoryClaims.status}::text END`,
        retractionReason: memoryClaims.retractionReason,
        confidence: memoryClaims.confidence,
        categories: memoryClaims.categories,
        isUserCorrection: memoryClaims.isUserCorrection,
        metadata: memoryClaims.metadata,
        occurredAt: memoryClaims.occurredAt,
        forgetAfter: memoryClaims.forgetAfter,
        recordedAt: memoryClaims.recordedAt,
        updatedAt: memoryClaims.updatedAt,
        source: {
          id: sources.id,
          customId: sources.customId,
          title: sources.title,
        },
      })
      .from(memoryClaims)
      .innerJoin(sources, eq(sources.id, memoryClaims.sourceId))
      .where(
        and(
          eq(memoryClaims.workspaceId, workspaceId),
          includeInactive
            ? ne(memoryClaims.status, "pending_review")
            : retrievableClaims(workspaceId),
          after ? gt(memoryClaims.id, after) : undefined,
        ),
      )
      .orderBy(asc(memoryClaims.id))
      .limit(pageSize);
    if (page.length === 0) return;
    const ids = page.map((memory) => memory.id);

    const quotes = await tx
      .select({
        memoryId: evidence.claimId,
        excerpt: evidence.excerpt,
        chunkId: evidence.chunkId,
        sourceId: chunks.sourceId,
        startOffset: evidence.startOffset,
        endOffset: evidence.endOffset,
      })
      .from(evidence)
      .innerJoin(chunks, eq(chunks.id, evidence.chunkId))
      .where(
        and(
          inArray(evidence.claimId, ids),
          eq(chunks.workspaceId, workspaceId),
        ),
      )
      .orderBy(
        asc(chunks.sourceId),
        asc(chunks.chunkIndex),
        asc(evidence.startOffset),
        asc(evidence.id),
      );
    const links = await tx
      .select({
        newer: memoryRelationships.sourceClaimId,
        older: memoryRelationships.targetClaimId,
        reason: memoryRelationships.reason,
        replacedAt: memoryRelationships.txCreatedAt,
      })
      .from(memoryRelationships)
      .where(
        and(
          eq(memoryRelationships.workspaceId, workspaceId),
          eq(memoryRelationships.relation, "UPDATES"),
          or(
            inArray(memoryRelationships.sourceClaimId, ids),
            inArray(memoryRelationships.targetClaimId, ids),
          ),
        ),
      )
      .orderBy(asc(memoryRelationships.txCreatedAt));

    const quotesOf = groupBy(
      quotes,
      (q) => q.memoryId,
      ({ memoryId: _, ...quote }) => quote,
    );
    const link = (memoryId: string, l: (typeof links)[number]) => ({
      memoryId,
      reason: l.reason,
      replacedAt: l.replacedAt,
    });
    const replaces = groupBy(
      links,
      (l) => l.newer,
      (l) => link(l.older, l),
    );
    const replacedBy = groupBy(
      links,
      (l) => l.older,
      (l) => link(l.newer, l),
    );
    const lines = page.map((memory) =>
      JSON.stringify({
        ...memory,
        quotes: quotesOf.get(memory.id) ?? [],
        replaces: replaces.get(memory.id) ?? [],
        replacedBy: replacedBy.get(memory.id) ?? [],
      }),
    );
    yield { text: `${lines.join("\n")}\n`, count: page.length };
    if (page.length < pageSize) return;
    after = ids.at(-1);
  }
}

/**
 * Runs one export. The memories go to a temporary file first, so neither
 * memory nor the snapshot's transaction depends on the upload.
 */
export async function runExport(
  id: string,
  storage: ExportStorage,
): Promise<void> {
  const [job] = await db
    .update(jobs)
    .set({ status: "running" })
    // Also `running`: a retry after a crash
    .where(and(eq(jobs.id, id), inArray(jobs.status, ["queued", "running"])))
    .returning();
  if (!job) return;

  const dir = await mkdtemp(join(tmpdir(), "whimsync-export-"));
  try {
    const path = join(dir, "memories.jsonl");
    let memoryCount = 0;
    await db.transaction(
      async (tx) => {
        async function* text() {
          for await (const page of exportLines(job, tx)) {
            memoryCount += page.count;
            yield page.text;
          }
        }
        await pipeline(Readable.from(text()), createWriteStream(path));
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    const { size } = await stat(path);
    const key = exportKey(job);
    await storage.uploadFromPath(key, path, "application/x-ndjson");
    const [done] = await db
      .update(jobs)
      .set({
        status: "completed",
        sizeBytes: size,
        memoryCount,
        completedAt: sql`now()`,
        expiresAt: sql`now() + make_interval(days => ${KEEP_FILE_DAYS})`,
      })
      .where(and(eq(jobs.id, id), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    // The workspace was deleted, or the export given up, meanwhile
    if (!done) await storage.deleteObjects([key]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function failExport(id: string): Promise<void> {
  await db
    .update(jobs)
    .set({
      status: "failed",
      errorMessage: "The export could not be created. Please try again.",
      completedAt: sql`now()`,
    })
    .where(and(eq(jobs.id, id), inArray(jobs.status, ["queued", "running"])));
}

/**
 * Fails exports that lost their job, and deletes old rows and every file that
 * expired or whose row is gone (with its workspace, for example).
 */
export async function cleanUpExports(
  storage: ExportStorage,
  batchSize = 200,
): Promise<number> {
  await db
    .update(jobs)
    .set({
      status: "failed",
      errorMessage: "The export did not finish. Please try again.",
      completedAt: sql`now()`,
    })
    .where(
      and(
        inArray(jobs.status, ["queued", "running"]),
        lt(jobs.createdAt, sql`now() - make_interval(hours => ${STUCK_HOURS})`),
      ),
    );
  await db
    .delete(jobs)
    .where(
      lt(jobs.createdAt, sql`now() - make_interval(days => ${KEEP_ROW_DAYS})`),
    );

  let deleted = 0;
  let batch = new Map<string, string>();
  const flush = async () => {
    if (batch.size === 0) return;
    const kept = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          inArray(jobs.id, [...batch.keys()]),
          or(
            inArray(jobs.status, ["queued", "running"]),
            and(eq(jobs.status, "completed"), gt(jobs.expiresAt, sql`now()`)),
          ),
        ),
      );
    for (const { id } of kept) batch.delete(id);
    await storage.deleteObjects([...batch.values()]);
    deleted += batch.size;
    batch = new Map();
  };
  for await (const { key } of storage.listObjects(EXPORTS_ROOT)) {
    const id = EXPORT_KEY.exec(key)?.[1];
    if (id) batch.set(id, key);
    if (batch.size >= batchSize) await flush();
  }
  await flush();
  return deleted;
}
