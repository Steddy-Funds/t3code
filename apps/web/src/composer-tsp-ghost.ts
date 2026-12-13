import type { CodePosition, EditPredictionEdit } from "@t3tools/contracts";
import { Extension } from "@tiptap/core";
import { type EditorState, Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { blockLines, tspLanguageOf } from "./composer-tsp-intel";

export interface TspGhostView {
  readonly pos: number;
  readonly edits: ReadonlyArray<EditPredictionEdit>;
  readonly caret: CodePosition;
  readonly jump: { readonly from: number; readonly to: number } | null;
  readonly jumpLabel?: string;
}

type GhostSpec = { readonly from: number; readonly to: number } & (
  | { readonly kind: "insert"; readonly text: string }
  | { readonly kind: "replace" | "remove" }
  | { readonly kind: "jump"; readonly lines: number }
);

export function ghostDecorationSpecs(
  blockText: string,
  view: TspGhostView,
): ReadonlyArray<GhostSpec> {
  const lines = blockLines(blockText);
  if (view.jump !== null) {
    const end = lines.offsetAt({ line: view.jump.from, character: blockText.length });
    return [{ kind: "jump", from: end, to: end, lines: view.jump.to - view.jump.from }];
  }
  const specs: Array<GhostSpec> = [];
  for (const { range, newText } of view.edits) {
    const from = lines.offsetAt(range.start);
    const to = lines.offsetAt(range.end);
    if (from !== to) {
      const inline =
        range.start.line === range.end.line && newText !== "" && !/[\r\n]/.test(newText);
      specs.push({ kind: inline ? "replace" : "remove", from, to });
    }
    if (newText !== "") specs.push({ kind: "insert", from: to, to, text: newText });
  }
  return specs;
}

function widget(spec: Extract<GhostSpec, { kind: "insert" | "jump" }>, label?: string) {
  const element = document.createElement("span");
  element.setAttribute("contenteditable", "false");
  element.setAttribute("aria-hidden", "true");
  element.dataset.tspGhost = spec.kind;
  if (spec.kind === "insert") {
    element.className = "pointer-events-none text-muted-foreground/70 select-none";
    element.textContent = spec.text;
  } else {
    element.className =
      "pointer-events-none ms-2 inline-flex items-center gap-1 rounded border bg-muted px-1 align-baseline font-sans text-2xs whitespace-nowrap text-muted-foreground select-none";
    const key = document.createElement("kbd");
    key.textContent = "Tab";
    element.append(key, ` ${spec.lines > 0 ? "↓" : "↑"} ${label ?? ""}`);
  }
  return element;
}

const ghostKey = new PluginKey<TspGhostView | null>("composerTspGhost");

function mapGhost(tr: Transaction, view: TspGhostView): TspGhostView | null {
  const mapped = tr.mapping.mapResult(view.pos);
  if (mapped.deleted) return null;
  const before = tr.before.nodeAt(view.pos);
  const after = tr.doc.nodeAt(mapped.pos);
  if (!before || !after || tspLanguageOf(after) === undefined) return null;
  if (before === after) return { ...view, pos: mapped.pos };
  const oldLines = blockLines(before.textContent);
  const newLines = blockLines(after.textContent);
  const move = (position: CodePosition) =>
    newLines.positionAt(
      tr.mapping.map(view.pos + 1 + oldLines.offsetAt(position)) - mapped.pos - 1,
    );
  const caret = move(view.caret);
  const edits = view.edits.map(({ range, newText }) => ({
    range: { start: move(range.start), end: move(range.end) },
    newText,
  }));
  const jump = view.jump && { from: caret.line, to: edits[0]!.range.start.line };
  return { ...view, pos: mapped.pos, caret, edits, jump };
}

export function composerTspGhostPlugin() {
  return new Plugin<TspGhostView | null>({
    key: ghostKey,
    state: {
      init: () => null,
      apply(tr, view) {
        const next: TspGhostView | null | undefined = tr.getMeta(ghostKey);
        if (next !== undefined) return next;
        return tr.docChanged && view !== null ? mapGhost(tr, view) : view;
      },
    },
    props: {
      decorations(state) {
        const view = ghostKey.getState(state);
        if (!view) return null;
        const block = state.doc.nodeAt(view.pos);
        if (!block || tspLanguageOf(block) === undefined) return null;
        const start = view.pos + 1;
        const decorations = ghostDecorationSpecs(block.textContent, view).map((spec) => {
          if (spec.kind === "insert" || spec.kind === "jump") {
            return Decoration.widget(start + spec.from, () => widget(spec, view.jumpLabel), {
              side: 1,
              ignoreSelection: true,
              key:
                spec.kind === "insert"
                  ? `insert:${spec.text}`
                  : `jump:${spec.lines}:${view.jumpLabel}`,
            });
          }
          return Decoration.inline(start + spec.from, start + spec.to, {
            class:
              spec.kind === "replace"
                ? "underline decoration-muted-foreground underline-offset-2"
                : "line-through decoration-destructive",
          });
        });
        return DecorationSet.create(state.doc, decorations);
      },
    },
  });
}

/** The ghost the editor's state holds, mapped through every edit since it was set. */
export function composerTspGhostOf(state: EditorState): TspGhostView | null {
  return ghostKey.getState(state) ?? null;
}

export const sameGhost = (left: TspGhostView, right: TspGhostView) =>
  JSON.stringify(left) === JSON.stringify(right);

export function setComposerTspGhost(state: EditorState, view: TspGhostView | null) {
  return state.tr.setMeta(ghostKey, view).setMeta("addToHistory", false);
}

export const ComposerTspGhostExtension = Extension.create({
  name: "composerTspGhost",
  addProseMirrorPlugins: () => [composerTspGhostPlugin()],
});
