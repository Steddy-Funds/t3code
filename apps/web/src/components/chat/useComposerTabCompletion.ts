import {
  type PredictionHistory,
  type PredictionShown,
  recordPredictionEdit,
  samePosition,
  trimTyped,
  TYPE_THROUGH_MAX_CHARS,
  TYPE_THROUGH_MAX_MS,
} from "@t3tools/client-runtime/state/edit-prediction";
import {
  predictionTouchesScopeComment,
  scopeComments,
} from "@t3tools/client-runtime/state/tsp-scope-comments";
import type { CodePosition } from "@t3tools/contracts";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { part, plural, useGT } from "gt-react";
import { useEffect, useRef, useSyncExternalStore } from "react";

import {
  composerTspGhostOf,
  sameGhost,
  setComposerTspGhost,
  type TspGhostView,
} from "~/composer-tsp-ghost";
import { blockLines, editTspBlock, tspLanguageOf } from "~/composer-tsp-intel";
import { markAsOwnUndoStep } from "@t3tools/client-runtime/composer-editor/undo-grouping";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { CodeEdit } from "../code/useCodeBuffer";
import {
  PREDICTION_DEBOUNCE_MS,
  type PredictionSessionOptions,
  usePredictionSession,
} from "../code/useEditPrediction";

const PREDICTION_ACTION = "composerTspPrediction";

interface BlockEdit {
  readonly edit: CodeEdit;
  readonly before: string;
  readonly after: string;
}

interface Shown {
  readonly prediction: PredictionShown;
  readonly view: TspGhostView;
  readonly at: number;
  readonly typed: number;
}

function typeThrough(shown: Shown, change: BlockEdit, caret: CodePosition) {
  const { edit, before, after } = change;
  const typed = edit.changes.length === 1 ? edit.changes[0] : undefined;
  if (
    !typed ||
    shown.view.jump ||
    typed.text === "" ||
    shown.typed + typed.text.length > TYPE_THROUGH_MAX_CHARS ||
    Date.now() - shown.at > TYPE_THROUGH_MAX_MS
  )
    return;
  const { start, end } = typed.range;
  const from = shown.view.caret;
  if (
    !samePosition(start, from) ||
    !samePosition(end, from) ||
    caret.line !== from.line ||
    caret.character !== from.character + typed.text.length ||
    // An auto-closed pair reports just the opening key to the list, but inserted both.
    after.length !== before.length + typed.text.length
  )
    return;
  const prediction = trimTyped(shown.prediction, from, typed.text);
  return prediction && { prediction, at: shown.at, typed: shown.typed + typed.text.length };
}

export function useComposerTabCompletion(
  options: PredictionSessionOptions & {
    readonly editor: Editor;
    readonly generation: number | undefined;
    readonly blockPos: () => number | undefined;
  },
) {
  const { editor, path } = options;
  const gt = useGT();
  // Outside a block focus decides nothing, so leaving the composer there renders nothing.
  const focused = useSyncExternalStore(
    (notify) => {
      const { dom } = editor.view;
      dom.addEventListener("focus", notify);
      dom.addEventListener("blur", notify);
      return () => {
        dom.removeEventListener("focus", notify);
        dom.removeEventListener("blur", notify);
      };
    },
    () => path === null || editor.isFocused,
  );
  const { current, tabCompletion, allowedForScopes } = usePredictionSession({
    ...options,
    paused: !focused,
  });
  const history = useRef<PredictionHistory>([]);
  const shown = useRef<Shown | null>(null);
  const pause = useRef<AbortController | null>(null);

  const blockAtCaret = () => {
    if (
      editor.isDestroyed ||
      !editor.isEditable ||
      !editor.view.hasFocus() ||
      editor.view.composing
    )
      return null;
    const { selection } = editor.state;
    const { $head } = selection;
    if (
      !selection.empty ||
      tspLanguageOf($head.parent) === undefined ||
      $head.before() !== options.blockPos()
    )
      return null;
    const raw = $head.parent.textContent;
    return { pos: $head.before(), raw, caret: blockLines(raw).positionAt($head.parentOffset) };
  };

  const draw = (next: Shown | null) => {
    shown.current = next;
    // Wait for the editor to finish reading the DOM. A newer transaction wins the same turn.
    queueMicrotask(() => {
      if (editor.isDestroyed || shown.current !== next) return;
      const view = next?.view ?? null;
      // The editor's state is the record: a restored state can bring back a ghost this never drew.
      const held = composerTspGhostOf(editor.state);
      if (held === view || (held !== null && view !== null && sameGhost(held, view))) return;
      editor.view.dispatch(setComposerTspGhost(editor.state, view));
    });
  };

  const cancel = useStableCallback(() => {
    pause.current?.abort();
    pause.current = null;
    draw(null);
  });

  const show = (
    block: NonNullable<ReturnType<typeof blockAtCaret>>,
    suggestion: Omit<Shown, "view">,
  ) => {
    const { edits } = suggestion.prediction;
    const { pos, raw, caret } = block;
    const first = edits[0];
    const lines = raw.split("\n");
    const inside = (p: CodePosition) =>
      p.line >= 0 &&
      p.line < lines.length &&
      p.character >= 0 &&
      p.character <= lines[p.line]!.length;
    if (
      !first ||
      edits.some(({ range }) => !inside(range.start) || !inside(range.end)) ||
      predictionTouchesScopeComment(edits, scopeComments(raw))
    ) {
      cancel();
      return;
    }
    const jump = edits.some(
      ({ range }) => range.start.line <= caret.line && caret.line <= range.end.line,
    )
      ? null
      : { from: caret.line, to: first.range.start.line };
    const distance = jump === null ? 0 : Math.abs(jump.to - jump.from);
    const view: TspGhostView = {
      pos,
      edits,
      caret,
      jump,
      ...(jump === null
        ? {}
        : {
            jumpLabel: gt`${plural({ count: distance }, { one: part`${{ count: distance }} line`, other: part`${{ count: distance }} lines` })}`,
          }),
    };
    draw({ ...suggestion, view });
  };

  const change = useStableCallback((transaction: Transaction | null, change?: BlockEdit) => {
    if (current === null || path === null) return;
    const action = transaction?.getMeta(PREDICTION_ACTION);
    pause.current?.abort();
    const previous = shown.current;
    if (change) {
      current.session.noteEdit(change.edit);
      history.current = recordPredictionEdit(history.current, {
        path,
        before: change.before,
        after: change.after,
        source: action === "accept" ? "prediction" : "user",
        at: Date.now(),
      });
    }
    const block = blockAtCaret();
    if (block === null) {
      draw(null);
      return;
    }
    if (previous && action === "jump") {
      show(block, previous);
      return;
    }
    const trimmed =
      previous && change && action !== "accept" && typeThrough(previous, change, block.caret);
    if (trimmed) show(block, trimmed);
    else draw(null);
    const controller = new AbortController();
    pause.current = controller;
    const { signal } = controller;
    const timer = window.setTimeout(
      async () => {
        const active = blockAtCaret();
        if (!active || signal.aborted) return;
        const { caret } = active;
        const lineText = options.text().split("\n")[caret.line] ?? "";
        const prediction = await current.predict(
          { caret, lineText, history: history.current },
          signal,
        );
        if (!prediction || signal.aborted || prediction.id === shown.current?.prediction.id) return;
        const now = blockAtCaret();
        if (
          now &&
          now.pos === active.pos &&
          now.raw === active.raw &&
          samePosition(now.caret, caret)
        ) {
          show(now, { prediction, at: Date.now(), typed: 0 });
        }
      },
      action === "accept" ? 0 : PREDICTION_DEBOUNCE_MS,
    );
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  });

  const keydown = useStableCallback((event: KeyboardEvent) => {
    if (event.key === "Escape") {
      cancel();
      return;
    }
    const ghost = shown.current;
    if (
      !current ||
      !ghost ||
      event.key !== "Tab" ||
      event.defaultPrevented ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.isComposing ||
      event.keyCode === 229
    )
      return;
    const block = blockAtCaret();
    if (!block || block.pos !== ghost.view.pos || !samePosition(block.caret, ghost.view.caret))
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { edits, newCursor } = ghost.prediction;
    const jump = ghost.view.jump !== null;
    const tr = jump
      ? editor.state.tr
      : markAsOwnUndoStep(editTspBlock(editor.state, block.pos, block.raw, edits));
    const target = jump ? edits[0]!.range.start : newCursor;
    const lines = blockLines(tr.doc.nodeAt(block.pos)!.textContent);
    const at = block.pos + 1 + lines.offsetAt(target);
    editor.view.dispatch(
      tr
        .setMeta(PREDICTION_ACTION, jump ? "jump" : "accept")
        .setSelection(TextSelection.create(tr.doc, at))
        .scrollIntoView(),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- blur and composition belong to the editable DOM, outside React
  useEffect(() => {
    const dom = editor.view.dom;
    const resume = () => change(null);
    dom.addEventListener("blur", cancel);
    dom.addEventListener("compositionstart", cancel);
    dom.addEventListener("compositionend", resume);
    dom.addEventListener("keydown", keydown, true);
    return () => {
      dom.removeEventListener("blur", cancel);
      dom.removeEventListener("compositionstart", cancel);
      dom.removeEventListener("compositionend", resume);
      dom.removeEventListener("keydown", keydown, true);
    };
  }, [editor, cancel, change, keydown]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a fresh session follows the caret already in the block and owns its outstanding pause
  useEffect(() => {
    if (current === null) return;
    change(null);
    return () => {
      cancel();
      history.current = [];
    };
  }, [current, change, cancel]);

  return {
    change,
    cancel,
    allowedForScopes,
    showing: () => current !== null && shown.current !== null,
    predictedIdentifiers: () =>
      current !== null && shown.current !== null ? current.session.predictedIdentifiers() : [],
    tabCompletion,
  };
}
