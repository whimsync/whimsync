import { createHash } from "node:crypto";
import { CHUNK_SIZE } from "./types";

/** Line endings and surrounding whitespace never make content differ. */
export const normalizeContent = (text: string) =>
  text.replace(/\r\n/g, "\n").trim();

/** A source's ingestion texts, normalized and newline-joined. */
export const joinedContent = (texts: string[]) =>
  texts.map(normalizeContent).join("\n");

/** SHA-256 of `joinedContent`. */
export function sourceContentHash(texts: string[]): string {
  return createHash("sha256").update(joinedContent(texts)).digest("hex");
}

/** Only plain prose is merged: other formats are split along their structure. */
export function isCoalescable(fileExtension: string | undefined): boolean {
  return ["", ".txt", ".md", ".markdown"].includes(
    (fileExtension ?? "").toLowerCase(),
  );
}

/**
 * Splits appended text into the part that fills the tail chunk (up to
 * `CHUNK_SIZE`, broken at a line or word boundary) and the overflow.
 */
export function splitForTail(
  tailLength: number,
  incoming: string,
): { head: string; rest: string } {
  // One character is taken by the newline joining tail and head
  const room = CHUNK_SIZE - tailLength - 1;
  if (incoming.length <= room) return { head: incoming, rest: "" };
  if (room <= 0) return { head: "", rest: incoming };
  let cut = incoming.lastIndexOf("\n", room);
  if (cut <= 0) cut = incoming.lastIndexOf(" ", room);
  if (cut <= 0) return { head: "", rest: incoming };
  return {
    head: incoming.slice(0, cut).trimEnd(),
    rest: incoming.slice(cut).trimStart(),
  };
}
