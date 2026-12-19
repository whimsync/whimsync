export { CHUNK_SIZE } from "@whimsync/core";

export interface ChunkItem {
  text: string;
  headingPath?: string | null;
  // Length of the heading path prepended to `text` (Markdown only). Offsets
  // locate the rest of `text`, which is verbatim in the source.
  headingPrefixLength?: number;
  chunkStartOffset?: number | null;
  chunkEndOffset?: number | null;
  // Set by calculateChunkOffsets when the span is estimated, not matched exactly
  offsetsApproximate?: boolean;
}

export interface HeaderSplitSection {
  content: string;
  headingPath: string | null;
  // The headings that make up `headingPath`, outermost first
  headings: string[];
}

export interface InsertedChunkRecord {
  id: string;
  orgId: string;
  workspaceId: string;
  sourceId: string;
  ingestionId: string;
  rawText: string;
  chunkIndex: number;
  chunkStartOffset: number;
  chunkEndOffset: number;
  offsetsApproximate: boolean;
  headingPath: string | null;
}

/** A chunk after `calculateChunkOffsets`: both offsets are always set. */
export type PositionedChunk = ChunkItem & {
  chunkStartOffset: number;
  chunkEndOffset: number;
  offsetsApproximate: boolean;
};

/** A chunk of an earlier ingestion of identical bytes. */
export type ReusableChunk = ChunkItem & { embedding: number[] };

/** The source's last chunk, which an append may grow. */
export interface TailChunk {
  id: string;
  rawText: string;
  headingPath: string | null;
  status: "pending" | "processing" | "completed" | "failed";
  chunkEndOffset: number;
  offsetsApproximate: boolean;
  /** Every text in it came from a format that may be merged into. */
  coalescable: boolean;
}

export interface TailUpdate {
  id: string;
  rawText: string;
  chunkEndOffset: number;
  offsetsApproximate: boolean;
  embedding: number[];
  /** Where the appended slice starts within `rawText`. */
  sliceStart: number;
}

/** `sources.content_length` and `content_hash`; null when not known. */
export interface SourceContent {
  length: number | null;
  hash: string | null;
}

export interface AppendContext {
  contentLength: number | null;
  contentHash: string | null;
  tail: TailChunk | null;
  contributions: { rawText: string | null; storageKey: string | null }[];
}
