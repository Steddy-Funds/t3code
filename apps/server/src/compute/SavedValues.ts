import {
  isSavedValueLength,
  type ComputeCommandOutput,
  type ComputeCommits,
  type ComputeDispatchResult,
  type ComputeJob,
  type ComputeLeftOut,
  type ComputeOperation,
} from "@t3tools/contracts";

import type { UndoneChanges } from "./workspace/Commits.ts";

export interface ComputeSavedValue {
  readonly name: string;
  readonly value: string;
  /** False too for one that was replaced or removed. It is still hidden and looked for. */
  readonly enabled: boolean;
  readonly retired?: boolean;
}
type Values = ReadonlyArray<Pick<ComputeSavedValue, "name" | "value">>;
/** How often a text has each value, in the order of the values. */
export type SavedValueCounts = ReadonlyArray<number>;

const HIDDEN = "***";
/** Cut only after hiding: what is left of a value that was cut first is not found. */
const LONGEST_LINE = 256;
const LONGEST_MESSAGE = 2_000;
/** A shorter part of a value at the edge of a cut text is as likely to be an ordinary word. */
const MIN_PART = 4;
/** A shorter line of a value would turn up in ordinary text. */
const MIN_LINE = 16;

/** A file can hold a key without its last line break. */
const textOf = (value: string) => {
  const trimmed = value.trim();
  return isSavedValueLength(trimmed) ? trimmed : value;
};

/** Reads all of `content`. */
export async function countSavedValues(
  content: AsyncIterable<Buffer>,
  values: Values,
): Promise<SavedValueCounts> {
  const wanted = values.map(({ value }) => ({
    bytes: Buffer.from(textOf(value), "utf8"),
    count: 0,
    from: 0,
  }));
  const longest = Math.max(1, ...wanted.map(({ bytes }) => bytes.length));
  let tail = Buffer.alloc(0);
  let start = 0;
  for await (const chunk of content) {
    if (!wanted.length) continue;
    const seen = Buffer.concat([tail, chunk]);
    for (const value of wanted) {
      const next = () => seen.indexOf(value.bytes, Math.max(0, value.from - start));
      for (let at = next(); at !== -1; at = next()) {
        value.count++;
        value.from = start + at + value.bytes.length;
      }
    }
    const kept = Math.max(0, seen.length - longest + 1);
    start += kept;
    tail = seen.subarray(kept);
  }
  return wanted.map(({ count }) => count);
}

/** A value the text has more often than each text it comes from. */
export const addedSavedValue = (
  values: ReadonlyArray<ComputeSavedValue>,
  counts: SavedValueCounts,
  before: ReadonlyArray<SavedValueCounts | undefined>,
) =>
  values.find(
    (_, index) =>
      (counts[index] ?? 0) > Math.max(0, ...before.map((earlier) => earlier?.[index] ?? 0)),
  );

/** How a file that holds a saved value is reported. */
export const heldValue = ({ name, retired }: ComputeSavedValue) => ({
  savedValue: name,
  ...(retired && { savedValueRetired: true }),
});

interface Cut {
  /** The text can begin in the middle of a value. */
  readonly start?: boolean;
  readonly end?: boolean;
}

function hideParts(text: string, secrets: ReadonlyArray<string>, { start, end }: Cut) {
  const found: Array<{ readonly from: number; readonly to: number }> = [];
  for (const secret of secrets) {
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1))
      found.push({ from: at, to: at + secret.length });
    if (start && end && text.length >= MIN_PART && secret.includes(text)) return HIDDEN;
    for (let size = Math.min(secret.length - 1, text.length); start && size >= MIN_PART; size--)
      if (text.startsWith(secret.slice(-size))) {
        found.push({ from: 0, to: size });
        break;
      }
    for (let size = Math.min(secret.length - 1, text.length); end && size >= MIN_PART; size--)
      if (text.endsWith(secret.slice(0, size))) {
        found.push({ from: text.length - size, to: text.length });
        break;
      }
  }
  if (!found.length) return text;
  // One value can be part of another, or run into it.
  let shown = "";
  let shownTo = 0;
  let hiddenTo = -1;
  for (const { from, to } of found.toSorted((a, b) => a.from - b.from)) {
    if (from > hiddenTo) {
      shown += `${text.slice(shownTo, from)}${HIDDEN}`;
      hiddenTo = to;
    } else hiddenTo = Math.max(hiddenTo, to);
    shownTo = hiddenTo;
  }
  return shown + text.slice(shownTo);
}

/**
 * Hides saved values in what an agent reads, so that they don't end up in the thread by accident. An
 * agent that means to can still print one in another form.
 */
export function hideSavedValues(values: Values) {
  const secrets = values.flatMap(({ value }) => {
    const whole = textOf(value);
    const lines = whole.split(/\r?\n/).map((line) => line.trim());
    return lines.length === 1
      ? [whole]
      : [whole, ...lines.filter((line) => line.length >= MIN_LINE && !/^-----.*-----$/.test(line))];
  });
  const hide = (text: string, cut: Cut = {}) =>
    secrets.length ? hideParts(text, secrets, cut) : text;
  // Bytes as characters, since a page can also cut one of several bytes.
  const latin1 = secrets.map((secret) => Buffer.from(secret, "utf8").toString("latin1"));
  const base64 = (content: string, cut: Cut) => {
    const bytes = Buffer.from(content, "base64").toString("latin1");
    const shown = hideParts(bytes, latin1, cut);
    return shown === bytes ? content : Buffer.from(shown, "latin1").toString("base64");
  };
  const output = ({ stdout, stderr, truncated }: ComputeCommandOutput, { exit }: ComputeJob) => {
    // It loses its beginning, and of a command that still runs the rest is to come.
    const cut = { start: truncated, end: exit === null };
    return { stdout: hide(stdout, cut), stderr: hide(stderr, cut), truncated };
  };
  const inPath = <A extends { readonly path: string }>(at: A): A => ({
    ...at,
    path: hide(at.path),
  });
  /** Whatever can say which files a save or a commit left out. */
  const leftOut = <A extends { readonly leftOut?: ComputeLeftOut }>(found: A): A =>
    found.leftOut
      ? { ...found, leftOut: { ...found.leftOut, files: found.leftOut.files.map(inPath) } }
      : found;

  const result = (
    found: ComputeDispatchResult,
    operation: ComputeOperation,
  ): ComputeDispatchResult => {
    if (!secrets.length) return found;
    switch (found.kind) {
      case "job":
        return found.output ? { ...found, output: output(found.output, found.job) } : found;
      case "content": {
        const { content, encoding, truncated } = found;
        const start = operation.kind === "read" && (operation.offset ?? 0) > 0;
        const cut = { start, end: truncated };
        return {
          ...found,
          content: encoding === "utf8" ? hide(content, cut) : base64(content, cut),
        };
      }
      case "matches": {
        const query = operation.kind === "search" ? operation.query : "";
        return {
          ...found,
          // A long line is cut to 512 characters before the first match and 4,096 in all.
          matches: found.matches.map((match) => ({
            ...inPath(match),
            text: hide(match.text, {
              start: match.text.indexOf(query) >= 512,
              end: found.truncated || match.text.length >= 4096,
            }),
          })),
        };
      }
      case "entries":
        return { ...found, entries: found.entries.map(inPath) };
      case "changed":
        return { ...found, paths: found.paths.map((path) => hide(path)) };
    }
  };
  const row = (commit: ComputeCommits["commits"][number]) => ({
    ...commit,
    subject: hide(commit.subject).slice(0, LONGEST_LINE),
    author: hide(commit.author).slice(0, LONGEST_LINE),
  });
  const commits = <A extends ComputeCommits & { readonly undone?: UndoneChanges }>(found: A): A => {
    const { branch, instead, pushProblem, undone, uncommittedFiles } = found;
    return {
      ...leftOut(found),
      branch: hide(branch),
      commits: found.commits.map(row),
      ...(found.brought && { brought: found.brought.map(row) }),
      ciFiles: found.ciFiles.map((path) => hide(path)),
      ...(uncommittedFiles && { uncommittedFiles: uncommittedFiles.map((path) => hide(path)) }),
      problems: found.problems.map((problem) => ({
        ...problem,
        ...(problem.path && { path: hide(problem.path) }),
        ...(problem.layer && {
          layer: { ...problem.layer, branch: hide(problem.layer.branch) },
        }),
      })),
      ...(instead && { instead: { ...instead, branch: hide(instead.branch) } }),
      ...(undone && {
        undone: {
          deleted: undone.deleted.map((path) => hide(path)),
          restored: undone.restored.map((path) => hide(path)),
        },
      }),
      ...(pushProblem && {
        pushProblem: {
          ...pushProblem,
          message: hide(pushProblem.message).slice(0, LONGEST_MESSAGE),
        },
      }),
    };
  };
  /** All texts in plain data. What T3 cut before it came here can end in the middle of a value. */
  const texts = <A>(found: A): A => {
    const within = (part: unknown): unknown =>
      typeof part === "string"
        ? hide(part, { end: true })
        : Array.isArray(part)
          ? part.map(within)
          : part !== null && typeof part === "object"
            ? Object.fromEntries(Object.entries(part).map(([key, value]) => [key, within(value)]))
            : part;
    return secrets.length ? (within(found) as A) : found;
  };
  return { text: (text: string) => hide(text), texts, output, inPath, result, commits, leftOut };
}

/** Whether nothing but files with a saved value stayed behind, which no later save takes either. */
export const onlySavedValues = ({ count, files }: ComputeLeftOut) =>
  files.filter((file) => file.savedValue).length === count;
