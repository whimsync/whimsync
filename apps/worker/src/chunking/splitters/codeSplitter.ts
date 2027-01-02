import {
  chunk as codeChunk,
  detectLanguage as detectAstLanguage,
  type Language,
} from "code-chunk";
import { CHUNK_SIZE, type ChunkItem } from "../types";
import { splitPlainText } from "./plainTextSplitter";

const AST_LANGUAGES = new Set<Language>([
  "typescript",
  "javascript",
  "python",
  "rust",
  "go",
  "java",
]);

const AST_ALIASES: Record<string, Language> = {
  golang: "go",
};

/** Maps a fence tag or language name to a `code-chunk` AST language, or null. */
export function resolveAstLanguage(language: string): Language | null {
  const normalized = language.trim().toLowerCase();
  if (!normalized) return null;
  if (AST_LANGUAGES.has(normalized as Language)) return normalized as Language;
  if (normalized in AST_ALIASES) return AST_ALIASES[normalized];
  return detectAstLanguage(`snippet.${normalized}`);
}

/**
 * Splits pure code files using AST-aware code-chunk with contextualized signatures.
 * Automatically falls back to plain text splitting if the language is unsupported
 * by `code-chunk` or AST parsing fails.
 */
export async function splitPureCode(
  codeText: string,
  language: string,
  maxChunkSize: number = CHUNK_SIZE,
): Promise<ChunkItem[]> {
  const astLanguage = resolveAstLanguage(language);
  if (!astLanguage) {
    return splitPlainText(codeText, maxChunkSize, 0);
  }
  console.log(
    `[CodeSplitter] Splitting pure code (${codeText.length} chars) as language '${astLanguage}' using code-chunk AST (maxChunkSize=${maxChunkSize})`,
  );
  try {
    const astChunks = await codeChunk(`snippet.${astLanguage}`, codeText, {
      language: astLanguage,
      maxChunkSize,
      contextMode: "full",
      siblingDetail: "signatures",
    });

    if (!astChunks || astChunks.length === 0) {
      console.log(
        `[CodeSplitter] AST returned 0 chunks; retaining code as single chunk`,
      );
      return [{ text: codeText, headingPath: null }];
    }

    console.log(
      `[CodeSplitter] Successfully generated ${astChunks.length} contextualized AST chunk(s)`,
    );

    return astChunks.map(
      (c: { contextualizedText?: string; text: string }) => ({
        text: c.contextualizedText || c.text,
        headingPath: null,
      }),
    );
  } catch (err) {
    console.warn(
      `[CodeSplitter] AST code-chunk failed for ${language}: ${(err as Error).message}. Falling back to plain text.`,
    );
    return splitPlainText(codeText, maxChunkSize, 0);
  }
}
