import { describe, expect, it, vi } from "vite-plus/test";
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

import {
  BufferSync,
  type BufferSendOutcome,
  countProblems,
  matchCompletions,
  nextProblem,
  sequentialChanges,
  wordBefore,
} from "./codeIntelEditing.ts";

const at = (line: number, character: number): CodePosition => ({ line, character });
const insertAt = (position: CodePosition, text: string): CodeTextChange => ({
  range: { start: position, end: position },
  text,
});

/** A send the test settles itself, so edits can land while it is in flight. */
function controlledSend() {
  const calls: Array<{
    readonly sync: CodeBufferSync;
    readonly revision: string;
    readonly answer: (outcome: BufferSendOutcome) => void;
  }> = [];
  const send = vi.fn(
    (sync: CodeBufferSync, revision: string) =>
      new Promise<BufferSendOutcome>((resolve) => {
        calls.push({ sync, revision, answer: resolve });
      }),
  );
  return { send, calls };
}

/** Answers every send with the next outcome in the list, then `synced`. */
function scriptedSend(...outcomes: ReadonlyArray<BufferSendOutcome>) {
  const queue = [...outcomes];
  const sent: Array<{ readonly sync: CodeBufferSync; readonly revision: string }> = [];
  const send = vi.fn(async (sync: CodeBufferSync, revision: string) => {
    sent.push({ sync, revision });
    return queue.shift() ?? "synced";
  });
  return { send, sent };
}

describe("BufferSync", () => {
  it("opens with the whole text, then sends changes against the revision the server confirmed", async () => {
    const { send, sent } = scriptedSend();
    const sync = new BufferSync("", send);
    expect(sync.started).toBe(false);

    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();
    const second = [insertAt(at(0, 1), "b")];
    sync.change("ab", second);
    await sync.settled();

    expect(sent).toEqual([
      { sync: { _tag: "open", text: "a" }, revision: fileContentRevision("a") },
      {
        sync: { _tag: "change", base: fileContentRevision("a"), changes: second },
        revision: fileContentRevision("ab"),
      },
    ]);
    expect(sync.started).toBe(true);
    expect(sync.active).toBe(true);
  });

  it("folds edits made while a send is in flight into one next send", async () => {
    const { send, calls } = controlledSend();
    const sync = new BufferSync("", send);
    const [first, second, third] = [
      insertAt(at(0, 0), "a"),
      insertAt(at(0, 1), "b"),
      insertAt(at(0, 2), "c"),
    ];

    sync.change("a", [first]);
    sync.change("ab", [second]);
    sync.change("abc", [third]);
    expect(send).toHaveBeenCalledTimes(1);
    // The revision a request names is the text on screen, before any send lands.
    expect(sync.revision).toBe(fileContentRevision("abc"));
    expect(sync.started).toBe(true);

    calls[0]!.answer("synced");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    calls[1]!.answer("synced");
    await sync.settled();

    expect(send).toHaveBeenCalledTimes(2);
    expect(calls[0]!.sync).toEqual({ _tag: "open", text: "a" });
    expect(calls[1]!.sync).toEqual({
      _tag: "change",
      base: fileContentRevision("a"),
      changes: [second, third],
    });
    expect(calls[1]!.revision).toBe(fileContentRevision("abc"));
  });

  it("reports the latest text's revision, and has not started before the first change", () => {
    const { send } = controlledSend();
    const sync = new BufferSync("start", send);
    expect(sync.revision).toBe(fileContentRevision("start"));
    expect(sync.started).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("resends the whole latest text once after a stale answer", async () => {
    const { send, sent } = scriptedSend("synced", "stale");
    const sync = new BufferSync("", send);
    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();

    const edit = insertAt(at(0, 1), "b");
    sync.change("ab", [edit]);
    await sync.settled();

    expect(sent.map((entry) => entry.sync)).toEqual([
      { _tag: "open", text: "a" },
      { _tag: "change", base: fileContentRevision("a"), changes: [edit] },
      { _tag: "open", text: "ab" },
    ]);
    expect(sync.active).toBe(true);
  });

  it("turns off after a second stale answer in a row and sends nothing more", async () => {
    const { send, sent } = scriptedSend("stale", "stale");
    const sync = new BufferSync("", send);

    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();
    expect(sent).toHaveLength(2);
    expect(sync.active).toBe(false);

    sync.change("ab", [insertAt(at(0, 1), "b")]);
    await sync.settled();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("allows a new resend once one has landed", async () => {
    const { send, sent } = scriptedSend("stale", "synced", "stale", "synced");
    const sync = new BufferSync("", send);

    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();
    sync.change("ab", [insertAt(at(0, 1), "b")]);
    await sync.settled();

    expect(sync.active).toBe(true);
    expect(sent.map((entry) => entry.sync._tag)).toEqual(["open", "open", "change", "open"]);
  });

  it("sends the whole text when it moved with no changes reported, and keeps sending after", async () => {
    const { send, sent } = scriptedSend();
    const sync = new BufferSync("", send);
    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();

    // A host that reopens the same buffer: nothing to send for the same text.
    sync.change("a", []);
    await sync.settled();
    expect(sent).toHaveLength(1);
    // Reopened with other text: the server gets it whole.
    sync.change("xyz", []);
    await sync.settled();
    // Typing after both still reaches the server.
    const typed = [insertAt(at(0, 3), "!")];
    sync.change("xyz!", typed);
    await sync.settled();

    expect(sent.slice(1)).toEqual([
      { sync: { _tag: "open", text: "xyz" }, revision: fileContentRevision("xyz") },
      {
        sync: { _tag: "change", base: fileContentRevision("xyz"), changes: typed },
        revision: fileContentRevision("xyz!"),
      },
    ]);
  });

  it("turns off at once on an off answer", async () => {
    const { send } = scriptedSend("off");
    const sync = new BufferSync("", send);

    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();
    sync.change("ab", [insertAt(at(0, 1), "b")]);
    await sync.settled();

    expect(sync.active).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends a batch as a whole text when its changed text is over 64 KiB or it has over 256 changes", async () => {
    const { send, sent } = scriptedSend();
    const sync = new BufferSync("", send);
    sync.change("a", [insertAt(at(0, 0), "a")]);
    await sync.settled();

    const big = "x".repeat(CODE_INTEL_BUFFER_CHANGE_MAX_LENGTH + 1);
    sync.change(`a${big}`, [insertAt(at(0, 1), big)]);
    await sync.settled();
    const many = Array.from({ length: 257 }, () => insertAt(at(0, 0), ""));
    sync.change(`a${big}`, many);
    await sync.settled();
    const atLimit = Array.from({ length: 256 }, () => insertAt(at(0, 0), ""));
    sync.change(`a${big}`, atLimit);
    await sync.settled();

    expect(sent.map((entry) => entry.sync._tag)).toEqual(["open", "open", "open", "change"]);
    expect(sent[1]!.sync).toEqual({ _tag: "open", text: `a${big}` });
  });

  it("never sends a text over 512 KiB, and is inactive", async () => {
    const { send } = scriptedSend();
    const sync = new BufferSync("", send);
    const huge = "x".repeat(CODE_INTEL_BUFFER_MAX_LENGTH + 1);

    sync.change(huge, [insertAt(at(0, 0), huge)]);
    await sync.settled();

    expect(sync.active).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("sequentialChanges", () => {
  const apply = (text: string, change: CodeTextChange) => {
    const offset = (position: CodePosition) => {
      const lines = text.split("\n");
      return (
        lines.slice(0, position.line).reduce((total, line) => total + line.length + 1, 0) +
        position.character
      );
    };
    return (
      text.slice(0, offset(change.range.start)) + change.text + text.slice(offset(change.range.end))
    );
  };

  it("orders two cursors' changes so applying them one after another gives the edited text", () => {
    const before = "ab\ncd\nef";
    // Typing `X` at the end of line 0 and the start of line 2, reported against `before`.
    const sequential = sequentialChanges([
      { start: 2, range: { start: at(0, 2), end: at(0, 2) }, text: "X" },
      { start: 6, range: { start: at(2, 0), end: at(2, 0) }, text: "X" },
    ]);
    expect(sequential.map((change) => change.range.start.line)).toEqual([2, 0]);
    expect(sequential.reduce(apply, before)).toBe("abX\ncd\nXef");
  });

  it("orders cursors on one line by their offsets, whatever order they were reported in", () => {
    const sequential = sequentialChanges([
      { start: 0, range: { start: at(0, 0), end: at(0, 0) }, text: "X" },
      { start: 2, range: { start: at(0, 2), end: at(0, 2) }, text: "Y" },
    ]);
    expect(sequential.reduce(apply, "ab")).toBe("XabY");
  });
});

describe("wordBefore", () => {
  it.each([
    ["let ab", 6, "ab"],
    ["o.to", 4, "to"],
    ["let ", 4, ""],
    ["a$b_1 ", 5, "a$b_1"],
    ["foo(bar)", 3, "foo"],
  ])("%j at %i is %j", (line, character, expected) => {
    expect(wordBefore(line, character)).toBe(expected);
  });
});

describe("matchCompletions", () => {
  const item = (label: string, extra: Partial<CodeCompletionItem> = {}): CodeCompletionItem => ({
    label,
    kind: "function",
    edit: { range: { start: at(0, 0), end: at(0, 0) }, text: label },
    ...extra,
  });
  const labels = (matches: ReturnType<typeof matchCompletions>) =>
    matches.map((match) => match.item.label);

  it("ranks an exact-case prefix, then another-case prefix, then word starts, then anywhere, keeping server order within a rank", () => {
    const items = [
      item("cache"),
      item("createHandler"),
      item("Check"),
      item("check"),
      item("charAt"),
      item("each"),
      item("other"),
    ];

    const matches = matchCompletions(items, "ch");

    // `cache` has `c` then `h` only apart from a word start; `each` and `other` start with another letter.
    expect(labels(matches)).toEqual(["check", "charAt", "Check", "createHandler", "cache"]);
    expect(matches.map((match) => match.index)).toEqual([3, 4, 2, 1, 0]);
  });

  it("finds a camel-case word's letters at its word starts", () => {
    const matches = matchCompletions([item("gutter"), item("getUser"), item("get_user")], "gU");

    expect(labels(matches)).toEqual(["gutter", "getUser", "get_user"]);
    expect(matches[1]!.matched).toEqual([0, 3]);
    expect(matches[2]!.matched).toEqual([0, 4]);
  });

  it("indexes the matched label characters for bold", () => {
    const [match] = matchCompletions([item("check")], "ch");
    expect(match!.matched).toEqual([0, 1]);
  });

  it("matches filterText when present", () => {
    const matches = matchCompletions([item("$bar", { filterText: "bar" }), item("baz")], "ba");

    expect(labels(matches)).toEqual(["$bar", "baz"]);
  });

  it("keeps every item in order when nothing is typed, and drops those that do not match", () => {
    const items = [item("b"), item("a"), item("c")];

    expect(labels(matchCompletions(items, ""))).toEqual(["b", "a", "c"]);
    expect(matchCompletions(items, "").every((match) => match.matched.length === 0)).toBe(true);
    expect(matchCompletions(items, "zz")).toEqual([]);
  });

  describe("a preferred label", () => {
    const items = [
      item("cache"),
      item("createHandler"),
      item("Check"),
      item("check"),
      item("charAt"),
    ];

    it("goes ahead of every other match, and the others keep their rank order", () => {
      const without = labels(matchCompletions(items, "ch"));
      expect(without).toEqual(["check", "charAt", "Check", "createHandler", "cache"]);

      const matches = matchCompletions(items, "ch", new Set(["cache"]));

      expect(labels(matches)).toEqual(["cache", "check", "charAt", "Check", "createHandler"]);
      expect(labels(matches).slice(1)).toEqual(without.filter((label) => label !== "cache"));
    });

    it("goes first with nothing typed, ahead of the server's order", () => {
      expect(labels(matchCompletions(items, "", new Set(["charAt"])))).toEqual([
        "charAt",
        "cache",
        "createHandler",
        "Check",
        "check",
      ]);
    });

    it("keeps the server's order among several preferred labels", () => {
      expect(labels(matchCompletions(items, "ch", new Set(["Check", "cache"])))).toEqual([
        "cache",
        "Check",
        "check",
        "charAt",
        "createHandler",
      ]);
    });

    it("is not added when it does not match the typed word, and an empty set changes nothing", () => {
      expect(labels(matchCompletions(items, "ch", new Set(["other", "each"])))).toEqual(
        labels(matchCompletions(items, "ch")),
      );
      expect(labels(matchCompletions(items, "ch", new Set()))).toEqual(
        labels(matchCompletions(items, "ch")),
      );
    });
  });
});

describe("problems", () => {
  const diagnostic = (
    severity: CodeDiagnostic["severity"],
    line: number,
    character = 0,
  ): CodeDiagnostic => ({
    severity,
    message: `${severity} ${line}:${character}`,
    range: { start: at(line, character), end: at(line, character + 1) },
  });

  it("counts errors and warnings only", () => {
    expect(
      countProblems([
        diagnostic("error", 0),
        diagnostic("error", 1),
        diagnostic("warning", 2),
        diagnostic("info", 3),
        diagnostic("hint", 4),
      ]),
    ).toEqual({ errors: 2, warnings: 1 });
    expect(countProblems([])).toEqual({ errors: 0, warnings: 0 });
  });

  it("goes to the first error after the caret, and wraps to the first error", () => {
    const diagnostics = [
      diagnostic("error", 5),
      diagnostic("warning", 1),
      diagnostic("error", 2),
      diagnostic("error", 2, 4),
    ];

    expect(nextProblem(diagnostics, at(3, 0))?.message).toBe("error 5:0");
    // After is strictly after: a caret on an error moves on to the next one.
    expect(nextProblem(diagnostics, at(2, 0))?.message).toBe("error 2:4");
    expect(nextProblem(diagnostics, at(5, 0))?.message).toBe("error 2:0");
    expect(nextProblem(diagnostics, at(9, 0))?.message).toBe("error 2:0");
  });

  it("falls back to warnings only when there are no errors, and gives null for none", () => {
    const warnings = [diagnostic("warning", 7), diagnostic("warning", 3), diagnostic("info", 4)];

    expect(nextProblem(warnings, at(4, 0))?.message).toBe("warning 7:0");
    expect(nextProblem(warnings, at(8, 0))?.message).toBe("warning 3:0");
    expect(nextProblem([diagnostic("info", 1), diagnostic("hint", 2)], at(0, 0))).toBeNull();
    expect(nextProblem([], at(0, 0))).toBeNull();
  });
});
