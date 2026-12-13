// Types for the vendored tsp-editing.mjs, written in T3 from the module's JSDoc and docs/editing.md.

export interface TspPosition {
  line: number;
  character: number;
}

/** An auto-inserted closer the handler tracks between keys, by offset into the text it was given. */
export interface TspAutoPair {
  start: number;
  end: number;
  open: string;
  close: string;
  consumed: number;
}

export interface TspKeyResult {
  text: string;
  caret: TspPosition;
  autoPairs: TspAutoPair[];
}

/** `key` is the typed text, `"\n"` for Enter or `"Backspace"`. `lines` is the text before the key. */
export type TspKeyHandler = (
  lines: string[],
  at: TspPosition,
  key: string,
  autoPairs?: TspAutoPair[],
) => TspKeyResult;

export function createKeyHandler(
  rules: unknown,
  language?: "tsp" | "tspx",
  options?: { tabSize?: number; insertSpaces?: boolean; eol?: string },
): TspKeyHandler;
