import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  lowerBlock,
  type ScopeChip,
  type ScopeComment,
  scopeChips,
  scopeComments,
  scopeResolutions,
} from "@t3tools/client-runtime/state/tsp-scope-comments";
import type {
  CodePosition,
  CodeScopeAnchor,
  CodeScopeSection,
  EnvironmentId,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { useGT } from "gt-react";
import { use, useEffect, useEffectEvent, useRef, useState } from "react";

import {
  blockLines,
  editTspBlock,
  loweredEdit,
  setComposerTspIntel,
  TSP_SCOPE_CHIP_ATTRIBUTE,
  type TspBlockLanguage,
  type TspChipView,
  type TspHeaderView,
  tspBlockAtCaret,
  tspLanguageOf,
} from "~/composer-tsp-intel";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { codeIntelEnvironment } from "~/state/codeIntel";

import { ComposerContextActionsContext } from "../composerContextActions";
import {
  CodeNavigationPopup,
  type CodePopup,
  type CodePopupAnchor,
} from "../code/CodeNavigationPopup";
import { useCodeBuffer } from "../code/useCodeBuffer";
import { useCodeDiagnostics } from "../code/useCodeDiagnostics";
import { type CodeView, useCodeEditing } from "../code/useCodeEditing";
import { useCodeIntelFile } from "../code/useCodeIntelFile";
import type { CodeEditorHandle } from "../code/useCodeNavigation";
import { ComposerScopeCard, scopeChipLabel } from "./ComposerScopeCard";
import { useComposerTabCompletion } from "./useComposerTabCompletion";

const SCOPES_DEBOUNCE_MS = 150;
const HOVER_DELAY_MS = 350;
const CARD_CLOSE_DELAY_MS = 200;

type Marker = Parameters<NonNullable<CodeEditorHandle["setMarkers"]>>[0][number];

// A pick holds while its comment's words stand, as long as the page lives (DESIGN-D2, choice 5:
// the user's pick stays client-side and the comment is never rewritten).
const picks = new Map<string, CodeScopeAnchor>();

interface ActiveBlock {
  readonly pos: number;
  readonly language: TspBlockLanguage;
  readonly index: number;
  /** A new one each time the caret enters a block or the composer's state is replaced. */
  readonly generation: number;
}

/** Code intelligence in the composer's ```tsp blocks, through the file editor's own hooks. */
export function ComposerTspIntel(props: {
  readonly editor: TiptapEditor | null;
  readonly editable: boolean;
}) {
  const { environmentId, cwd } = use(ComposerContextActionsContext);
  if (props.editor === null || environmentId === null || cwd === undefined) return null;
  // Another workspace starts over: places, sections and requests belong to the one they came from.
  return (
    <ComposerTspIntelHost
      key={`${environmentId}\n${cwd}`}
      editor={props.editor}
      editable={props.editable}
      environmentId={environmentId}
      cwd={cwd}
    />
  );
}

function ComposerTspIntelHost(props: {
  readonly editor: TiptapEditor;
  readonly editable: boolean;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}) {
  const { editor, environmentId, cwd } = props;
  const gt = useGT();
  const actions = use(ComposerContextActionsContext);
  const [block, setBlock] = useState<ActiveBlock | null>(null);
  const [lowered, setLowered] = useState<string | null>(null);
  const [popup, setPopup] = useState<CodePopup | null>(null);
  const [card, setCard] = useState<{
    readonly chip: ScopeChip;
    readonly anchor: CodePopupAnchor;
  } | null>(null);
  // Asked again each time a block opens: a path's place changes only when files do.
  const [anchors] = useState(() => new Map<string, CodeScopeAnchor | null>());
  const [scopesWanted, setScopesWanted] = useState(0);
  const problemsRef = useRef<Pick<TspHeaderView, "errors" | "warnings" | "tabCompletion">>({
    errors: 0,
    warnings: 0,
    tabCompletion: null,
  });
  const nextProblemRef = useRef<() => void>(() => {});
  const editingRef = useRef<ReturnType<typeof useCodeEditing> | null>(null);
  const [onNextProblem] = useState(() => () => nextProblemRef.current());
  const blockRef = useRef<ActiveBlock | null>(null);
  const rawRef = useRef<string | null>(null);
  const loweredRef = useRef<string | null>(null);
  const chipsRef = useRef<ReadonlyArray<ScopeChip>>([]);
  const sectionsRef = useRef<ReadonlyArray<CodeScopeSection>>([]);
  const marksRef = useRef<ReadonlyArray<Marker>>([]);
  const drawnRef = useRef<string | null>(null);
  const lastDocRef = useRef<ProseMirrorNode | null>(null);
  const generationRef = useRef(0);
  const blockHandleRef = useRef<CodeEditorHandle | null>(null);
  const scopesAsked = useRef<string | null>(null);
  const scopesRequest = useRef<AbortController | null>(null);
  const cardTimer = useRef<number | null>(null);
  const hoverTimer = useRef<number | null>(null);

  const path = block === null ? null : `composer-${block.index + 1}.${block.language}`;
  const intel = useCodeIntelFile(environmentId, cwd, path, block !== null);
  const bufferUsable = intel.supported && !intel.turnedOff && intel.server !== null;
  const active = block !== null && intel.supported && !intel.turnedOff;
  const buffer = useCodeBuffer({ environmentId, cwd, path, editable: true, intel, scratch: true });
  const workspaceKey = `${environmentId}\n${cwd}`;
  const generation = block?.generation;
  const prediction = useComposerTabCompletion({
    editor,
    environmentId,
    cwd,
    path,
    generation,
    threadRef: actions.threadRef ?? null,
    editable: props.editable && bufferUsable && lowered !== null,
    document: buffer.document,
    text: () => loweredRef.current ?? lowered ?? "",
    blockPos: () =>
      blockRef.current?.generation === generation ? blockRef.current?.pos : undefined,
    holdWhile: () => editingRef.current?.ownsKeys() === true,
  });

  /** The active block's node and its text, while it is still a ```tsp block. */
  const currentBlock = () => {
    const at = blockRef.current;
    if (at === null) return null;
    const node = editor.state.doc.nodeAt(at.pos);
    return node !== null && tspLanguageOf(node) !== undefined ? { at, node } : null;
  };
  const docPos = (position: CodePosition) => {
    const current = currentBlock();
    if (current === null) return null;
    return current.at.pos + 1 + blockLines(current.node.textContent).offsetAt(position);
  };
  const caretPosition = (): CodePosition | null => {
    const current = currentBlock();
    const { selection } = editor.state;
    if (current === null) return null;
    const start = current.at.pos + 1;
    const offset = selection.head - start;
    if (offset < 0 || offset > current.node.content.size) return null;
    return blockLines(current.node.textContent).positionAt(offset);
  };
  const rectAt = (position: CodePosition | null): CodePopupAnchor => ({
    getBoundingClientRect: () => {
      const at = position === null ? editor.state.selection.head : docPos(position);
      if (at === null) return new DOMRect();
      const coords = editor.view.coordsAtPos(at);
      return new DOMRect(coords.left, coords.top, 0, coords.bottom - coords.top);
    },
  });

  const draw = () => {
    const current = currentBlock();
    if (current === null) return;
    const caretLine = caretPosition()?.line ?? -1;
    const chips: Array<TspChipView> = chipsRef.current.map((chip, id) => {
      const { label, note } = scopeChipLabel(chip, gt);
      const { state } = chip;
      return {
        id,
        line: chip.comment.line + chip.comment.lineCount - 1,
        character: chip.comment.endCharacter,
        label,
        ...(note === undefined ? {} : { note }),
        picked: state._tag === "resolved" && state.by === "user",
        tone:
          state._tag === "resolving"
            ? "resolving"
            : state._tag === "unresolved"
              ? "unresolved"
              : caretLine >= chip.governs.start && caretLine <= chip.governs.end
                ? "caret"
                : "other",
      };
    });
    const { errors, warnings, tabCompletion } = problemsRef.current;
    const serverFailed = intel.server?.state === "failed";
    const view = {
      pos: current.at.pos,
      chips,
      marks: marksRef.current.map((marker) => ({
        start: marker.start,
        end: marker.end,
        severity: marker.severity,
      })),
      header:
        errors > 0 || warnings > 0 || serverFailed || tabCompletion !== null
          ? { errors, warnings, serverFailed, onNextProblem, tabCompletion }
          : null,
    };
    // Only a change is drawn: a redraw between the browser's input and ProseMirror reading it
    // moves the caret. It goes after the transaction that asked for it has finished dispatching.
    const drawn = JSON.stringify(view);
    if (drawn === drawnRef.current) return;
    drawnRef.current = drawn;
    const generation = current.at.generation;
    queueMicrotask(() => {
      // A transaction since may have moved, removed or replaced the block.
      if (editor.isDestroyed || blockRef.current?.generation !== generation) return;
      if (blockRef.current.pos !== view.pos) return;
      editor.view.dispatch(setComposerTspIntel(editor.state, view));
    });
  };

  const lookupAnchor = (scopePath: string) => anchors.get(scopePath);
  const pickedFor = (comment: ScopeComment) => picks.get(`${workspaceKey}\n${comment.words}`);
  const pathsOf = (comments: ReadonlyArray<ScopeComment>) => [
    ...new Set(comments.flatMap((comment) => (comment.path === null ? [] : [comment.path]))),
  ];

  /**
   * Re-reads the block: its comments, chips and lowered text. The server gets the lowered text;
   * the hooks get the user's change in it, which lands on the same lines and characters.
   */
  const refresh = (transaction: Transaction | null) => {
    const current = currentBlock();
    if (current === null) return;
    const raw = current.node.textContent;
    const comments = scopeComments(raw);
    const chips = scopeChips(
      comments,
      blockLines(raw).lineCount,
      lookupAnchor,
      pickedFor,
      sectionsRef.current,
    );
    const next = lowerBlock(raw, scopeResolutions(chips));
    const previous = loweredRef.current;
    const previousRaw = rawRef.current;
    chipsRef.current = chips;
    rawRef.current = raw;
    loweredRef.current = next;
    if (previous === null) {
      buffer.onEdit({ text: next, changes: [] });
    } else if (next !== previous || raw !== previousRaw) {
      const edit = loweredEdit(previous, next, previousRaw, transaction, current.at.pos);
      if (next !== previous) buffer.onEdit(edit.forServer);
      if (transaction !== null && previousRaw !== null && raw !== previousRaw) {
        prediction.change(transaction, { edit: edit.forEditing, before: previousRaw, after: raw });
        editingRef.current?.onEdit(edit.forEditing);
      } else prediction.change(null);
    }
    setLowered(next);
    draw();
    if (pathsOf(comments).some((scopePath) => lookupAnchor(scopePath) === undefined)) {
      setScopesWanted((count) => count + 1);
    }
  };

  const askScopes = useEffectEvent(async () => {
    const asked = loweredRef.current;
    const raw = rawRef.current;
    if (asked === null || raw === null || !bufferUsable) return;
    const paths = pathsOf(scopeComments(raw)).filter(
      (scopePath) => lookupAnchor(scopePath) === undefined,
    );
    if (paths.length === 0 && scopesAsked.current === asked) return;
    scopesRequest.current?.abort();
    const controller = new AbortController();
    scopesRequest.current = controller;
    scopesAsked.current = asked;
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.scopes,
      { environmentId, input: { document: buffer.document(asked), paths } },
      { reportFailure: false, reportDefect: false, signal: controller.signal },
    );
    if (scopesRequest.current !== controller || result._tag !== "Success") return;
    scopesRequest.current = null;
    paths.forEach((scopePath, index) =>
      anchors.set(scopePath, result.value.anchors[index] ?? null),
    );
    if (result.value.revision === fileContentRevision(loweredRef.current ?? "")) {
      sectionsRef.current = result.value.sections;
    }
    // The first ask starts the language server; its features show once status sees it.
    if (intel.server?.features === undefined) intel.refreshStatus();
    refresh(null);
  });

  const view: CodeView = {
    surface: () => editor.view.dom,
    editor: () =>
      currentBlock() === null ? null : (blockHandleRef.current ??= delegatingHandle()),
    anchorAt: rectAt,
    caret: caretPosition,
    hint: (position, message) => setPopup({ kind: "hint", anchor: rectAt(position), message }),
  };

  const handle: CodeEditorHandle = {
    getViewState: () => {
      const caret = caretPosition();
      const current = currentBlock();
      if (caret === null || current === null) return {};
      const { selection } = editor.state;
      const lines = blockLines(current.node.textContent);
      const start = current.at.pos + 1;
      return {
        selections: [
          {
            start: lines.positionAt(selection.from - start),
            end: lines.positionAt(selection.to - start),
            direction: selection.head < selection.anchor ? -1 : selection.empty ? 0 : 1,
          },
        ],
      };
    },
    focus: (options) => {
      if (options !== undefined) {
        const at = docPos({ line: options.lineNumber - 1, character: options.character });
        if (at !== null) {
          editor.view.dispatch(
            editor.state.tr
              .setSelection(TextSelection.create(editor.state.doc, at))
              .scrollIntoView(),
          );
        }
      }
      editor.view.focus();
    },
    getText: () => loweredRef.current ?? "",
    applyEdits: (edits) => {
      const current = currentBlock();
      if (current === null || edits.length === 0) return;
      // The server answers about the lowered text: a line it rewrote would put a marker in the prompt.
      const rawLines = current.node.textContent.split("\n");
      const loweredLines = (loweredRef.current ?? "").split("\n");
      const rewritten = (line: number) => rawLines[line] !== loweredLines[line];
      if (
        edits.some((edit) => {
          for (let line = edit.range.start.line; line <= edit.range.end.line; line += 1) {
            if (rewritten(line)) return true;
          }
          return false;
        })
      ) {
        return;
      }
      const tr = editTspBlock(editor.state, current.at.pos, current.node.textContent, edits);
      editor.view.dispatch(tr.scrollIntoView());
    },
    setSelections: (selections) => {
      const first = selections[0];
      if (first === undefined) return;
      const anchor = docPos(first.direction === "backward" ? first.end : first.start);
      const head = docPos(first.direction === "backward" ? first.start : first.end);
      if (anchor === null || head === null) return;
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, anchor, head)),
      );
    },
    setMarkers: (markers) => {
      marksRef.current = markers;
      draw();
    },
    hasEditPrediction: prediction.showing,
  };
  // The editing hooks compare the handle across an await: it is one object while the caret stays in
  // one block, so a completion resolved late never lands in another, and it runs the latest render's
  // methods.
  const handleRef = useRef(handle);
  const delegatingHandle = (): CodeEditorHandle => ({
    getViewState: () => handleRef.current.getViewState(),
    focus: (options) => handleRef.current.focus(options),
    getText: () => handleRef.current.getText?.() ?? "",
    applyEdits: (edits) => handleRef.current.applyEdits?.(edits),
    setSelections: (selections) => handleRef.current.setSelections?.(selections),
    setMarkers: (markers) => handleRef.current.setMarkers?.(markers),
    hasEditPrediction: () => handleRef.current.hasEditPrediction?.() === true,
  });

  const codeEditing = useCodeEditing({
    environmentId,
    path,
    active,
    intel,
    buffer,
    view,
    text: () => loweredRef.current ?? "",
    predictionShowing: prediction.showing,
    preferredLabels: prediction.predictedIdentifiers,
    listSide: "top",
  });
  const diagnostics = useCodeDiagnostics({
    environmentId,
    path,
    active,
    text: lowered ?? "",
    intel,
    buffer,
    view,
    currentText: () => loweredRef.current ?? "",
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the editing and problem hooks to the transaction path, which runs outside render
  useEffect(() => {
    editingRef.current = codeEditing;
    nextProblemRef.current = diagnostics.goToNext;
    handleRef.current = handle;
  });

  const onTransaction = useEffectEvent((transaction: Transaction) => {
    // Switching drafts replaces the editor's state without a transaction: start over.
    const replaced =
      (lastDocRef.current !== null && transaction.before !== lastDocRef.current) ||
      (blockRef.current !== null && transaction.mapping.mapResult(blockRef.current.pos).deleted);
    lastDocRef.current = editor.state.doc;
    if (replaced && blockRef.current !== null) {
      prediction.cancel();
      blockRef.current = null;
      blockHandleRef.current = null;
      drawnRef.current = null;
      setBlock(null);
    }
    if (
      !transaction.docChanged &&
      !transaction.selectionSet &&
      !replaced &&
      !transaction.getMeta("focus")
    )
      return;
    const at = tspBlockAtCaret(editor.state);
    const previous = blockRef.current;
    if (at === null) {
      if (previous === null) return;
      prediction.cancel();
      blockRef.current = null;
      blockHandleRef.current = null;
      setBlock(null);
      setPopup(null);
      setCard(null);
      drawnRef.current = null;
      queueMicrotask(() => {
        if (!editor.isDestroyed) editor.view.dispatch(setComposerTspIntel(editor.state, null));
      });
      return;
    }
    if (previous === null || previous.index !== at.index || previous.language !== at.language) {
      // Another block: its buffer opens once the hooks follow its path (the effect below).
      prediction.cancel();
      generationRef.current += 1;
      const next = {
        pos: at.pos,
        language: at.language,
        index: at.index,
        generation: generationRef.current,
      };
      blockRef.current = next;
      blockHandleRef.current = null;
      drawnRef.current = null;
      rawRef.current = null;
      loweredRef.current = null;
      setLowered(null);
      sectionsRef.current = [];
      marksRef.current = [];
      setBlock(next);
      return;
    }
    if (previous.pos !== at.pos) {
      const moved = { ...previous, pos: at.pos };
      blockRef.current = moved;
      setBlock(moved);
    }
    if (at.node.textContent !== rawRef.current) {
      refresh(transaction.docChanged ? transaction : null);
    } else {
      prediction.change(transaction);
      draw();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the editor's transactions, an external system
  useEffect(() => {
    const listener = ({ transaction }: { readonly transaction: Transaction }) =>
      onTransaction(transaction);
    editor.on("transaction", listener);
    return () => {
      editor.off("transaction", listener);
    };
  }, [editor]);

  const openBlock = useEffectEvent(() => {
    loweredRef.current = null;
    scopesAsked.current = null;
    anchors.clear();
    refresh(null);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a block entered, or its server's status arrived: the server is sent the block's text
  useEffect(() => {
    if (path !== null && bufferUsable && generation !== undefined) openBlock();
  }, [path, bufferUsable, generation]);

  const redraw = useEffectEvent(() => draw());
  const { errors, warnings } = diagnostics.count;
  const serverState = intel.server?.state;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the block's top row, drawn by ProseMirror, follows the problem count and the server's state
  useEffect(() => {
    problemsRef.current = { errors, warnings, tabCompletion: prediction.tabCompletion };
    if (serverState !== undefined) redraw();
  }, [errors, warnings, serverState, prediction.tabCompletion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the language server where the block's comments point a moment after the text settles
  useEffect(() => {
    if (lowered === null || (lowered === "" && scopesWanted === 0)) return;
    const timer = window.setTimeout(() => void askScopes(), SCOPES_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [lowered, scopesWanted]);

  const chipAt = (target: EventTarget | null) => {
    const element =
      target instanceof Element
        ? target.closest<HTMLElement>(`[${TSP_SCOPE_CHIP_ATTRIBUTE}]`)
        : null;
    const chip =
      element === null
        ? undefined
        : chipsRef.current[Number(element.getAttribute(TSP_SCOPE_CHIP_ATTRIBUTE))];
    return element === null || chip === undefined ? null : { element, chip };
  };

  const keepCard = () => {
    if (cardTimer.current !== null) window.clearTimeout(cardTimer.current);
    cardTimer.current = null;
  };
  const closeCardSoon = () => {
    keepCard();
    cardTimer.current = window.setTimeout(() => setCard(null), CARD_CLOSE_DELAY_MS);
  };

  const showHover = useEffectEvent(async (clientX: number, clientY: number) => {
    const found = editor.view.posAtCoords({ left: clientX, top: clientY });
    const current = currentBlock();
    if (found === null || current === null || !active) return;
    const offset = found.pos - (current.at.pos + 1);
    if (offset < 0 || offset > current.node.content.size) return;
    const position = blockLines(current.node.textContent).positionAt(offset);
    const inside = (marker: Marker) =>
      (marker.start.line < position.line ||
        (marker.start.line === position.line && marker.start.character <= position.character)) &&
      (marker.end.line > position.line ||
        (marker.end.line === position.line && marker.end.character >= position.character));
    const problems = marksRef.current.filter(inside);
    const asked = loweredRef.current ?? "";
    const hover = await executeAtomQuery(
      appAtomRegistry,
      codeIntelEnvironment.hover({
        environmentId,
        input: { document: buffer.document(asked), position },
      }),
      { reportFailure: false, reportDefect: false },
    );
    if (loweredRef.current !== asked) return;
    const place = chipsRef.current.find(
      (chip) => position.line >= chip.governs.start && position.line <= chip.governs.end,
    );
    const placeName =
      place?.state._tag === "resolved"
        ? place.state.anchor.path.slice(place.state.anchor.path.lastIndexOf("/") + 1)
        : null;
    const parts = problems.map((problem) =>
      placeName === null
        ? problem.message
        : `${problem.message}\n\n${gt("{source} · at {place}", { source: problem.source ?? "tsp", place: placeName })}`,
    );
    const markdown = hover._tag === "Success" ? hover.value.markdown : null;
    if (markdown !== null) parts.push(markdown);
    if (parts.length === 0) return;
    setPopup({
      kind: "documentation",
      anchor: rectAt(position),
      markdown: parts.join("\n\n---\n\n"),
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pointer listeners on the editor's DOM: chip cards and hover over code
  useEffect(() => {
    const dom = editor.view.dom;
    const onPointerOver = (event: PointerEvent) => {
      const hit = chipAt(event.target);
      if (hit === null) return;
      keepCard();
      setCard({ chip: hit.chip, anchor: hit.element });
    };
    const onPointerOut = (event: PointerEvent) => {
      if (chipAt(event.target) !== null && chipAt(event.relatedTarget) === null) closeCardSoon();
    };
    const onPointerDown = (event: PointerEvent) => {
      const hit = chipAt(event.target);
      if (hit === null) return;
      // A tap opens the card on a phone; the caret stays where it was.
      event.preventDefault();
      keepCard();
      setCard({ chip: hit.chip, anchor: hit.element });
    };
    const onPointerMove = (event: PointerEvent) => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      if (event.pointerType !== "mouse" || chipAt(event.target) !== null) return;
      setPopup((shown) => (shown?.kind === "documentation" ? null : shown));
      const { clientX, clientY } = event;
      hoverTimer.current = window.setTimeout(
        () => void showHover(clientX, clientY),
        HOVER_DELAY_MS,
      );
    };
    const onPointerLeave = () => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    };
    const onKeyDown = () =>
      setPopup((shown) =>
        shown?.kind === "hint" || shown?.kind === "documentation" ? null : shown,
      );
    dom.addEventListener("pointerover", onPointerOver);
    dom.addEventListener("pointerout", onPointerOut);
    dom.addEventListener("pointerdown", onPointerDown, true);
    dom.addEventListener("pointermove", onPointerMove);
    dom.addEventListener("pointerleave", onPointerLeave);
    dom.addEventListener("keydown", onKeyDown);
    return () => {
      dom.removeEventListener("pointerover", onPointerOver);
      dom.removeEventListener("pointerout", onPointerOut);
      dom.removeEventListener("pointerdown", onPointerDown, true);
      dom.removeEventListener("pointermove", onPointerMove);
      dom.removeEventListener("pointerleave", onPointerLeave);
      dom.removeEventListener("keydown", onKeyDown);
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      if (cardTimer.current !== null) window.clearTimeout(cardTimer.current);
      scopesRequest.current?.abort();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the editor's DOM lives as long as the editor.
  }, [editor]);

  const pick = (comment: ScopeComment, anchor: CodeScopeAnchor | null) => {
    const key = `${workspaceKey}\n${comment.words}`;
    if (anchor === null) picks.delete(key);
    else picks.set(key, anchor);
    setCard(null);
    refresh(null);
  };

  return (
    <>
      {codeEditing.popups}
      {popup !== null ? (
        <CodeNavigationPopup
          popup={popup}
          cwd={cwd}
          onClose={() => setPopup(null)}
          onOpenLocation={(location) => actions.openMention(location.path)}
          onGoToPosition={() => setPopup(null)}
        />
      ) : null}
      {card !== null ? (
        <ComposerScopeCard
          environmentId={environmentId}
          cwd={cwd}
          chip={card.chip}
          anchor={card.anchor}
          onPick={(anchor) => pick(card.chip.comment, anchor)}
          onFindAgain={() => pick(card.chip.comment, null)}
          onOpenFile={(file) => {
            setCard(null);
            actions.openMention(file);
          }}
          onClose={() => setCard(null)}
          onPointerEnter={keepCard}
          onPointerLeave={closeCardSoon}
        />
      ) : null}
    </>
  );
}
