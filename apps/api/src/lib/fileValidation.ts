import { fileTypeFromStream } from "file-type";

export function getExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx === -1 ? "" : filename.slice(idx).toLowerCase();
}

/** True when the whole file is valid UTF-8 without NUL bytes. Reads it as a stream. */
export async function isTextLike(file: File): Promise<boolean> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of file.stream()) {
      if (chunk.includes(0)) return false;
      decoder.decode(chunk, { stream: true });
    }
    // Flush: rejects a file that ends in the middle of a character
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

export async function matchesMagicBytes(
  file: File,
  expectedMimes: string[],
): Promise<boolean> {
  const detected = await fileTypeFromStream(file.stream());
  return !!detected && expectedMimes.includes(detected.mime);
}
