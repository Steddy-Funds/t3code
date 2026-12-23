import {
  CODE_INTEL_BUFFER_CHANGE_MAX_LENGTH,
  CODE_INTEL_BUFFER_MAX_LENGTH,
  type CodeBufferSync,
  type CodeCompletionItem,
  type CodeDiagnostic,
  type CodePosition,
  type CodeTextChange,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";

/** What one sync attempt came to. `stale`: the server holds another text; `off`: stop syncing. */
export type BufferSendOutcome = "synced" | "stale" | "off";

const MAX_CHANGES_PER_SYNC = 256;

/**
 * Keeps a server's copy of one unsaved text in step with the editor. One sync is in flight at a
 * time; edits made meanwhile are folded into the next. A `stale` answer resends the whole text
 * once; a second one, or any other failure, turns syncing off and the file is asked about from
 * disk again.
 */
export class BufferSync {
  #confirmed: string | null = null;
  #text: string;
  #revision: string | undefined;
  #pending: Array<CodeTextChange> = [];
  #inFlight: Promise<void> | null = null;
  #off = false;
  readonly #send: (sync: CodeBufferSync, revision: string) => Promise<BufferSendOutcome>;

  constructor(
    text: string,
    send: (sync: CodeBufferSync, revision: string) => Promise<BufferSendOutcome>,
  ) {
    this.#text = text;
    this.#send = send;
  }

  /** False once syncing gave up, or the text is too long to sync. */
  get active(): boolean {
    return !this.#off && this.#text.length <= CODE_INTEL_BUFFER_MAX_LENGTH;
  }

  /** The revision a request names: the editor's text now, whether or not its sync has landed. */
  get revision(): string {
    return (this.#revision ??= fileContentRevision(this.#text));
  }

  /** A viewer can still ask about a previous snapshot while its successor is syncing. */
  revisionFor(text: string): string {
    return text === this.#text ? this.revision : fileContentRevision(text);
  }

  /** True once the server holds some text of this buffer. */
  get started(): boolean {
    return this.#confirmed !== null || this.#inFlight !== null;
  }

  /** `changes` apply in order, each against the text the one before left; `text` is the result. */
  change(text: string, changes: ReadonlyArray<CodeTextChange>): void {
    this.#text = text;
    this.#revision = undefined;
    this.#pending.push(...changes);
    if (this.#inFlight === null && this.active) this.#startFlush();
  }

  // The flush clears itself once settled, not from inside: one with nothing to send ends before
  // `change` could store it. Text that came in as it ended starts the next one.
  #startFlush(): void {
    const run: Promise<void> = this.#flush().finally(() => {
      if (this.#inFlight !== run) return;
      this.#inFlight = null;
      if (!this.#off && this.active && this.#unsent()) this.#startFlush();
    });
    this.#inFlight = run;
  }

  #unsent(): boolean {
    return this.#pending.length > 0 || this.#confirmed !== this.revision;
  }

  /** Resolves once everything changed so far has been sent. */
  async settled(): Promise<void> {
    while (this.#inFlight !== null) await this.#inFlight;
  }

  async #flush(): Promise<void> {
    let resent = false;
    while (!this.#off) {
      const text = this.#text;
      const changes = this.#pending;
      this.#pending = [];
      const revision = this.revision;
      if (this.#confirmed === revision && changes.length === 0) break;
      const changedLength = changes.reduce((total, change) => total + change.text.length, 0);
      // Text that moved with no changes reported (a host that reopens it) goes whole.
      const whole =
        this.#confirmed === null ||
        changes.length === 0 ||
        changes.length > MAX_CHANGES_PER_SYNC ||
        changedLength > CODE_INTEL_BUFFER_CHANGE_MAX_LENGTH;
      const sync: CodeBufferSync = whole
        ? { _tag: "open", text }
        : { _tag: "change", base: this.#confirmed!, changes };
      const outcome =
        text.length > CODE_INTEL_BUFFER_MAX_LENGTH ? "off" : await this.#send(sync, revision);
      if (outcome === "synced") {
        this.#confirmed = revision;
        resent = false;
        continue;
      }
      if (outcome === "stale" && !resent) {
        resent = true;
        this.#confirmed = null;
        continue;
      }
      this.#off = true;
    }
  }
}

/**
 * The editor reports the changes of one edit against the text before it, all at once. Applied
 * last first, each leaves the ranges of the ones before it where they were.
 */
export function sequentialChanges(
  changes: ReadonlyArray<{
    readonly start: number;
    readonly range: { readonly start: CodePosition; readonly end: CodePosition };
    readonly text: string;
  }>,
): Array<CodeTextChange> {
  return [...changes]
    .sort((left, right) => right.start - left.start)
    .map((change) => ({ range: change.range, text: change.text }));
}

const WORD_CHARACTER = /[\p{L}\p{N}_$]/u;

export function isWordCharacter(character: string): boolean {
  return WORD_CHARACTER.test(character);
}

/** The identifier typed so far before the caret on its line. */
export function wordBefore(lineText: string, character: number): string {
  let start = Math.min(character, lineText.length);
  while (start > 0 && isWordCharacter(lineText[start - 1] ?? "")) start -= 1;
  return lineText.slice(start, character);
}

const NO_PREFERRED: ReadonlySet<string> = new Set();

export interface CompletionMatch {
  readonly index: number;
  readonly item: CodeCompletionItem;
  /** Matched characters of the label, for bold. */
  readonly matched: ReadonlyArray<number>;
}

/**
 * The items that fit the typed word, best first: an exact prefix, then a prefix in another case,
 * then the word's letters in order at word starts (`gU` finds `getUser`), then anywhere in order.
 * Within a rank the server's order holds. An empty word keeps every item. A label in `preferred`
 * (what a prediction is about to write) goes ahead of every other match.
 */
export function matchCompletions(
  items: ReadonlyArray<CodeCompletionItem>,
  typed: string,
  preferred: ReadonlySet<string> = NO_PREFERRED,
): Array<CompletionMatch> {
  const ranked: Array<{ readonly match: CompletionMatch; readonly rank: number }> = [];
  items.forEach((item, index) => {
    const target = item.filterText ?? item.label;
    const found = rankMatch(target, typed);
    if (found === null) return;
    const matched =
      target === item.label ? found.matched : (rankMatch(item.label, typed)?.matched ?? []);
    ranked.push({
      match: { index, item, matched },
      rank: preferred.has(item.label) ? -1 : found.rank,
    });
  });
  ranked.sort((left, right) => left.rank - right.rank || left.match.index - right.match.index);
  return ranked.map((entry) => entry.match);
}

function rankMatch(
  target: string,
  typed: string,
): { readonly rank: number; readonly matched: Array<number> } | null {
  if (typed.length === 0) return { rank: 0, matched: [] };
  const prefix = Array.from({ length: typed.length }, (_, index) => index);
  if (target.startsWith(typed)) return { rank: 0, matched: prefix };
  if (target.toLowerCase().startsWith(typed.toLowerCase())) return { rank: 1, matched: prefix };
  const lowerTarget = target.toLowerCase();
  const lowerTyped = typed.toLowerCase();
  if (lowerTarget[0] !== lowerTyped[0]) return null;
  const atStarts = subsequence(target, typed, true);
  if (atStarts !== null) return { rank: 2, matched: atStarts };
  const anywhere = subsequence(target, typed, false);
  return anywhere === null ? null : { rank: 3, matched: anywhere };
}

const isWordStart = (target: string, index: number) => {
  if (index === 0) return true;
  const before = target[index - 1] ?? "";
  const here = target[index] ?? "";
  return (
    !isWordCharacter(before) ||
    before === "_" ||
    (here !== here.toLowerCase() && before === before.toLowerCase())
  );
};

function subsequence(target: string, typed: string, wordStarts: boolean): Array<number> | null {
  const matched: Array<number> = [];
  let from = 0;
  for (const character of typed.toLowerCase()) {
    let found = -1;
    for (let index = from; index < target.length; index += 1) {
      if (target[index]!.toLowerCase() !== character) continue;
      // Within a word the next letter may follow on; a jump has to land on a word start.
      const follows = matched.length > 0 && index === matched.at(-1)! + 1;
      if (wordStarts && !follows && !isWordStart(target, index)) continue;
      found = index;
      break;
    }
    if (found === -1) return null;
    matched.push(found);
    from = found + 1;
  }
  return matched;
}

export interface ProblemCount {
  readonly errors: number;
  readonly warnings: number;
}

export function countProblems(diagnostics: ReadonlyArray<CodeDiagnostic>): ProblemCount {
  let errors = 0;
  let warnings = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") errors += 1;
    else if (diagnostic.severity === "warning") warnings += 1;
  }
  return { errors, warnings };
}

const comparePositions = (left: CodePosition, right: CodePosition) =>
  left.line - right.line || left.character - right.character;

/** The first error or warning after the caret, wrapping to the top; errors before warnings. */
export function nextProblem(
  diagnostics: ReadonlyArray<CodeDiagnostic>,
  caret: CodePosition,
): CodeDiagnostic | null {
  for (const severity of ["error", "warning"] as const) {
    const ordered = diagnostics
      .filter((diagnostic) => diagnostic.severity === severity)
      .sort((left, right) => comparePositions(left.range.start, right.range.start));
    if (ordered.length === 0) continue;
    return (
      ordered.find((diagnostic) => comparePositions(diagnostic.range.start, caret) > 0) ??
      ordered[0]!
    );
  }
  return null;
}
