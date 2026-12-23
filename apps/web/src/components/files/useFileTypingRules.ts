import { getFiletypeFromFileName } from "@pierre/diffs";
import type { EditorOptions } from "@pierre/diffs/edit";
import { useEffect, useState, type CSSProperties } from "react";

type FileTypingOptions = Pick<
  EditorOptions<"file", unknown, undefined>,
  "typing" | "onChange" | "languageCommentConfig"
>;

interface FileTypingRules {
  readonly editorOptions: FileTypingOptions;
  readonly surfaceStyle: CSSProperties;
}

const TSP_PATH = /\.tspx?$/i;

async function loadTypingRules(path: string): Promise<FileTypingRules> {
  const tsp = await import("@t3tools/client-runtime/tsp-typing");
  const language = tsp.tspLanguageOfPath(path)!;
  const { typing, onChange } = tsp.createTspTyping(language);
  return {
    editorOptions: {
      typing,
      onChange,
      languageCommentConfig: { [getFiletypeFromFileName(path)]: tsp.tspComments(language) },
    },
    // The editor reads its Tab and Backspace width from the surface's tab-size.
    surfaceStyle: { "--diffs-tab-size": tsp.TSP_INDENT_WIDTH } as CSSProperties,
  };
}

/**
 * Typing rules for a file whose language ships a rule file (TSP today), loaded on first use.
 * Editing waits for them so the editor starts with its rules; a failed load leaves the defaults.
 */
export function useFileTypingRules(path: string) {
  const hasRules = TSP_PATH.test(path);
  const [loaded, setLoaded] = useState<{ path: string; rules: FileTypingRules | null } | null>(
    null,
  );
  const current = loaded?.path === path ? loaded : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the language's rule module on demand
  useEffect(() => {
    if (!hasRules || current !== null) return;
    let cancelled = false;
    const settle = (rules: FileTypingRules | null) => {
      if (!cancelled) setLoaded({ path, rules });
    };
    loadTypingRules(path).then(settle, () => settle(null));
    return () => {
      cancelled = true;
    };
  }, [current, hasRules, path]);

  return {
    ready: !hasRules || current !== null,
    rules: current?.rules ?? undefined,
  };
}
