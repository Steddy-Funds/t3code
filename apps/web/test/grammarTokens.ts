import type { ThemedToken } from "@pierre/diffs";

import { DIFF_THEME_NAMES } from "~/lib/diffRendering";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";

type ExplainedToken = ThemedToken & {
  explanation?: ReadonlyArray<{ scopes: ReadonlyArray<{ scopeName: string }> }>;
};

export interface GrammarToken {
  readonly content: string;
  readonly scopes: ReadonlyArray<string>;
  /** One colour per diff theme, as the theme writes it. */
  readonly colors: ReadonlyArray<string>;
}

/**
 * Tokens with the TextMate scopes behind them. Only grammar-backed (Shiki) languages, such as
 * the custom ones, report scopes; the Highlights lexers report none.
 */
export async function grammarTokens(
  language: string,
  code: string,
): Promise<ReadonlyArray<GrammarToken>> {
  const highlighter = await getSyntaxHighlighterPromise(language);
  const byTheme = Object.values(DIFF_THEME_NAMES).map((theme) => {
    // Shiki reads includeExplanation; the Highlights-facing type doesn't declare it.
    const options = { lang: language, theme, includeExplanation: true };
    return highlighter.codeToTokens(code, options).tokens.flat() as ReadonlyArray<ExplainedToken>;
  });
  const [first = []] = byTheme;
  return first.map((token, index) => ({
    content: token.content,
    scopes: token.explanation?.flatMap((part) => part.scopes.map((scope) => scope.scopeName)) ?? [],
    colors: byTheme.map((tokens) => tokens[index]?.color ?? ""),
  }));
}

export function grammarToken(tokens: ReadonlyArray<GrammarToken>, content: string): GrammarToken {
  const token = tokens.find((candidate) => candidate.content.trim() === content);
  if (!token) throw new Error(`No token reads "${content}"`);
  return token;
}
