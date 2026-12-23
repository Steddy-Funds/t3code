import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import { ComposerCodeBlockExtension } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  composerTspGhostOf,
  composerTspGhostPlugin,
  ghostDecorationSpecs,
  setComposerTspGhost,
  type TspGhostView,
} from "./composer-tsp-ghost";

const at = (line: number, character: number) => ({ line, character });
const BLOCK = ["/* shop/pay.tsp */", "let hold: Ho", "let fee = 1;", "", "let total = 2;"].join(
  "\n",
);
/** Where block line `line`, character `character`, starts as an offset into BLOCK. */
const offset = (line: number, character: number) =>
  BLOCK.split("\n")
    .slice(0, line)
    .reduce((sum, text) => sum + text.length + 1, 0) + character;

const view = (
  edits: TspGhostView["edits"],
  caret = at(1, 12),
  jump: TspGhostView["jump"] = null,
): TspGhostView => ({ pos: 0, edits, caret, jump });

describe("ghostDecorationSpecs", () => {
  it("draws an insertion at the caret as ghost text there", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(1, 12), end: at(1, 12) }, newText: "ld;" }]),
    );
    expect(specs).toEqual([
      { kind: "insert", from: offset(1, 12), to: offset(1, 12), text: "ld;" },
    ]);
  });

  it("keeps the line breaks of a multi-line insertion", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(1, 12), end: at(1, 12) }, newText: "ld;\nlet x = 1;" }]),
    );
    expect(specs).toEqual([
      { kind: "insert", from: offset(1, 12), to: offset(1, 12), text: "ld;\nlet x = 1;" },
    ]);
  });

  it("underlines what a replacement on one line overwrites, and shows the new text after it", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(2, 10), end: at(2, 11) }, newText: "fee(o)" }], at(2, 11)),
    );
    expect(specs).toEqual([
      { kind: "replace", from: offset(2, 10), to: offset(2, 11) },
      { kind: "insert", from: offset(2, 11), to: offset(2, 11), text: "fee(o)" },
    ]);
  });

  it("strikes through what an edit only removes, with no ghost text", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(2, 0), end: at(3, 0) }, newText: "" }], at(2, 0)),
    );
    expect(specs).toEqual([{ kind: "remove", from: offset(2, 0), to: offset(3, 0) }]);
  });

  it("strikes through a replacement across lines, and shows the new text after it", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(2, 4), end: at(4, 3) }, newText: "fee = 2;" }], at(2, 4)),
    );
    expect(specs).toEqual([
      { kind: "remove", from: offset(2, 4), to: offset(4, 3) },
      { kind: "insert", from: offset(4, 3), to: offset(4, 3), text: "fee = 2;" },
    ]);
  });

  it("strikes through a one-line replacement whose new text breaks the line", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(2, 10), end: at(2, 11) }, newText: "1;\nlet b = 2" }], at(2, 11)),
    );
    expect(specs.map((spec) => spec.kind)).toEqual(["remove", "insert"]);
  });

  it("draws every edit of a prediction, in its order", () => {
    const specs = ghostDecorationSpecs(
      BLOCK,
      view([
        { range: { start: at(1, 12), end: at(1, 12) }, newText: "ld;" },
        { range: { start: at(4, 12), end: at(4, 13) }, newText: "hold.id" },
      ]),
    );
    expect(specs.map((spec) => [spec.kind, spec.from])).toEqual([
      ["insert", offset(1, 12)],
      ["replace", offset(4, 12)],
      ["insert", offset(4, 13)],
    ]);
  });

  it("draws a jump as one chip at the end of the caret's line, with the signed distance", () => {
    const down = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(4, 12), end: at(4, 13) }, newText: "3" }], at(1, 4), {
        from: 1,
        to: 4,
      }),
    );
    expect(down).toEqual([{ kind: "jump", from: offset(1, 12), to: offset(1, 12), lines: 3 }]);

    const up = ghostDecorationSpecs(
      BLOCK,
      view([{ range: { start: at(1, 12), end: at(1, 12) }, newText: "ld" }], at(4, 0), {
        from: 4,
        to: 1,
      }),
    );
    expect(up).toEqual([{ kind: "jump", from: BLOCK.length, to: BLOCK.length, lines: -3 }]);
  });
});

describe("the ghost in the editor's state", () => {
  const schema = getSchema([
    StarterKit.configure({ codeBlock: false, trailingNode: false }),
    ComposerCodeBlockExtension,
  ]);
  const withGhost = () => {
    const doc = schema.nodes.doc!.create(null, [
      schema.nodes.codeBlock!.create({ language: "tsp" }, schema.text(BLOCK)),
    ]);
    const state = EditorState.create({ doc, plugins: [composerTspGhostPlugin()] });
    const ghost = view([{ range: { start: at(1, 12), end: at(1, 12) }, newText: "ld;" }]);
    return { state: state.apply(setComposerTspGhost(state, ghost)), ghost };
  };

  it("survives a reconfigure, so a state set aside must drop it first", () => {
    const { state, ghost } = withGhost();
    expect(composerTspGhostOf(state.reconfigure({ plugins: state.plugins }))).toEqual(ghost);

    const setAside = state.apply(setComposerTspGhost(state, null));
    expect(composerTspGhostOf(setAside.reconfigure({ plugins: state.plugins }))).toBeNull();
  });

  it("moves with an edit before it and drops when its block goes", () => {
    const { state } = withGhost();
    const typed = state.apply(state.tr.insertText("x", 1));
    expect(composerTspGhostOf(typed)?.caret).toEqual(at(1, 12));
    expect(composerTspGhostOf(typed)?.edits[0]?.range.start).toEqual(at(1, 12));

    const gone = state.apply(state.tr.delete(0, state.doc.content.size));
    expect(composerTspGhostOf(gone)).toBeNull();
  });
});
