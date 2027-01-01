import { z } from "zod";

/** Where to read the change log from. */
export interface ChangesSince {
  /** Absent for a plain time, which starts at the first change from then on. */
  position?: number;
  /** Nothing older is unread, so it tells whether entries may be gone. */
  at: Date;
}

const TimeSchema = z.iso.datetime({ offset: true });
const CursorSchema = z.tuple([z.int().min(0), TimeSchema]);

export const encodeChangeCursor = ({ position, at }: Required<ChangesSince>) =>
  Buffer.from(JSON.stringify([position, at.toISOString()])).toString(
    "base64url",
  );

/** The `since` query parameter: an ISO 8601 time, or a cursor. */
export const ChangesSinceSchema = z
  .string()
  .max(200)
  .transform((raw, ctx): ChangesSince => {
    const time = TimeSchema.safeParse(raw);
    if (time.success) return { at: new Date(time.data) };
    try {
      const json = Buffer.from(raw, "base64url").toString("utf8");
      const [position, at] = CursorSchema.parse(JSON.parse(json));
      return { position, at: new Date(at) };
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "Must be an ISO 8601 time with a time zone, or a nextCursor",
      });
      return z.NEVER;
    }
  });
