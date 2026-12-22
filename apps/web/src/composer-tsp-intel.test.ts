import { lowerBlock, scopeComments } from "@t3tools/client-runtime/state/tsp-scope-comments";
import { getSchema } from "@tiptap/core";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import { ComposerCodeBlockExtension } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  blockLines,
  ComposerTspIntelExtension,
  loweredEdit,
  setComposerTspIntel,
  tspBlockAtCaret,
  tspMarksAt,
} from "./composer-tsp-intel";

const schema = getSchema([
  StarterKit.configure({ codeBlock: false, trailingNode: false }),
  ComposerCodeBlockExtension,
]);

/** A draft of a paragraph and one ```tsp block, the caret `caret` characters into the block. */
function draft(code: string, caret: number, language = "tsp") {
  const doc = schema.nodes.doc!.create(null, [
    schema.nodes.paragraph!.create(null, schema.text("Draft:")),
    schema.nodes.codeBlock!.create({ language }, code ? schema.text(code) : null),
  ]);
  const blockPos = doc.firstChild!.nodeSize;
  const state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, blockPos + 1 + caret),
  });
  return { state, blockPos };
}

/** The block's text lowered as the composer lowers it: every path comment resolved to `ns`. */
function lowered(text: string, namespace = "shop.payments") {
  const resolutions = scopeComments(text).flatMap((comment) =>
    comment.path === null ? [] : [{ comment, anchor: { path: comment.path, namespace } }],
  );
  return lowerBlock(text, resolutions);
}

const RAW = "// shop/payments/pay.tsp\nlet hold: Ho";

describe("blockLines", () => {
  it("maps block positions to offsets and back, clamping a character past its line", () => {
    const lines = blockLines("ab\ncde\n");

    expect(lines.lineCount).toBe(3);
    expect(lines.offsetAt({ line: 1, character: 2 })).toBe(5);
    expect(lines.offsetAt({ line: 0, character: 9 })).toBe(2);
    expect(lines.positionAt(5)).toEqual({ line: 1, character: 2 });
    expect(lines.positionAt(7)).toEqual({ line: 2, character: 0 });
  });
});

describe("tspBlockAtCaret", () => {
  it("finds the ```tsp block holding the caret, and nothing in another language", () => {
    const { state, blockPos } = draft(RAW, 3);

    expect(tspBlockAtCaret(state)).toMatchObject({ pos: blockPos, language: "tsp", index: 0 });
    expect(tspBlockAtCaret(draft(RAW, 3, "ts").state)).toBeNull();
  });
});

describe("loweredEdit", () => {
  const typeAt = (state: EditorState, at: number, text: string): Transaction =>
    state.tr.insertText(text, at, at);

  it("keeps a keystroke on a code line as one change, at the same line and character", () => {
    const { state, blockPos } = draft(RAW, RAW.length);
    const tr = typeAt(state, blockPos + 1 + RAW.length, "l");
    const before = lowered(RAW);
    const after = lowered(`${RAW}l`);

    const edit = loweredEdit(before, after, RAW, tr, blockPos);

    expect(before.split("\n")[0]).toBe(
      "/* shop/payments/pay.tsp: namespace shop.payments; shop/payments/pay.tsp */",
    );
    expect(edit.forServer.changes).toEqual([
      {
        start: before.length,
        range: { start: { line: 1, character: 12 }, end: { line: 1, character: 12 } },
        text: "l",
      },
    ]);
    expect(edit.forEditing).toEqual(edit.forServer);
  });

  it("reads an auto-closed pair as the key typed, and gives the server both halves", () => {
    const raw = "let x = f";
    const { state, blockPos } = draft(raw, raw.length);
    const tr = typeAt(state, blockPos + 1 + raw.length, "()");

    const edit = loweredEdit(raw, `${raw}()`, raw, tr, blockPos);

    expect(edit.forServer.changes[0]!.text).toBe("()");
    expect(edit.forEditing.changes[0]!.text).toBe("(");
    expect(edit.forEditing.changes[0]!.range.start).toEqual({ line: 0, character: 9 });
  });

  it("sends the whole text when the change rewrites a lowered comment's line", () => {
    const end = RAW.indexOf("\n");
    const { state, blockPos } = draft(RAW, end);
    // The comment stops naming a path: its marker line goes back to the words as typed.
    const tr = typeAt(state, blockPos + 1 + end, "!");
    const nextRaw = `${RAW.slice(0, end)}!${RAW.slice(end)}`;
    const before = lowered(RAW);
    const after = lowered(nextRaw);

    const edit = loweredEdit(before, after, RAW, tr, blockPos);

    expect(edit.forServer.changes).toEqual([
      {
        start: 0,
        range: {
          start: { line: 0, character: 0 },
          end: blockLines(before).positionAt(before.length),
        },
        text: after,
      },
    ]);
  });

  it("sends the whole text when no transaction says what changed (a place resolved)", () => {
    const edit = loweredEdit(RAW, lowered(RAW), RAW, null, 0);

    expect(edit.forServer.changes).toHaveLength(1);
    expect(edit.forServer.changes[0]!.text).toBe(lowered(RAW));
  });
});

describe("problem marks", () => {
  it("move with the text through a redraw, until another answer places them again", () => {
    const { state: plain, blockPos } = draft("let hold: Hold", 0);
    const [plugin] = ComposerTspIntelExtension.config.addProseMirrorPlugins!.call(
      undefined as never,
    );
    const drawn = (answer: number, start: number) => ({
      pos: blockPos,
      chips: [],
      marks: [
        {
          start: { line: 0, character: start },
          end: { line: 0, character: start + 4 },
          severity: "error" as const,
          message: "unused hold",
        },
      ],
      answer,
      header: null,
    });
    const word = (state: EditorState) => {
      const text = state.doc.nodeAt(blockPos)!.textContent;
      return [...text].filter((_, at) => tspMarksAt(state, blockPos + 1 + at).length > 0).join("");
    };
    let state = plain.reconfigure({ plugins: [plugin!] });
    state = state.apply(setComposerTspIntel(state, drawn(1, 4)));
    expect(word(state)).toBe("hold:");

    // A line above: a chip redraws before the server has answered about the longer text.
    state = state.apply(state.tr.insertText("let a = 1\n", blockPos + 1));
    state = state.apply(setComposerTspIntel(state, drawn(1, 4)));
    expect(word(state)).toBe("hold:");

    state = state.apply(setComposerTspIntel(state, drawn(2, 0)));
    expect(word(state)).toBe("let a");
  });
});
