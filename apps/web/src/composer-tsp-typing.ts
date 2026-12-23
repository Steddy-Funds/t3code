import { Extension } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { languageOfInfoString } from "~/composer-code-languages";
import { markAsOwnUndoStep } from "@t3tools/client-runtime/composer-editor/undo-grouping";

type TspTypingModule = typeof import("@t3tools/client-runtime/tsp-typing");
type TspLanguage = import("@t3tools/client-runtime/tsp-typing").TspLanguage;
type TypingKey = import("@t3tools/client-runtime/tsp-typing").TypingInput["key"];

/** The typing session of one ```tsp block: its node position and the adapter that tracks its pairs. */
interface BlockTyping {
  readonly pos: number;
  readonly language: TspLanguage;
  readonly handlers: ReturnType<TspTypingModule["createTspTyping"]>;
}

export const composerTspTypingKey = new PluginKey<BlockTyping | null>("composerTspTyping");

let loaded: TspTypingModule | undefined;
let loading: Promise<TspTypingModule> | undefined;

/** The rules load with the first ```tsp block the caret enters; keys before that keep the defaults. */
export function loadComposerTspTyping(): Promise<TspTypingModule> {
  loading ??= import("@t3tools/client-runtime/tsp-typing").then(
    (module) => (loaded = module),
    (error: unknown) => {
      // A failed chunk load keeps the defaults; the next ```tsp block tries again.
      loading = undefined;
      throw error;
    },
  );
  return loading;
}

function tspLanguageOf(node: ProseMirrorNode): TspLanguage | undefined {
  if (node.type.spec.code !== true) return undefined;
  const language = languageOfInfoString(String(node.attrs.language ?? "")).toLowerCase();
  return language === "tsp" || language === "tspx" ? language : undefined;
}

/** The ```tsp block holding a collapsed caret, with the caret's offset into its text. */
function caretInTspBlock(state: EditorState) {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return undefined;
  const { $from } = selection;
  const node = $from.parent;
  const language = tspLanguageOf(node);
  if (language === undefined) return undefined;
  return { node, language, pos: $from.before(), start: $from.start(), caret: $from.parentOffset };
}

function textLines(text: string) {
  const lines = text.split("\n");
  const starts: number[] = [];
  for (let line = 0, at = 0; line < lines.length; line++) {
    starts.push(at);
    at += lines[line]!.length + 1;
  }
  const offsetAt = ({ line, character }: { line: number; character: number }) =>
    starts[line]! + character;
  const positionAt = (offset: number) => {
    let line = starts.length - 1;
    while (line > 0 && starts[line]! > offset) line--;
    return { line, character: offset - starts[line]! };
  };
  return { lines, offsetAt, positionAt };
}

/**
 * Answers one key in a ```tsp block through TSP's own typing rules, as the file editor does. The
 * edit and the caret go in one transaction, so one undo restores the text before the key.
 */
export function handleComposerTspKey(view: EditorView, key: TypingKey): boolean {
  const tsp = loaded;
  const block = caretInTspBlock(view.state);
  if (tsp === undefined || block === undefined) return false;

  const current = composerTspTypingKey.getState(view.state);
  const fresh =
    current?.pos === block.pos && current.language === block.language
      ? undefined
      : { pos: block.pos, language: block.language, handlers: tsp.createTspTyping(block.language) };
  const session = fresh ?? current!;

  const text = block.node.textContent;
  const { lines, offsetAt, positionAt } = textLines(text);
  const result = session.handlers.typing({
    key,
    position: positionAt(block.caret),
    lineCount: lines.length,
    lineAt: (line) => lines[line]!,
    offsetAt,
    positionAt,
  });
  if (result === undefined) return key.kind === "backspace" && deleteSoftTab(view, block, tsp);

  const tr = view.state.tr;
  let next = text;
  for (const edit of [...result.edits].reverse()) {
    const from = offsetAt(edit.range.start);
    const to = offsetAt(edit.range.end);
    next = next.slice(0, from) + edit.newText + next.slice(to);
    if (edit.newText) tr.insertText(edit.newText, block.start + from, block.start + to);
    else tr.delete(block.start + from, block.start + to);
  }
  const caret = textLines(next).offsetAt(result.caret);
  tr.setSelection(TextSelection.create(tr.doc, block.start + caret));
  if (fresh) tr.setMeta(composerTspTypingKey, fresh);
  view.dispatch(markAsOwnUndoStep(tr).scrollIntoView());
  return true;
}

/** Backspace in leading spaces goes back to the previous indent stop, as the file editor's soft tab. */
function deleteSoftTab(
  view: EditorView,
  block: NonNullable<ReturnType<typeof caretInTspBlock>>,
  tsp: TspTypingModule,
): boolean {
  const text = block.node.textContent;
  const lineStart = text.lastIndexOf("\n", block.caret - 1) + 1;
  const prefix = text.slice(lineStart, block.caret);
  if (prefix.length < 2 || !/^ +$/.test(prefix)) return false;
  const width = ((prefix.length - 1) % tsp.TSP_INDENT_WIDTH) + 1;
  const at = block.start + block.caret;
  view.dispatch(view.state.tr.delete(at - width, at).scrollIntoView());
  return true;
}

/** The indent unit Tab inserts in the caret's code block: TSP's own width in a ```tsp block. */
export function codeBlockIndentUnit(state: EditorState): string | undefined {
  const width = loaded?.TSP_INDENT_WIDTH;
  if (width === undefined || caretInTspBlock(state) === undefined) return undefined;
  return " ".repeat(width);
}

/**
 * Carries the session's auto-closed pairs through every change to its block (paste, undo, plain
 * typing), in the block's own offsets. A change that crosses the block's edges ends the session.
 */
function followChanges(session: BlockTyping, tr: Transaction): BlockTyping | null {
  let pos = session.pos;
  for (let index = 0; index < tr.steps.length; index++) {
    const before = tr.docs[index]!;
    const after = tr.docs[index + 1] ?? tr.doc;
    const node = before.nodeAt(pos);
    if (node === null || tspLanguageOf(node) !== session.language) return null;
    const from = pos + 1;
    const to = from + node.content.size;
    const changes: Array<{ start: number; end: number; text: string }> = [];
    let crosses = false;
    tr.steps[index]!.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (oldEnd <= pos || oldStart >= to + 1) return;
      if (oldStart < from || oldEnd > to) {
        crosses = true;
        return;
      }
      changes.push({
        start: oldStart - from,
        end: oldEnd - from,
        text: after.textBetween(newStart, newEnd),
      });
    });
    if (crosses) return null;
    if (changes.length > 0) session.handlers.onChange({ changes });
    const mapped = tr.steps[index]!.getMap().mapResult(pos, 1);
    if (mapped.deleted) return null;
    pos = mapped.pos;
  }
  return pos === session.pos ? session : { ...session, pos };
}

/** TSP's typing rules for text input and Backspace; Enter and Tab reach them from the composer's own key handler. */
export function composerTspTypingPlugin() {
  return new Plugin<BlockTyping | null>({
    key: composerTspTypingKey,
    state: {
      init: () => null,
      apply(tr, value) {
        const session = (tr.getMeta(composerTspTypingKey) as BlockTyping | undefined) ?? value;
        if (session === null || !tr.docChanged) return session;
        // The session's pairs change in place, and the composer applies undo once to peek at it
        // before the real one (composer-markdown-source.ts), so undo and redo end the session.
        if (isHistoryTransaction(tr)) return null;
        return followChanges(session, tr);
      },
    },
    view: (view) => {
      const loadWhenInTspBlock = (state: EditorState) => {
        if (loaded === undefined && caretInTspBlock(state) !== undefined) {
          loadComposerTspTyping().catch(() => undefined);
        }
      };
      loadWhenInTspBlock(view.state);
      return { update: (next) => loadWhenInTspBlock(next.state) };
    },
    props: {
      handleTextInput(view, from, to, text, deflt) {
        const { selection } = view.state;
        if (view.composing || text.length !== 1 || from !== to) return false;
        // An IME commit can arrive after composing ends; its text is not a typed key.
        if (deflt().getMeta("composition") != null) return false;
        if (selection.from !== from || selection.to !== to) return false;
        return handleComposerTspKey(view, { kind: "text", text });
      },
      handleKeyDown(view, event) {
        if (event.key !== "Backspace" || event.isComposing) return false;
        if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
        return handleComposerTspKey(view, { kind: "backspace" });
      },
    },
  });
}

/** TSP's typing rules in the composer's ```tsp and ```tspx blocks. */
export const ComposerTspTypingExtension = Extension.create({
  name: "composerTspTyping",
  // Ahead of the code block's Backspace keymap, which unwraps the block at its start.
  priority: 1000,
  addProseMirrorPlugins: () => [composerTspTypingPlugin()],
});
