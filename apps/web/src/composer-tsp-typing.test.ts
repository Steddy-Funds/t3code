import cases from "@t3tools/client-runtime/tsp-typing-cases";
import { getSchema } from "@tiptap/core";
import { newlineInCode } from "@tiptap/pm/commands";
import { history, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { indentCodeBlock } from "@t3tools/client-runtime/composer-editor/code-block";
import { ComposerCodeBlockExtension } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  COMPOSER_UNDO_GROUP_DELAY,
  type ComposerChangeKind,
  groupUndoByChangeKind,
} from "@t3tools/client-runtime/composer-editor/undo-grouping";
import {
  codeBlockIndentUnit,
  composerTspTypingKey,
  composerTspTypingPlugin,
  handleComposerTspKey,
  loadComposerTspTyping,
} from "./composer-tsp-typing";

interface Position {
  line: number;
  character: number;
}

function offsetOf(text: string, { line, character }: Position): number {
  return text.split("\n").slice(0, line).join("\n").length + (line > 0 ? 1 : 0) + character;
}

/**
 * A composer draft of a paragraph, then one fenced block, with the caret in the block. Unit tests
 * have no DOM, so the state carries the extensions' plugins and a bare view applies transactions.
 */
function composer(language: string, code: string, caret: Position) {
  const schema = getSchema([
    StarterKit.configure({ codeBlock: false, trailingNode: false }),
    ComposerCodeBlockExtension,
  ]);
  const doc = schema.nodes.doc!.create(null, [
    schema.nodes.paragraph!.create(null, schema.text("Draft:")),
    schema.nodes.codeBlock!.create({ language }, code ? schema.text(code) : null),
  ]);
  const blockStart = doc.firstChild!.nodeSize + 1;
  const view = {
    state: EditorState.create({
      doc,
      plugins: [composerTspTypingPlugin(), history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
      selection: TextSelection.create(doc, blockStart + offsetOf(code, caret)),
    }),
    composing: false,
    undoGroup: null as ComposerChangeKind | null,
    /** Applies a transaction through the composer's undo grouping, as its editor does. */
    dispatch(tr: Transaction) {
      view.undoGroup = groupUndoByChangeKind(tr, view.undoGroup);
      view.state = view.state.apply(tr);
    },
  };
  const asView = view as unknown as EditorView;

  const plugin = composerTspTypingKey.get(view.state)!;
  const { props } = plugin;
  const moveTo = (pos: number) =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));

  /** One key as the composer sees it: its Enter branch, then the plugin's props, then the default. */
  const press = (key: string) => {
    const { from, to } = view.state.selection;
    if (key === "\n") {
      if (!handleComposerTspKey(asView, { kind: "enter" })) {
        newlineInCode(view.state, (tr) => view.dispatch(tr));
      }
      return;
    }
    if (key === "Backspace") {
      const event = { key, isComposing: false } as KeyboardEvent;
      if (!props.handleKeyDown!.call(plugin, asView, event)) {
        view.dispatch(view.state.tr.delete(from - 1, from));
      }
      return;
    }
    const insert = () => view.state.tr.insertText(key, from, to);
    if (!props.handleTextInput!.call(plugin, asView, from, to, key, insert))
      view.dispatch(insert());
  };

  const state = () => {
    const text = view.state.doc.child(1).textContent;
    const caret = view.state.selection.from - blockStart;
    const before = text.slice(0, caret);
    return {
      text,
      caret: {
        line: before.split("\n").length - 1,
        character: caret - before.lastIndexOf("\n") - 1,
      },
    };
  };
  return { view, asView, blockStart, press, moveTo, state };
}

beforeAll(async () => {
  await loadComposerTspTyping();
});

const SHARED = [
  "flow-body",
  "break-processing-pipe",
  "doc-comment",
  "doc-comment-continuation",
  "autoclose-parenthesis",
  "overtype-auto-closer",
  "backspace-empty-pair",
  "template-tag-enter",
];

describe("TSP typing in composer code blocks", () => {
  it.each(SHARED)("%s, as in the file editor", (id) => {
    const entry = cases.find((candidate) => candidate.id === id)!;
    const language = entry.file.endsWith(".tspx") ? "tspx" : "tsp";
    const draft = composer(language, entry.input, entry.position);
    for (const key of [...(entry.setupKeys ?? []), entry.key]) draft.press(key);
    expect(draft.state()).toEqual({
      text: entry.expectation.edit.text,
      caret: entry.expectation.edit.position,
    });
  });

  it("undoes an Enter in one step", () => {
    const draft = composer("tsp", "flow route() {}", { line: 0, character: 14 });
    draft.press("\n");
    expect(draft.state().text).toBe("flow route() {\n    \n}");
    undo(draft.view.state, draft.view.dispatch);
    expect(draft.state()).toEqual({
      text: "flow route() {}",
      caret: { line: 0, character: 14 },
    });
  });

  it("undoes a typing rule apart from the typing on either side", () => {
    const draft = composer("tsp", "", { line: 0, character: 0 });
    for (const key of "f(x") draft.press(key);
    expect(draft.state().text).toBe("f(x)");
    undo(draft.view.state, draft.view.dispatch);
    expect(draft.state().text).toBe("f()");
    undo(draft.view.state, draft.view.dispatch);
    expect(draft.state().text).toBe("f");
  });

  it("keeps a pair through Shift+Tab on its line", () => {
    const draft = composer("tsp", "    let n = ", { line: 0, character: 12 });
    draft.press("(");
    indentCodeBlock(draft.view.state, "out", draft.view.dispatch, "    ");
    draft.press(")");
    expect(draft.state()).toEqual({ text: "let n = ()", caret: { line: 0, character: 10 } });
  });

  it("reads the language from the info string, metadata after it", () => {
    const draft = composer("TSP title=a.tsp", "let n = ", { line: 0, character: 8 });
    draft.press("(");
    expect(draft.state().text).toBe("let n = ()");
  });

  it("deletes back to the indent stop in leading spaces", () => {
    const draft = composer("tsp", "f {\n        x", { line: 1, character: 8 });
    draft.press("Backspace");
    expect(draft.state()).toEqual({ text: "f {\n    x", caret: { line: 1, character: 4 } });
  });

  it("keeps a pair through an edit above the block", () => {
    const draft = composer("tsp", "let n = ", { line: 0, character: 8 });
    draft.press("(");
    draft.view.dispatch(draft.view.state.tr.insertText("x", 1));
    draft.moveTo(draft.blockStart + 1 + 9);
    draft.press("Backspace");
    expect(draft.state().text).toBe("let n = ");
  });

  it("leaves other languages to the composer's defaults", () => {
    const draft = composer("typescript", "function f() {}", { line: 0, character: 14 });
    expect(handleComposerTspKey(draft.asView, { kind: "enter" })).toBe(false);
    draft.press("(");
    expect(draft.state().text).toBe("function f() {(}");
    expect(codeBlockIndentUnit(draft.view.state)).toBeUndefined();
  });

  it("indents a ```tsp block by TSP's width", () => {
    const draft = composer("tsp", "x", { line: 0, character: 0 });
    expect(codeBlockIndentUnit(draft.view.state)).toBe("    ");
  });
});
