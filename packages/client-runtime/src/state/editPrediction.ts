import {
  type CodeDocument,
  type CodePosition,
  EDIT_PREDICTION_BROKEN_REASONS,
  EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH,
  EDIT_PREDICTION_MAX_HISTORY,
  type EditPredictionEdit,
  type EditPredictionErrorReason,
  type EditPredictionHistoryEntry,
  type EditPredictionPredictInput,
  type EditPredictionPredictResult,
  WS_METHODS,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";

export function createEditPredictionEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Guarded like a save: the caller's unsaved text and edits go to a model. */
    predict: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:edit-prediction:predict",
      tag: WS_METHODS.editPredictionPredict,
    }),
    resolveScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:edit-prediction:resolve-scope",
      tag: WS_METHODS.editPredictionResolveScope,
    }),
    prepare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:edit-prediction:prepare",
      tag: WS_METHODS.editPredictionPrepare,
    }),
    status: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:edit-prediction:status",
      staleTimeMs: 5_000,
      idleTtlMs: 60_000,
      execute: (input: { readonly retryNow?: boolean }) =>
        request(WS_METHODS.editPredictionStatus, input),
    }),
  };
}

/** The type-through limits: past either, the user has left the guess behind. */
export const TYPE_THROUGH_MAX_CHARS = 24;
export const TYPE_THROUGH_MAX_MS = 2_500;
/**
 * Tab, Tab, Tab is the main loop (the user, 2026-12-13): the edit after a shown guess is asked for
 * as soon as the guess shows, so a Tab never waits for the next one.
 */
export const CHAIN_AFTER_MS = 0;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const MAX_PREDICTED_IDENTIFIERS = 8;
const CHAINED_KEEP_MS = 10_000;

interface HistoryEdit {
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly source: EditPredictionHistoryEntry["source"];
  readonly at: number;
}

export type PredictionHistory = ReadonlyArray<
  EditPredictionHistoryEntry & {
    readonly last?: HistoryEdit & { readonly start: number; readonly end: number };
  }
>;

const diffLines = (text: string) => {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

function editHunk({ path, before, after }: HistoryEdit) {
  const oldLines = diffLines(before);
  const newLines = diffLines(after);
  let start = 0;
  let oldEnd = oldLines.length;
  let end = newLines.length;
  while (start < oldEnd && start < end && oldLines[start] === newLines[start]) start++;
  if (start === oldEnd && start === end) return undefined;
  while (oldEnd > start && end > start && oldLines[oldEnd - 1] === newLines[end - 1]) {
    oldEnd--;
    end--;
  }
  const first = Math.max(0, start - 3);
  const tail = Math.min(3, oldLines.length - oldEnd);
  const range = (to: number) => {
    const count = to + tail - first;
    return `${count === 0 ? first : first + 1},${count}`;
  };
  const diff = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${range(oldEnd)} +${range(end)} @@`,
    ...oldLines.slice(first, start).map((line) => ` ${line}`),
    ...oldLines.slice(start, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(start, end).map((line) => `+${line}`),
    ...oldLines.slice(oldEnd, oldEnd + tail).map((line) => ` ${line}`),
  ].join("\n");
  return diff.length <= EDIT_PREDICTION_HISTORY_DIFF_MAX_LENGTH
    ? { diff, start, oldEnd, end }
    : undefined;
}

/** Pierre's hunk and grouping rules for small buffers. Only the latest edit needs its texts. */
export function recordPredictionEdit(
  history: PredictionHistory,
  edit: HistoryEdit,
): PredictionHistory {
  if (edit.before === edit.after) return history;
  const previous = history.at(-1);
  const last = previous?.last;
  const kept = history.slice(-EDIT_PREDICTION_MAX_HISTORY);
  const hunk = editHunk(edit);
  if (previous && last) {
    if (
      last.path === edit.path &&
      last.source === edit.source &&
      last.after === edit.before &&
      edit.at - last.at < 1_000 &&
      hunk !== undefined &&
      hunk.start - last.end <= 8 &&
      last.start - hunk.oldEnd <= 8
    ) {
      if (last.before === edit.after) return kept.slice(0, -1);
      const merged = { ...edit, before: last.before };
      const combined = editHunk(merged);
      if (combined !== undefined) {
        kept[kept.length - 1] = {
          source: edit.source,
          diff: combined.diff,
          last: { ...merged, start: combined.start, end: combined.end },
        };
        return kept;
      }
    }
    kept[kept.length - 1] = { source: previous.source, diff: previous.diff };
  }
  if (hunk !== undefined) {
    kept.push({
      source: edit.source,
      diff: hunk.diff,
      last: { ...edit, start: hunk.start, end: hunk.end },
    });
  }
  return kept.slice(-EDIT_PREDICTION_MAX_HISTORY);
}

/** What the editor asks at a pause, in its own terms. */
export interface PredictionAsk {
  readonly document: CodeDocument;
  readonly caret: CodePosition;
  /** The caret's line as it reads now. */
  readonly lineText: string;
  /** The revision of the whole text now: a chained prediction is used only for its own text. */
  readonly revision: string;
  readonly history: ReadonlyArray<EditPredictionHistoryEntry>;
}

export interface PredictionShown {
  readonly id: string;
  readonly edits: ReadonlyArray<EditPredictionEdit>;
  readonly newCursor: CodePosition;
}

export type PredictOutcome =
  | { readonly _tag: "ok"; readonly result: EditPredictionPredictResult }
  | {
      readonly _tag: "failed";
      readonly reason: EditPredictionErrorReason;
      readonly retryAt?: number | undefined;
    }
  | { readonly _tag: "interrupted" };

export interface PredictionSessionDeps {
  readonly predict: (
    input: EditPredictionPredictInput,
    signal: AbortSignal,
  ) => Promise<PredictOutcome>;
  readonly now: () => number;
  readonly setTimer: (run: () => void, ms: number) => unknown;
  readonly clearTimer: (timer: unknown) => void;
  /** A broken model API, or `null` once a prediction works again. */
  readonly onBroken: (broken: { readonly reason: EditPredictionErrorReason } | null) => void;
  /**
   * True while another owner holds Tab (an open completion list). A guess that lands then is kept
   * and shows on the next keystroke, so Tab never changes meaning between keydown and keyup.
   */
  readonly holdWhile?: () => boolean;
}

/** One edit as the editor reports it, against the text before it. */
export interface PredictionEdit {
  readonly changes: ReadonlyArray<{
    readonly range: { readonly start: CodePosition; readonly end: CodePosition };
    readonly text: string;
  }>;
}

interface Upstream {
  readonly ask: PredictionAsk;
  readonly controller: AbortController;
  readonly startedAt: number;
  readonly done: Promise<PredictOutcome>;
  /** Text typed at its caret since it was asked, while every key matched. */
  typed: string;
  /** The editor gave up on the request it was for; it stays only while typing joins it. */
  orphaned: boolean;
  keptByEdit: boolean;
}

interface Shown {
  readonly ask: PredictionAsk;
  readonly prediction: PredictionShown;
  readonly at: number;
  /** Landed while another owner held Tab: the next pause shows it, held or not. */
  readonly held: boolean;
  /** Typed at its caret since, every key matching; any other edit forgets the guess. */
  typed: string;
}

interface Chained {
  readonly afterId: string;
  readonly upstream: Upstream;
  readonly expiry: unknown;
}

export const samePosition = (left: CodePosition, right: CodePosition) =>
  left.line === right.line && left.character === right.character;

/**
 * What the ask typed since `earlier` on the same line, when it typed nothing else there: the
 * earlier line is the new one with those characters taken out again at the earlier caret.
 */
export function typedSince(earlier: PredictionAsk, now: PredictionAsk): string | undefined {
  if (earlier.caret.line !== now.caret.line || now.caret.character < earlier.caret.character) {
    return undefined;
  }
  const typed = now.lineText.slice(earlier.caret.character, now.caret.character);
  const rebuilt =
    now.lineText.slice(0, earlier.caret.character) + now.lineText.slice(now.caret.character);
  return rebuilt === earlier.lineText ? typed : undefined;
}

/**
 * The prediction with `typed` already written: its first edit, an insertion at the earlier
 * caret, loses that much from its head, and what follows on that line moves right.
 */
export function trimTyped(
  prediction: PredictionShown,
  caret: CodePosition,
  typed: string,
): PredictionShown | undefined {
  if (typed === "") return prediction;
  const [first, ...rest] = prediction.edits;
  if (
    first === undefined ||
    !samePosition(first.range.start, caret) ||
    !samePosition(first.range.end, caret) ||
    !first.newText.startsWith(typed) ||
    /[\r\n]/.test(typed)
  ) {
    return undefined;
  }
  const shift = (position: CodePosition): CodePosition =>
    position.line === caret.line && position.character >= caret.character
      ? { line: position.line, character: position.character + typed.length }
      : position;
  const remaining = first.newText.slice(typed.length);
  const edits = [
    ...(remaining === ""
      ? []
      : [
          {
            range: { start: shift(first.range.start), end: shift(first.range.end) },
            newText: remaining,
          },
        ]),
    ...rest.map((edit) => ({
      range: { start: shift(edit.range.start), end: shift(edit.range.end) },
      newText: edit.newText,
    })),
  ];
  // Every edit is applied: the text after them, where the caret lands, is the same.
  return edits.length === 0
    ? undefined
    : { id: prediction.id, edits, newCursor: prediction.newCursor };
}

/**
 * One open document's predictions. It keeps the last one shown and at most two upstream calls,
 * a regular one and a chained one, so typing what a guess says, or taking it with Tab, shows the
 * next guess with no request.
 */
export class PredictionSession {
  readonly #deps: PredictionSessionDeps;
  #regular: Upstream | undefined;
  #chained: Chained | undefined;
  #shown: Shown | undefined;
  #chainTimer: unknown;
  #brokenUntil = 0;
  #disposed = false;
  #releasingHeld = false;

  constructor(deps: PredictionSessionDeps) {
    this.#deps = deps;
  }

  /** The editor's provider: what to show at this pause, or nothing. */
  async predict(ask: PredictionAsk, signal: AbortSignal): Promise<PredictionShown | undefined> {
    if (this.#disposed) return undefined;
    this.#cancelChainTimer();
    this.#releasingHeld = false;
    const answer = await this.#answer(ask, signal);
    if (answer === undefined || signal.aborted || this.#disposed) return undefined;
    // A guess held once shows at the next pause even with the list still open: one keystroke, no more.
    if (this.#deps.holdWhile?.() === true && !this.#releasingHeld) {
      this.#shown = { ask, prediction: answer, at: this.#deps.now(), held: true, typed: "" };
      return undefined;
    }
    this.#shown = { ask, prediction: answer, at: this.#deps.now(), held: false, typed: "" };
    if (this.#chained?.afterId !== answer.id) this.#scheduleChain(ask, answer, signal);
    return answer;
  }

  /**
   * The identifiers the last guess writes: the word at the caret completed by its ghost text
   * first, then those in its other edits. Whether it still shows is the editor's to say.
   */
  predictedIdentifiers(): ReadonlyArray<string> {
    const shown = this.#shown;
    if (shown === undefined || shown.held) return [];
    return predictedIdentifiers(shown.ask, shown.prediction);
  }

  /** The chip's Try now: the server ended its backoff, so this session asks at the next pause. */
  retryNow(): void {
    this.#brokenUntil = 0;
  }

  /**
   * Every edit the editor reports. A key typed at the caret of the request in flight, matching
   * so far, keeps that request for the next pause to join; anything else ends it.
   */
  noteEdit(edit: PredictionEdit): void {
    const change = edit.changes.length === 1 ? edit.changes[0] : undefined;
    const shown = this.#shown;
    if (shown !== undefined) {
      const at = {
        line: shown.ask.caret.line,
        character: shown.ask.caret.character + shown.typed.length,
      };
      const typesThrough =
        change !== undefined &&
        change.text !== "" &&
        !/[\r\n]/.test(change.text) &&
        samePosition(change.range.start, at) &&
        samePosition(change.range.end, at);
      // Any other edit may have moved or changed what the guess would write: it is forgotten.
      if (typesThrough) shown.typed += change.text;
      else this.#shown = undefined;
    }
    const upstream = this.#regular;
    if (upstream === undefined) return;
    const expected = {
      line: upstream.ask.caret.line,
      character: upstream.ask.caret.character + upstream.typed.length,
    };
    const typing =
      change !== undefined &&
      change.text !== "" &&
      !/[\r\n]/.test(change.text) &&
      samePosition(change.range.start, expected) &&
      samePosition(change.range.end, expected) &&
      upstream.typed.length + change.text.length <= TYPE_THROUGH_MAX_CHARS &&
      this.#deps.now() - upstream.startedAt <= TYPE_THROUGH_MAX_MS;
    if (typing) {
      upstream.typed += change.text;
      upstream.keptByEdit = true;
      return;
    }
    this.#end(upstream);
  }

  dispose(): void {
    this.#disposed = true;
    this.#cancelChainTimer();
    this.#dropChain();
    if (this.#regular) this.#end(this.#regular);
  }

  async #answer(ask: PredictionAsk, signal: AbortSignal): Promise<PredictionShown | undefined> {
    const now = this.#deps.now();

    const chained = this.#chained;
    if (chained !== undefined && samePosition(chained.upstream.ask.caret, ask.caret)) {
      const outcome = await chained.upstream.done;
      if (signal.aborted || this.#chained !== chained || this.#disposed) return undefined;
      this.#dropChain();
      if (outcome._tag === "ok" && outcome.result.revision === ask.revision) {
        return outcome.result.edits.length > 0 ? this.#toShown(outcome.result) : undefined;
      }
    }

    const shown = this.#shown;
    if (shown !== undefined && now - shown.at <= TYPE_THROUGH_MAX_MS) {
      const typed = typedSince(shown.ask, ask);
      // Nothing typed is only the same guess for the same text.
      const fits =
        typed !== undefined &&
        typed === shown.typed &&
        typed.length <= TYPE_THROUGH_MAX_CHARS &&
        (typed !== "" || shown.ask.revision === ask.revision);
      const trimmed = fits ? trimTyped(shown.prediction, shown.ask.caret, typed) : undefined;
      if (trimmed !== undefined) {
        this.#releasingHeld = shown.held;
        return trimmed;
      }
    }

    this.#dropChain();
    const running = this.#regular;
    if (running !== undefined) {
      const typed = typedSince(running.ask, ask);
      if (
        typed !== undefined &&
        typed === running.typed &&
        now - running.startedAt <= TYPE_THROUGH_MAX_MS
      ) {
        running.orphaned = false;
        const outcome = await running.done;
        if (signal.aborted || this.#disposed) return undefined;
        if (this.#regular === running) this.#regular = undefined;
        const trimmed =
          outcome._tag === "ok"
            ? trimTyped(this.#toShown(outcome.result), running.ask.caret, typed)
            : undefined;
        if (trimmed !== undefined) return trimmed;
        // It guessed something else than was typed since: this pause asks afresh.
      }
      this.#end(running);
    }

    if (this.#brokenUntil > this.#deps.now() || this.#disposed) return undefined;
    const upstream = this.#start(ask);
    this.#regular = upstream;
    const outcome = await upstream.done;
    return outcome._tag === "ok" && outcome.result.edits.length > 0
      ? this.#toShown(outcome.result)
      : undefined;
  }

  #start(ask: PredictionAsk, assume?: string): Upstream {
    const controller = new AbortController();
    const input: EditPredictionPredictInput = {
      document: ask.document,
      caret: ask.caret,
      history: ask.history,
      ...(assume === undefined ? {} : { assume }),
    };
    const upstream: Upstream = {
      ask,
      controller,
      startedAt: this.#deps.now(),
      typed: "",
      orphaned: false,
      keptByEdit: false,
      done: this.#deps.predict(input, controller.signal).then((outcome) => {
        this.#settle(outcome);
        return outcome;
      }),
    };
    void upstream.done.then((outcome) => {
      // A reply can arrive between the key that cancelled its owner and the next debounce.
      if (upstream.orphaned && upstream.keptByEdit && outcome._tag === "ok") return;
      if (this.#regular === upstream) this.#regular = undefined;
    });
    return upstream;
  }

  #settle(outcome: PredictOutcome) {
    if (outcome._tag === "ok") {
      this.#brokenUntil = 0;
      this.#deps.onBroken(null);
    } else if (outcome._tag === "failed" && EDIT_PREDICTION_BROKEN_REASONS.has(outcome.reason)) {
      this.#brokenUntil = outcome.retryAt ?? 0;
      this.#deps.onBroken({ reason: outcome.reason });
    }
  }

  #end(upstream: Upstream) {
    upstream.controller.abort();
    if (this.#regular === upstream) this.#regular = undefined;
  }

  #toShown(result: EditPredictionPredictResult): PredictionShown {
    return { id: result.id, edits: result.edits, newCursor: result.newCursor };
  }

  /** The editor gave up on this pause: the request lives on only if typing kept it. */
  orphan(): void {
    const upstream = this.#regular;
    if (upstream === undefined) return;
    upstream.orphaned = true;
    upstream.keptByEdit = false;
    // The edit that aborted it is reported right after, in the same task.
    this.#deps.setTimer(() => {
      if (this.#regular === upstream && upstream.orphaned && !upstream.keptByEdit)
        this.#end(upstream);
    }, 0);
  }

  #scheduleChain(ask: PredictionAsk, shown: PredictionShown, signal: AbortSignal) {
    this.#chainTimer = this.#deps.setTimer(() => {
      this.#chainTimer = undefined;
      if (signal.aborted || this.#disposed || this.#shown?.prediction !== shown) return;
      this.#dropChain();
      const after = { ...ask, caret: shown.newCursor, lineText: "", revision: "" };
      const upstream = this.#start(after, shown.id);
      const expiry = this.#deps.setTimer(() => {
        if (this.#chained?.upstream === upstream) this.#dropChain();
      }, CHAINED_KEEP_MS);
      this.#chained = { afterId: shown.id, upstream, expiry };
    }, CHAIN_AFTER_MS);
  }

  #cancelChainTimer() {
    if (this.#chainTimer !== undefined) this.#deps.clearTimer(this.#chainTimer);
    this.#chainTimer = undefined;
  }

  #dropChain() {
    const chained = this.#chained;
    if (chained === undefined) return;
    this.#chained = undefined;
    this.#deps.clearTimer(chained.expiry);
    this.#end(chained.upstream);
  }
}

/** The word being typed at the caret, completed by the guess, then every other word it writes. */
export function predictedIdentifiers(
  ask: Pick<PredictionAsk, "caret" | "lineText">,
  prediction: PredictionShown,
): ReadonlyArray<string> {
  const found: Array<string> = [];
  const add = (identifier: string) => {
    if (identifier !== "" && !found.includes(identifier)) found.push(identifier);
  };
  const [first, ...rest] = prediction.edits;
  if (first !== undefined && samePosition(first.range.start, ask.caret)) {
    const typed = /[A-Za-z_$][\w$]*$/.exec(ask.lineText.slice(0, ask.caret.character))?.[0] ?? "";
    const head = /^[\w$]*/.exec(first.newText)?.[0] ?? "";
    add(typed + head);
  }
  for (const edit of [first, ...rest]) {
    for (const match of edit?.newText.matchAll(IDENTIFIER) ?? []) add(match[0]);
  }
  return found.slice(0, MAX_PREDICTED_IDENTIFIERS);
}
