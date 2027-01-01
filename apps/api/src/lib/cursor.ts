import { and, type Column, desc, lte, type SQL, sql } from "@whimsync/db";
import { z } from "zod";

/** Position of the last row of a page, in a newest-first list. */
export interface PageCursor {
  at: string;
  id: string;
}

// Microseconds, as Postgres stores them. A JavaScript `Date` drops them, which
// would skip or repeat rows written within the same millisecond.
const CursorSchema = z.tuple([
  // Postgres has no year 0
  z.iso.datetime({ precision: 6 }).refine((at) => !at.startsWith("0000")),
  z.uuid(),
]);

/** The opaque `cursor` query parameter. */
export const CursorParamSchema = z
  .string()
  .max(200)
  .transform((raw, ctx): PageCursor => {
    try {
      const json = Buffer.from(raw, "base64url").toString("utf8");
      const [at, id] = CursorSchema.parse(JSON.parse(json));
      return { at, id };
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid cursor" });
      return z.NEVER;
    }
  });

/** Selects a timestamp column in the precision a cursor needs. */
export const cursorTime = (column: Column) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const newestFirst = (time: Column, id: Column) => [desc(time), desc(id)];

/** Rows after the cursor in `newestFirst` order. */
export function afterCursor(
  time: Column,
  id: Column,
  cursor: PageCursor | undefined,
): SQL | undefined {
  if (!cursor) return undefined;
  return and(
    // Implied by the row comparison, but an index on `time` alone can use it
    lte(time, sql`${cursor.at}::timestamptz`),
    sql`(${time}, ${id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`,
  );
}

/**
 * Splits rows queried with `limit + 1` into a page and the cursor of the next
 * one, which is null on the last page.
 */
export function toPage<Row extends { id: string; cursorAt: string }>(
  rows: Row[],
  limit: number,
) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ cursorAt: _, ...item }) => item),
    nextCursor:
      last && rows.length > limit
        ? Buffer.from(JSON.stringify([last.cursorAt, last.id])).toString(
            "base64url",
          )
        : null,
  };
}
