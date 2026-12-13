import {
  type CompletionMatch,
  isWordCharacter,
  matchCompletions,
} from "@t3tools/client-runtime/state/code-intel-editing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  CodeCompletionItem,
  CodeIntelCompletionItemResult,
  CodeIntelSignatureHelpResult,
  CodePosition,
  CodeRange,
  CodeTextChange,
  EnvironmentId,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { msg } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { provideShortcutCapability } from "~/keybindings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands } from "~/shortcuts/dispatcher";
import { codeIntelEnvironment } from "~/state/codeIntel";

import { CodeCompletionList } from "./CodeCompletionList";
import { CodeSignaturePopup } from "./CodeSignaturePopup";
import type { CodeBuffer, CodeEdit } from "./useCodeBuffer";
import type { CodeIntelFile } from "./useCodeIntelFile";
import type { CodePopupAnchor } from "./CodeNavigationPopup";
import type { CodeEditorHandle } from "./useCodeNavigation";

const DOC_DELAY_MS = 60;
const CARET_KEYS: ReadonlySet<string> = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);

/** What the editing hooks need from the viewer that navigation already owns. */
export interface CodeView {
  readonly surface: () => HTMLElement | null;
  readonly editor: () => CodeEditorHandle | null;
  readonly anchorAt: (position: CodePosition | null) => CodePopupAnchor;
  readonly caret: () => CodePosition | null;
  readonly hint: (position: CodePosition | null, message: string) => void;
}

interface OpenList {
  readonly listId: string;
  readonly items: ReadonlyArray<CodeCompletionItem>;
  readonly isIncomplete: boolean;
  /** The answer's text: an item's range is against it. */
  readonly revision: string;
  /** Where the word being completed starts: the list closes when the caret leaves it. */
  readonly wordStart: CodePosition;
  readonly typed: string;
  readonly matches: ReadonlyArray<CompletionMatch>;
  readonly selected: number;
}

interface OpenSignature {
  readonly help: CodeIntelSignatureHelpResult;
  readonly position: CodePosition;
  readonly shown: number;
}

interface Pending {
  seq: number;
  controller: AbortController | null;
}

const restart = (pending: Pending) => {
  pending.seq += 1;
  pending.controller?.abort();
  pending.controller = new AbortController();
  return { seq: pending.seq, signal: pending.controller.signal };
};

const stop = (pending: Pending) => {
  pending.seq += 1;
  pending.controller?.abort();
  pending.controller = null;
};

function lineAt(text: string, line: number): string {
  let start = 0;
  for (let index = 0; index < line; index += 1) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) return "";
    start = newline + 1;
  }
  const end = text.indexOf("\n", start);
  return text.slice(start, end === -1 ? text.length : end).replace(/\r$/, "");
}

/** Where the caret lands after `text` is written at `start`. */
function endOf(start: CodePosition, text: string): CodePosition {
  const lines = text.split("\n");
  return lines.length === 1
    ? { line: start.line, character: start.character + text.length }
    : { line: start.line + lines.length - 1, character: lines.at(-1)!.length };
}

/** The one character an edit typed at a collapsed caret, and the caret after it. */
function typedCharacter(
  edit: CodeEdit,
): { readonly character: string; readonly caret: CodePosition } | null {
  if (edit.changes.length !== 1) return null;
  const change = edit.changes[0]!;
  const { start, end } = change.range;
  if (start.line !== end.line || start.character !== end.character) return null;
  if (change.text.length !== 1 && change.text !== "\r\n") return null;
  return { character: change.text, caret: endOf(start, change.text) };
}

const toEdits = (changes: ReadonlyArray<CodeTextChange>) =>
  changes.map((change) => ({ range: change.range, newText: change.text }));

export interface CodeEditingOptions {
  readonly environmentId: EnvironmentId;
  readonly path: string | null;
  readonly active: boolean;
  readonly intel: CodeIntelFile;
  readonly buffer: CodeBuffer;
  readonly view: CodeView;
  readonly text: () => string;
  /**
   * Precedence for Tab: true while a prediction (ghost text) is showing, and then Tab is the
   * prediction's and the open list lets it through. Enter still accepts the list's row.
   */
  readonly predictionShowing?: () => boolean;
  /** Labels to rank first (what a prediction would write). Read when the list is built or typed into. */
  readonly preferredLabels?: () => ReadonlyArray<string>;
  /**
   * The side of the caret's line the list opens on; signature help takes the other. A composer
   * at the window's foot opens the list upward, over the thread.
   */
  readonly listSide?: "top" | "bottom";
}

/**
 * Typing in an editable file: the completion list, signature help, the server's on-type
 * formatting and Format Document. Each runs only when the started server advertises it. The
 * list owns Enter, Esc and the arrows while open, and Tab unless a prediction is showing
 * (`predictionShowing`): Tab goes to the prediction first.
 */
export function useCodeEditing(options: CodeEditingOptions) {
  const { environmentId, active, intel, buffer, view } = options;
  const features = active ? intel.server?.features : undefined;
  const [list, setList] = useState<OpenList | null>(null);
  const [signature, setSignature] = useState<OpenSignature | null>(null);
  const [detail, setDetail] = useState<{
    readonly key: string;
    readonly result: CodeIntelCompletionItemResult | null;
  } | null>(null);
  const listRef = useRef<OpenList | null>(null);
  const signatureRef = useRef<OpenSignature | null>(null);
  const completionRequest = useRef<Pending>({ seq: 0, controller: null });
  const signatureRequest = useRef<Pending>({ seq: 0, controller: null });
  const detailRequest = useRef<Pending>({ seq: 0, controller: null });
  const docTimer = useRef<number | null>(null);

  const showList = (next: OpenList | null) => {
    listRef.current = next;
    setList(next);
    const surface = view.surface();
    if (surface) surface.toggleAttribute("data-completion-open", next !== null);
    if (next === null) {
      stop(detailRequest.current);
      if (docTimer.current !== null) window.clearTimeout(docTimer.current);
      setDetail(null);
    } else {
      askDetail(next);
    }
  };

  const showSignature = (next: OpenSignature | null) => {
    signatureRef.current = next;
    setSignature(next);
  };

  const closeAll = () => {
    stop(completionRequest.current);
    stop(signatureRequest.current);
    showList(null);
    showSignature(null);
  };

  // Read only when the list is built or narrowed by typing: arrowing never reorders it.
  const rank = (items: ReadonlyArray<CodeCompletionItem>, typed: string) =>
    matchCompletions(items, typed, new Set(options.preferredLabels?.() ?? []));

  const typedSince = (wordStart: CodePosition, caret: CodePosition) => {
    if (caret.line !== wordStart.line || caret.character < wordStart.character) return null;
    const typed = lineAt(options.text(), caret.line).slice(wordStart.character, caret.character);
    return [...typed].every(isWordCharacter) ? typed : null;
  };

  const askDetail = (open: OpenList) => {
    const match = open.matches[open.selected];
    if (match === undefined) return;
    const key = `${open.listId}:${match.index}`;
    if (detail?.key === key) return;
    if (docTimer.current !== null) window.clearTimeout(docTimer.current);
    docTimer.current = window.setTimeout(() => {
      docTimer.current = null;
      void fetchDetail(open, match.index, key);
    }, DOC_DELAY_MS);
  };

  const fetchDetail = async (open: OpenList, index: number, key: string) => {
    if (options.path === null) return;
    const { seq, signal } = restart(detailRequest.current);
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.completionItem,
      {
        environmentId,
        input: { document: buffer.document(options.text()), listId: open.listId, index },
      },
      { reportFailure: false, reportDefect: false, signal },
    );
    if (detailRequest.current.seq !== seq || listRef.current?.listId !== open.listId) return;
    setDetail({ key, result: result._tag === "Success" ? result.value : null });
  };

  const requestCompletion = async (
    caret: CodePosition,
    triggerCharacter: string | undefined,
    byKey: boolean,
  ) => {
    if (options.path === null || !features?.completion) return;
    const { seq, signal } = restart(completionRequest.current);
    const asked = options.text();
    const line = lineAt(asked, caret.line);
    let wordStart = caret.character;
    while (wordStart > 0 && isWordCharacter(line[wordStart - 1] ?? "")) wordStart -= 1;
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.completion,
      {
        environmentId,
        input: {
          document: buffer.document(asked),
          position: caret,
          ...(triggerCharacter === undefined ? {} : { triggerCharacter }),
        },
      },
      { reportFailure: false, reportDefect: false, signal },
    );
    if (completionRequest.current.seq !== seq) return;
    completionRequest.current.controller = null;
    const start = { line: caret.line, character: wordStart };
    const now = view.caret() ?? caret;
    // Typed on within the word: a complete list is filtered for the new word, not asked again.
    const typed = typedSince(start, now);
    const answer = result._tag === "Success" ? result.value : null;
    const usable =
      answer !== null &&
      typed !== null &&
      (answer.revision === fileContentRevision(options.text()) || !answer.isIncomplete);
    if (!usable) {
      if (byKey) explainEmpty(caret, answer === null);
      return;
    }
    const matches = rank(answer.items, typed);
    if (matches.length === 0) {
      showList(null);
      if (byKey) explainEmpty(caret, false);
      return;
    }
    showList({
      listId: answer.listId,
      items: answer.items,
      isIncomplete: answer.isIncomplete,
      revision: answer.revision,
      wordStart: start,
      typed,
      matches,
      selected: 0,
    });
  };

  const explainEmpty = (caret: CodePosition, failed: boolean) => {
    const server = intel.server;
    const message =
      server?.state === "starting"
        ? m(msg("Waiting for {name} to start…", { name: server.name }))
        : server?.state === "indexing"
          ? m(msg("Waiting for {name} to finish indexing…", { name: server.name }))
          : failed && server
            ? m(msg("{name} did not answer", { name: server.name }))
            : m(msg("No suggestions"));
    view.hint(caret, message);
  };

  /** Narrows the open list to the word as typed now; leaving the word closes it. */
  const refilter = (caret: CodePosition) => {
    const open = listRef.current;
    if (open === null) return;
    const typed = typedSince(open.wordStart, caret);
    // Back at the word's start after letters were typed: nothing is being completed any more.
    if (typed === null || (typed.length === 0 && open.typed.length > 0)) {
      showList(null);
      return;
    }
    if (open.isIncomplete && typed !== open.typed) {
      void requestCompletion(caret, undefined, false);
      return;
    }
    const matches = rank(open.items, typed);
    if (matches.length === 0) {
      showList(null);
      return;
    }
    const keep = open.matches[open.selected]?.index;
    const selected = Math.max(
      0,
      matches.findIndex((match) => match.index === keep),
    );
    showList({ ...open, typed, matches, selected });
  };

  const requestSignature = async (caret: CodePosition, triggerCharacter: string | undefined) => {
    if (options.path === null || !features?.signatureHelp) return;
    const { seq, signal } = restart(signatureRequest.current);
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.signatureHelp,
      {
        environmentId,
        input: {
          document: buffer.document(options.text()),
          position: caret,
          isRetrigger: signatureRef.current !== null,
          ...(triggerCharacter === undefined ? {} : { triggerCharacter }),
        },
      },
      { reportFailure: false, reportDefect: false, signal },
    );
    if (signatureRequest.current.seq !== seq) return;
    signatureRequest.current.controller = null;
    if (
      result._tag !== "Success" ||
      result.value.revision !== fileContentRevision(options.text())
    ) {
      return;
    }
    if (result.value.signatures.length === 0) {
      showSignature(null);
      return;
    }
    const kept = signatureRef.current;
    showSignature({
      help: result.value,
      position: caret,
      shown:
        kept !== null
          ? Math.min(kept.shown, result.value.signatures.length - 1)
          : result.value.activeSignature,
    });
  };

  /** The editor's own text: the one an edit is applied to. */
  const editorText = (editor: CodeEditorHandle) => editor.getText?.() ?? options.text();

  /**
   * Applies edits computed for `revision` only to the editor they were asked from, and only
   * while it still holds that text: a keystroke or a switch to another file since drops them.
   */
  const applyIfCurrent = (
    editor: CodeEditorHandle,
    revision: string,
    edits: ReadonlyArray<CodeTextChange>,
  ) => {
    if (edits.length === 0 || view.editor() !== editor) return false;
    if (fileContentRevision(editorText(editor)) !== revision) return false;
    editor.applyEdits?.(toEdits(edits));
    return true;
  };

  const formatOnType = async (caret: CodePosition, character: string) => {
    const editor = view.editor();
    if (options.path === null || !editor?.applyEdits) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.onTypeFormatting,
      {
        environmentId,
        input: {
          document: buffer.document(editorText(editor)),
          position: caret,
          character,
          tabSize: 4,
          insertSpaces: true,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Success")
      applyIfCurrent(editor, result.value.revision, result.value.edits);
  };

  const formatDocument = async () => {
    const editor = view.editor();
    if (options.path === null || !features?.formatting || !editor?.applyEdits) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      codeIntelEnvironment.format,
      {
        environmentId,
        input: { document: buffer.document(editorText(editor)), tabSize: 4, insertSpaces: true },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Success")
      applyIfCurrent(editor, result.value.revision, result.value.edits);
  };

  const accept = async (match: CompletionMatch) => {
    const open = listRef.current;
    const editor = view.editor();
    const caret = view.caret();
    if (open === null || !editor?.applyEdits || caret === null) return;
    const text = editorText(editor);
    const answered = match.item.edit.range;
    const current = open.revision === fileContentRevision(text);
    // Typed on since the answer: the item replaces the word from its start to the caret, and
    // only while what lies between is still that word. Anything else asks again.
    const typed = typedSince(answered.start, caret);
    const range: CodeRange | null = current
      ? answered
      : typed !== null && answered.start.line === caret.line
        ? { start: answered.start, end: caret }
        : null;
    showList(null);
    if (range === null) return;
    // Its edits elsewhere (an import) may come only from resolving it: it is resolved first.
    const cached = detail?.key === `${open.listId}:${match.index}` ? detail.result : undefined;
    const resolved =
      cached !== undefined
        ? cached
        : await runAtomCommand(
            appAtomRegistry,
            codeIntelEnvironment.completionItem,
            {
              environmentId,
              input: { document: buffer.document(text), listId: open.listId, index: match.index },
            },
            { reportFailure: false, reportDefect: false },
          ).then((result) => (result._tag === "Success" ? result.value : null));
    if (view.editor() !== editor || editorText(editor) !== text) return;
    // Edits elsewhere were computed for the answer's text: kept only above the word's line.
    const elsewhere = (resolved?.additionalEdits ?? match.item.additionalEdits ?? []).filter(
      (edit) => current || edit.range.end.line < range.start.line,
    );
    editor.applyEdits([{ range, newText: match.item.edit.text }, ...toEdits(elsewhere)]);
    const linesAdded = elsewhere.reduce(
      (total, edit) =>
        total + (edit.text.split("\n").length - 1) - (edit.range.end.line - edit.range.start.line),
      0,
    );
    const end = endOf(range.start, match.item.edit.text);
    const landed = { line: end.line + linesAdded, character: end.character };
    editor.setSelections?.([{ start: landed, end: landed, direction: "none" }]);
    const last = match.item.edit.text.at(-1);
    if (last !== undefined && features?.signatureHelp?.triggerCharacters.includes(last)) {
      void requestSignature(landed, last);
    }
  };

  const onEdit = (edit: CodeEdit) => {
    if (!active) return;
    const typed = typedCharacter(edit);
    const caret = typed?.caret ?? view.caret();
    if (caret === null) return;
    if (typed === null) {
      // A paste, a deletion, an undo: the list follows the word, and nothing new opens.
      refilter(caret);
      if (signatureRef.current !== null) void requestSignature(caret, undefined);
      return;
    }
    const { character } = typed;
    const completion = features?.completion;
    if (completion?.triggerCharacters.includes(character)) {
      void requestCompletion(caret, character, false);
    } else if (isWordCharacter(character)) {
      if (listRef.current !== null) refilter(caret);
      else void requestCompletion(caret, undefined, false);
    } else {
      stop(completionRequest.current);
      showList(null);
    }
    const signatureHelp = features?.signatureHelp;
    if (signatureHelp?.triggerCharacters.includes(character)) {
      void requestSignature(caret, character);
    } else if (signatureRef.current !== null) {
      void requestSignature(
        caret,
        signatureHelp?.retriggerCharacters.includes(character) ? character : undefined,
      );
    }
    if (features?.onTypeFormatting?.triggerCharacters.includes(character)) {
      void formatOnType(caret, character);
    }
  };

  const moveSelection = (delta: number) => {
    const open = listRef.current;
    if (open === null) return;
    const count = open.matches.length;
    const selected = Math.min(count - 1, Math.max(0, open.selected + delta));
    if (selected !== open.selected) showList({ ...open, selected });
  };

  // Capture phase on the surface: the editor never sees a key the list or the box took.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const open = listRef.current;
    if (open !== null) {
      let handled = true;
      if (event.key === "ArrowDown") moveSelection(1);
      else if (event.key === "ArrowUp") moveSelection(-1);
      else if (event.key === "PageDown") moveSelection(8);
      else if (event.key === "PageUp") moveSelection(-8);
      else if (event.key === "Tab" && options.predictionShowing?.() === true) handled = false;
      else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.altKey) {
        const match = open.matches[open.selected];
        if (match) void accept(match);
      } else if (event.key === "Escape") showList(null);
      else if (CARET_KEYS.has(event.key)) {
        // The caret leaves the word: the list closes and the editor moves it.
        showList(null);
        handled = false;
      } else handled = false;
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    const shown = signatureRef.current;
    if (shown === null) return;
    if (event.key === "Escape") {
      showSignature(null);
    } else if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const count = shown.help.signatures.length;
      showSignature({
        ...shown,
        shown: (shown.shown + (event.key === "ArrowDown" ? 1 : count - 1)) % count,
      });
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const onPointerDown = useEffectEvent(() => {
    if (listRef.current !== null || signatureRef.current !== null) closeAll();
  });

  const runTrigger = useEffectEvent(() => {
    const caret = view.caret();
    if (caret === null) return;
    if (!features?.completion) {
      explainEmpty(caret, false);
      return;
    }
    void requestCompletion(caret, undefined, true);
  });

  const runFormat = useEffectEvent(() => void formatDocument());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the editing keys with the surface DOM and the window shortcut dispatcher
  useEffect(() => {
    const surface = view.surface();
    if (!active || surface === null) return;
    const keydown = (event: KeyboardEvent) => onKeyDown(event);
    const pointerdown = () => onPointerDown();
    surface.addEventListener("keydown", keydown, true);
    surface.addEventListener("pointerdown", pointerdown, true);
    const isFocused = () => surface.contains(document.activeElement);
    const withdraw = provideShortcutCapability("codeEditing", isFocused);
    const release = registerCommands(
      {
        "code.triggerCompletion": (event: KeyboardEvent) => {
          event.preventDefault();
          runTrigger();
          return true;
        },
        "code.formatDocument": (event: KeyboardEvent) => {
          event.preventDefault();
          runFormat();
          return true;
        },
      },
      { capture: true, when: isFocused },
    );
    return () => {
      surface.removeEventListener("keydown", keydown, true);
      surface.removeEventListener("pointerdown", pointerdown, true);
      withdraw();
      release();
      surface.removeAttribute("data-completion-open");
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the surface is the viewer's own and lives as long as it.
  }, [active]);

  const closeOnSwitch = useEffectEvent(() => closeAll());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- another file, or the feature switching off, closes what was open over the last one
  useEffect(() => {
    return () => closeOnSwitch();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Another file or the feature switching off closes the popups.
  }, [options.path, active]);

  const selectedMatch = list?.matches[list.selected];
  const node: ReactNode = (
    <>
      {signature !== null ? (
        <CodeSignaturePopup
          side={options.listSide === "top" ? "bottom" : "top"}
          anchor={view.anchorAt(signature.position)}
          help={signature.help}
          shown={signature.shown}
        />
      ) : null}
      {list !== null && selectedMatch !== undefined ? (
        <CodeCompletionList
          side={options.listSide ?? "bottom"}
          anchor={view.anchorAt(list.wordStart)}
          matches={list.matches}
          selected={list.selected}
          detail={
            detail?.key === `${list.listId}:${selectedMatch.index}` ? detail.result : undefined
          }
          onPick={(index) => {
            const match = list.matches[index];
            if (match) void accept(match);
          }}
          onHover={(index) => {
            const open = listRef.current;
            if (open !== null && index !== open.selected) showList({ ...open, selected: index });
          }}
          onClose={() => showList(null)}
        />
      ) : null}
    </>
  );

  return {
    onEdit,
    /** The completion list is open: Enter, Esc and the arrows are its own, and Tab without a prediction. */
    ownsKeys: () => listRef.current !== null,
    popups: node,
  };
}
