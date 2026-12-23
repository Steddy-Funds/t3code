import type { CodePosition, EditPredictionEdit } from "@t3tools/contracts";
import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import type { CodeEdit } from "~/components/code/useCodeBuffer";
import type { TabCompletionFailure } from "~/components/code/useEditPrediction";
import { languageOfInfoString } from "~/composer-code-languages";

const AUTO_PAIRS: ReadonlySet<string> = new Set(["()", "[]", "{}", '""', "''", "``", "<>"]);

export type TspBlockLanguage = "tsp" | "tspx";

/** The ```tsp block holding the caret: its node position, language and index among such blocks. */
export interface TspBlockAtCaret {
  readonly pos: number;
  readonly language: TspBlockLanguage;
  readonly index: number;
  readonly node: ProseMirrorNode;
}

export function tspLanguageOf(node: ProseMirrorNode): TspBlockLanguage | undefined {
  if (node.type.spec.code !== true) return undefined;
  const language = languageOfInfoString(String(node.attrs.language ?? "")).toLowerCase();
  return language === "tsp" || language === "tspx" ? language : undefined;
}

export function tspBlockAtCaret(state: EditorState): TspBlockAtCaret | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return null;
  const { $from, $to } = selection;
  const node = $from.parent;
  const language = tspLanguageOf(node);
  if (language === undefined || !$from.sameParent($to)) return null;
  const pos = $from.before();
  let index = 0;
  state.doc.descendants((candidate, at) => {
    if (at >= pos) return false;
    if (tspLanguageOf(candidate) !== undefined) index += 1;
    return !candidate.isTextblock;
  });
  return { pos, language, index, node };
}

/** Block lines to and from offsets into its text, the way LSP counts characters. */
export function blockLines(text: string) {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  const lineEnd = (line: number) =>
    line + 1 < starts.length ? starts[line + 1]! - 1 : text.length;
  return {
    lineCount: starts.length,
    offsetAt: ({ line, character }: CodePosition) => {
      const clamped = Math.min(Math.max(0, line), starts.length - 1);
      return Math.min(starts[clamped]! + character, lineEnd(clamped));
    },
    positionAt: (offset: number): CodePosition => {
      let line = starts.length - 1;
      while (line > 0 && starts[line]! > offset) line -= 1;
      return { line, character: offset - starts[line]! };
    },
  };
}

/** Both completion hosts receive ranges against the same pre-edit block. */
export function editTspBlock(
  state: EditorState,
  pos: number,
  text: string,
  edits: ReadonlyArray<EditPredictionEdit>,
) {
  const lines = blockLines(text);
  const start = pos + 1;
  const tr = state.tr;
  const ordered = edits
    .map((edit) => ({
      from: start + lines.offsetAt(edit.range.start),
      to: start + lines.offsetAt(edit.range.end),
      text: edit.newText,
    }))
    .toSorted((left, right) => right.from - left.from);
  for (const edit of ordered) {
    if (edit.text === "") tr.delete(edit.from, edit.to);
    else tr.insertText(edit.text, edit.from, edit.to);
  }
  return tr;
}

export type TspChipTone = "caret" | "other" | "resolving" | "unresolved";

export interface TspChipView {
  readonly line: number;
  readonly character: number;
  readonly label: string;
  readonly tone: TspChipTone;
  readonly picked: boolean;
  /** A quiet count after the label: "1 of 3". */
  readonly note?: string;
  /** Read by the hover and click handlers, which find the chip by it. */
  readonly id: number;
}

export interface TspMarkView {
  readonly start: CodePosition;
  readonly end: CodePosition;
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly message: string;
  readonly source?: string;
}

/** What the block's top row shows: a count and the server's chip, only while something is wrong. */
export interface TspHeaderView {
  readonly errors: number;
  readonly warnings: number;
  readonly serverFailed: boolean;
  readonly tabCompletion: TabCompletionFailure | null;
  readonly onNextProblem: () => void;
}

export interface TspIntelView {
  readonly pos: number;
  readonly chips: ReadonlyArray<TspChipView>;
  /** Placed against the text only when `answer` is new; until then the drawn ones move with it. */
  readonly marks: ReadonlyArray<TspMarkView>;
  /** Counts the server's answers: the next one can name the same lines for other text. */
  readonly answer: number;
  readonly header: TspHeaderView | null;
}

export const TSP_SCOPE_CHIP_ATTRIBUTE = "data-tsp-scope-chip";
export const TSP_HEADER_SPEC = "tspHeader";

interface DrawnTspIntel {
  readonly decorations: DecorationSet;
  readonly answer: number | null;
}

const NOTHING_DRAWN: DrawnTspIntel = { decorations: DecorationSet.empty, answer: null };
const composerTspIntelKey = new PluginKey<DrawnTspIntel>("composerTspIntel");

const CHIP_TONES: Record<TspChipTone, string> = {
  caret: "border-foreground bg-foreground text-background",
  other: "border-border text-foreground",
  resolving: "min-w-6 border-dashed border-muted-foreground/60 text-transparent",
  unresolved: "border-warning text-foreground",
};

const MARK_CLASSES: Record<TspMarkView["severity"], string> = {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- CSS classes
  error: "underline decoration-wavy decoration-destructive underline-offset-2",
  warning: "underline decoration-wavy decoration-warning underline-offset-2",
  info: "underline decoration-dotted decoration-muted-foreground underline-offset-2",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- CSS classes
  hint: "underline decoration-dotted decoration-muted-foreground/60 underline-offset-2",
};

function chipElement(chip: TspChipView): HTMLElement {
  const element = document.createElement("span");
  element.setAttribute(TSP_SCOPE_CHIP_ATTRIBUTE, String(chip.id));
  element.setAttribute("contenteditable", "false");
  element.className = `ms-2 inline-flex cursor-default items-center gap-1 rounded-full border px-1.5 align-baseline font-sans text-[0.7rem] leading-4 select-none ${CHIP_TONES[chip.tone]}`;
  if (chip.tone === "unresolved") {
    const warning = document.createElement("span");
    warning.className = "text-warning";
    warning.textContent = "▲";
    element.append(warning);
  }
  if (chip.picked) {
    const mark = document.createElement("span");
    mark.textContent = "◆";
    element.append(mark);
  }
  element.append(chip.label);
  if (chip.note !== undefined) {
    const note = document.createElement("span");
    note.className = "opacity-60";
    note.textContent = chip.note;
    element.append(note);
  }
  return element;
}

const isMark = (spec: object) => "message" in spec;

/** The problems drawn at a document position, wherever the text has moved them since. */
export function tspMarksAt(state: EditorState, pos: number) {
  const drawn = composerTspIntelKey.getState(state)?.decorations.find(pos, pos, isMark) ?? [];
  return drawn.map(({ spec }) => spec as Pick<TspMarkView, "message" | "source">);
}

function drawTspIntel(
  doc: ProseMirrorNode,
  view: TspIntelView,
  { decorations: drawn, answer }: DrawnTspIntel,
): DrawnTspIntel {
  const node = view.pos <= doc.content.size ? doc.nodeAt(view.pos) : null;
  if (node === null || tspLanguageOf(node) === undefined) return NOTHING_DRAWN;
  const start = view.pos + 1;
  const lines = blockLines(node.textContent);
  const placed = answer === view.answer;
  const decorations = placed ? drawn.find(undefined, undefined, isMark) : [];
  for (const chip of view.chips) {
    decorations.push(
      Decoration.widget(start + lines.offsetAt(chip), () => chipElement(chip), {
        side: 1,
        ignoreSelection: true,
        key: `tsp-chip:${chip.id}:${chip.tone}:${chip.picked}:${chip.label}:${chip.note ?? ""}`,
      }),
    );
  }
  const textLength = node.textContent.length;
  for (const mark of placed ? [] : view.marks) {
    let from = lines.offsetAt(mark.start);
    let to = lines.offsetAt(mark.end);
    // A problem at one point is underlined on the character after it, or before it at the end.
    if (to <= from) {
      if (from < textLength) to = from + 1;
      else if (from > 0) from -= 1;
      else continue;
    }
    decorations.push(
      Decoration.inline(
        start + from,
        start + to,
        { class: MARK_CLASSES[mark.severity] },
        { message: mark.message, source: mark.source },
      ),
    );
  }
  if (view.header !== null) {
    decorations.push(
      Decoration.node(view.pos, view.pos + node.nodeSize, {}, { [TSP_HEADER_SPEC]: view.header }),
    );
  }
  return { decorations: DecorationSet.create(doc, decorations), answer: view.answer };
}

/** Draws what the composer's TSP intelligence hands it; it moves with the text until the next. */
function composerTspIntelPlugin() {
  return new Plugin<DrawnTspIntel>({
    key: composerTspIntelKey,
    state: {
      init: () => NOTHING_DRAWN,
      apply(tr, previous) {
        const view = tr.getMeta(composerTspIntelKey) as TspIntelView | null | undefined;
        if (view === null) return NOTHING_DRAWN;
        const drawn = tr.docChanged
          ? { ...previous, decorations: previous.decorations.map(tr.mapping, tr.doc) }
          : previous;
        return view === undefined ? drawn : drawTspIntel(tr.doc, view, drawn);
      },
    },
    props: {
      decorations: (state) => composerTspIntelKey.getState(state)?.decorations,
    },
  });
}

/** A transaction that replaces the drawn chips and marks; `null` clears them. */
export function setComposerTspIntel(state: EditorState, view: TspIntelView | null) {
  return state.tr.setMeta(composerTspIntelKey, view).setMeta("addToHistory", false);
}

export const ComposerTspIntelExtension = Extension.create({
  name: "composerTspIntel",
  addProseMirrorPlugins: () => [composerTspIntelPlugin()],
});

/**
 * The user's change as the server's copy of the lowered text sees it. One change that leaves every
 * lowered line where it was keeps its range (and an auto-closed pair reads as the key typed);
 * anything else is sent as the whole text.
 */
export function loweredEdit(
  previous: string,
  next: string,
  previousRaw: string | null,
  transaction: Transaction | null,
  blockPos: number,
): { readonly forServer: CodeEdit; readonly forEditing: CodeEdit } {
  const previousLines = blockLines(previous);
  const whole: CodeEdit = {
    text: next,
    changes: [
      {
        start: 0,
        range: {
          start: { line: 0, character: 0 },
          end: previousLines.positionAt(previous.length),
        },
        text: next,
      },
    ],
  };
  const change =
    transaction === null || previousRaw === null ? null : singleChange(transaction, blockPos);
  if (change === null || previousRaw === null) return { forServer: whole, forEditing: whole };
  const rawLines = blockLines(previousRaw);
  const range = { start: rawLines.positionAt(change.from), end: rawLines.positionAt(change.to) };
  const from = previousLines.offsetAt(range.start);
  const to = previousLines.offsetAt(range.end);
  if (previous.slice(0, from) + change.text + previous.slice(to) !== next) {
    return { forServer: whole, forEditing: whole };
  }
  const exact: CodeEdit = { text: next, changes: [{ start: from, range, text: change.text }] };
  const typed =
    from === to && AUTO_PAIRS.has(change.text)
      ? { text: next, changes: [{ start: from, range, text: change.text[0]! }] }
      : exact;
  return { forServer: exact, forEditing: typed };
}

/** The one range a single-step transaction replaced, in offsets into the block's text before it. */
function singleChange(transaction: Transaction, blockPos: number) {
  if (transaction.steps.length !== 1) return null;
  const ranges: Array<{ from: number; to: number; text: string }> = [];
  transaction.steps[0]!.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
    ranges.push({
      from: oldStart - (blockPos + 1),
      to: oldEnd - (blockPos + 1),
      text: transaction.doc.textBetween(newStart, newEnd, "\n"),
    });
  });
  const [only] = ranges;
  return ranges.length === 1 && only !== undefined && only.from >= 0 ? only : null;
}
