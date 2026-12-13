import "@t3tools/client-runtime/assembly-highlighting";
import "@t3tools/client-runtime/tsp-highlighting";
import {
  getSharedHighlighter,
  setCustomExtension,
  type DiffsHighlighter,
  type HighlighterTypes,
  type SupportedLanguages,
  withEmbeddedLanguages,
} from "@pierre/diffs";

import { ALL_DIFF_THEME_NAMES } from "./diffRendering";

// Highlights has no lexer for these dialects, so they use their base language's.
setCustomExtension("luau", "lua");
setCustomExtension("xsl", "xml");
setCustomExtension("xslt", "xml");

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

/**
 * A highlighter with `language` loaded. Pass the code too when it may embed other languages
 * (a TSP `<?python ?>` block): those load only when the code uses them.
 */
export function getSyntaxHighlighterPromise(
  language: string,
  code?: string,
): Promise<DiffsHighlighter> {
  const langs = withEmbeddedLanguages([language], code);
  const key = langs.join(",");
  const cached = highlighterPromiseCache.get(key);
  if (cached) return cached;

  const promise = getSharedHighlighter({
    // Every palette, so switching theme or appearance never needs a new highlighter.
    themes: [...ALL_DIFF_THEME_NAMES],
    langs: langs as SupportedLanguages[],
    preferredHighlighter: PREFERRED_HIGHLIGHTER,
  }).catch((error) => {
    if (language === "text") {
      highlighterPromiseCache.delete(key);
      throw error;
    }
    return getSyntaxHighlighterPromise("text");
  });
  highlighterPromiseCache.set(key, promise);
  return promise;
}
