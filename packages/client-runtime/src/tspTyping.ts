import {
  compileTypingRules,
  createTypingSession,
  type OnTypeContext,
  type OnTypeEdits,
  type TypingDocument,
  type TypingEdit,
  type TypingPosition,
  type TypingRules,
} from "./editing/typingRules";
import editing from "./tspEditing/tsp-editing.json";

// The rule file is vendored from TSP: tspEditing/README.md names the commit.
// breakPipe and trailingComma port TSP's editors/vscode/src/typing.ts, which imports `vscode`.
// Once TSP ships them without it, vendor that module in place of this port.

export type TspLanguage = "tsp" | "tspx";

const { pipeBreak: pipe, brokenList: list } = editing;
const source = new RegExp(pipe.source);
const stage = new RegExp(pipe.stage);
const plain = new RegExp(pipe.plainStage);
const item = new RegExp(list.item);
const opener = new RegExp(list.open);
const control = new RegExp(list.control);

/**
 * The instant path only edits unambiguous TSP: a line whose code starts outside strings and
 * comments. VS Code's port scans up to 64 Ki of prefix with a regex for this; the editor's
 * tokenizer already knows, at no cost per key. Unlike the scan it does not skip JSX or
 * `<?lang ?>` blocks.
 */
function inCode(context: OnTypeContext, document: TypingDocument, line: number): boolean {
  const text = document.lineAt(line);
  return !context.inStringOrComment(line, text.length - text.trimStart().length);
}

function breakPipe(
  document: TypingDocument,
  at: TypingPosition,
  context: OnTypeContext,
): TypingEdit[] {
  const tabSize = context.indentWidth;
  const line = document.lineAt(at.line);
  if (line.length !== at.character || !line.endsWith(pipe.operator)) return [];
  const indent = /^\s*/.exec(line)![0];
  const parts = line
    .trimStart()
    .split(pipe.operator)
    .map((part) => part.trim());
  const stages = parts.slice(1, -1);
  if (!source.test(parts[0]!) || !stages.every((candidate) => stage.test(candidate))) return [];
  const processing = stages.some((candidate) => !plain.test(candidate));
  const columns = Array.from(line).reduce(
    (column, char) => column + (char === "\t" ? tabSize - (column % tabSize) : 1),
    0,
  );
  if (columns <= pipe.maxColumns && !(processing && parts.length - 1 >= pipe.processingStages)) {
    return [];
  }
  if (!inCode(context, document, at.line)) return [];
  const continuation = indent + " ".repeat(tabSize);
  // Replace just the horizontal space before each operator. The caret stays
  // after the operator the writer typed, even if the line already has spaces.
  return Array.from(line.matchAll(/[ \t]*\|>/g), (match) => ({
    range: {
      start: { line: at.line, character: match.index },
      end: { line: at.line, character: match.index + match[0].length - pipe.operator.length },
    },
    newText: "\n" + continuation,
  }));
}

function trailingComma(
  document: TypingDocument,
  at: TypingPosition,
  context: OnTypeContext,
): TypingEdit[] {
  if (at.line < 2 || document.lineAt(at.line).trim()) return [];
  const previous = document.lineAt(at.line - 1);
  if (!item.test(previous) || /^\s*/.exec(previous)![0].length === 0) return [];
  // Recognise a single simple item or an existing series of comma-ended
  // siblings. Grouping, indexing and record properties can require other punctuation.
  let n = at.line - 2;
  while (
    n >= 0 &&
    at.line - n <= list.maxLookbackLines &&
    document.lineAt(n).trimEnd().endsWith(",")
  ) {
    n--;
  }
  if (n < 0 || at.line - n > list.maxLookbackLines) return [];
  const head = document.lineAt(n);
  if (!opener.test(head) || control.test(head) || !inCode(context, document, at.line - 1)) {
    return [];
  }
  const end = { line: at.line - 1, character: previous.trimEnd().length };
  return [{ range: { start: end, end }, newText: "," }];
}

const tspOnType: OnTypeEdits = (document, position, key, context) => {
  if (key === "\n") return trailingComma(document, position, context);
  if (key === ">") return breakPipe(document, position, context);
  return [];
};

type EnterGroup = keyof typeof editing.enter;

function languageRules(language: TspLanguage): TypingRules {
  const { config, enter } = editing.languages[language];
  return compileTypingRules(
    {
      onEnterRules: enter.flatMap((group) => editing.enter[group as EnterGroup]),
      indentationRules: editing.indentationRules,
      autoClosingPairs: config.autoClosingPairs,
      autoCloseBefore: "autoCloseBefore" in config ? config.autoCloseBefore : undefined,
    },
    { indentWidth: editing.indentWidth, onType: tspOnType },
  );
}

const rulesByLanguage = new Map<TspLanguage, TypingRules>();

export function tspTypingRules(language: TspLanguage): TypingRules {
  let rules = rulesByLanguage.get(language);
  if (rules === undefined) {
    rules = languageRules(language);
    rulesByLanguage.set(language, rules);
  }
  return rules;
}

/** `.tsp` is TSP; `.tspx`, whatever its inner extension, is a TSP template. */
export function tspLanguageOfPath(path: string): TspLanguage | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".tspx")) return "tspx";
  if (lower.endsWith(".tsp")) return "tsp";
  return undefined;
}

export const TSP_INDENT_WIDTH = editing.indentWidth;

/** The comment tokens; TSP has no line comment, so the line toggle wraps lines in block comments. */
export function tspComments(language: TspLanguage): {
  readonly lineComment: string | null;
  readonly blockComment: readonly [open: string, close: string];
} {
  const { comments } = editing.languages[language].config;
  const [open, close] = comments.blockComment;
  return {
    lineComment: "lineComment" in comments ? String(comments.lineComment) : null,
    blockComment: [open!, close!],
  };
}

/** A fresh session per editor, so auto-closed pairs never leak between files. */
export function createTspTyping(language: TspLanguage) {
  return createTypingSession(tspTypingRules(language));
}
