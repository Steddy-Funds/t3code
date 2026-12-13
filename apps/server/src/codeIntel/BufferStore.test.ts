import { describe, expect, it } from "@effect/vitest";
import { CODE_INTEL_BUFFER_MAX_LENGTH, type CodeTextChange } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as BufferStore from "./BufferStore.ts";
import { languageForPath } from "./LanguageRegistry.ts";
import { forkRequest } from "./testing/harness.ts";

const edit = (
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
  text: string,
): CodeTextChange => ({
  range: {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  },
  text,
});

const language = languageForPath("a.tsp")!;
const target: BufferStore.BufferTarget = {
  row: language.row,
  documentLanguageId: language.documentLanguageId,
  realPath: "/root/a.tsp",
};
const keyOf = (path: string): BufferStore.BufferKey => ({ root: "/root", path });
const key = keyOf("a.tsp");

const open = (client: BufferStore.CodeIntelClient, text: string, at = key) =>
  client.sync(at, target, { _tag: "open", text }, fileContentRevision(text));

describe("BufferStore", () => {
  describe("applyTextChanges", () => {
    it.each([
      ["an insert", "ab\ncd", [edit(0, 1, 0, 1, "X")], "aXb\ncd"],
      ["a replace across lines", "ab\ncd", [edit(0, 1, 1, 1, "-")], "a-d"],
      [
        "several changes, each against the one before",
        "abc",
        [edit(0, 0, 0, 0, "X"), edit(0, 3, 0, 4, "Y")],
        "XabY",
      ],
      ["an insert at the end of the text", "ab", [edit(0, 2, 0, 2, "!")], "ab!"],
      ["no changes", "ab", [], "ab"],
      ["a CRLF line, its offsets without the CR", "ab\r\ncd", [edit(0, 2, 0, 2, "X")], "abX\r\ncd"],
      ["the line after a CRLF", "ab\r\ncd", [edit(1, 0, 1, 2, "Z")], "ab\r\nZ"],
    ])("applies %s", (_name, text, changes, expected) => {
      expect(BufferStore.applyTextChanges(text, changes)).toBe(expected);
    });

    it.each([
      ["a character past the end of its line", "ab\ncd", [edit(0, 3, 0, 3, "X")]],
      ["a line past the last", "ab\ncd", [edit(2, 0, 2, 0, "X")]],
      ["an end before its start", "ab\ncd", [edit(0, 2, 0, 1, "X")]],
      ["a CRLF line's CR as a character", "ab\r\ncd", [edit(0, 3, 0, 3, "X")]],
      [
        "a second change that is outside the text the first left",
        "abcd",
        [edit(0, 0, 0, 3, ""), edit(0, 3, 0, 4, "X")],
      ],
    ])("answers undefined for %s", (_name, text, changes) => {
      expect(BufferStore.applyTextChanges(text, changes)).toBeUndefined();
    });
  });

  describe("sync", () => {
    it.effect("holds an opened text, changes it against its revision, and refuses another base", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        const text = "ab\ncd";
        const revision = fileContentRevision(text);

        expect(yield* open(client, text)).toEqual({ _tag: "synced", revision });
        expect(yield* client.buffer(key)).toMatchObject({ text, revision, realPath: "/root/a.tsp" });

        const changed = "aXb\ncd";
        const changedRevision = fileContentRevision(changed);
        expect(
          yield* client.sync(
            key,
            target,
            { _tag: "change", base: revision, changes: [edit(0, 1, 0, 1, "X")] },
            changedRevision,
          ),
        ).toEqual({ _tag: "synced", revision: changedRevision });
        expect((yield* client.buffer(key))?.text).toBe(changed);

        // The base is the text before the change, which this buffer no longer is.
        expect(
          yield* client.sync(
            key,
            target,
            { _tag: "change", base: revision, changes: [edit(0, 0, 0, 0, "Y")] },
            fileContentRevision("Yab\ncd"),
          ),
        ).toEqual({ _tag: "stale" });
        // A change to a file never synced has no base to apply to.
        expect(
          yield* client.sync(
            keyOf("other.tsp"),
            target,
            { _tag: "change", base: revision, changes: [edit(0, 0, 0, 0, "Y")] },
            fileContentRevision("Yab\ncd"),
          ),
        ).toEqual({ _tag: "stale" });
        expect((yield* client.buffer(key))?.text).toBe(changed);
      }),
    );

    it.effect("keeps the old buffer when the revision named is not the text's hash", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        yield* open(client, "old\n");

        expect(
          yield* client.sync(key, target, { _tag: "open", text: "new\n" }, fileContentRevision("x")),
        ).toEqual({ _tag: "stale" });
        expect((yield* client.buffer(key))?.text).toBe("old\n");

        // The same for a change whose result is not the revision it names.
        expect(
          yield* client.sync(
            key,
            target,
            {
              _tag: "change",
              base: fileContentRevision("old\n"),
              changes: [edit(0, 0, 0, 0, "Z")],
            },
            fileContentRevision("not that\n"),
          ),
        ).toEqual({ _tag: "stale" });
        expect((yield* client.buffer(key))?.text).toBe("old\n");
      }),
    );

    it.effect("drops a buffer whose text passes the size limit", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        yield* open(client, "small\n");

        const huge = "a".repeat(CODE_INTEL_BUFFER_MAX_LENGTH + 1);
        expect(yield* open(client, huge)).toEqual({ _tag: "too_large" });
        expect(yield* client.buffer(key)).toBeUndefined();

        const fits = "a".repeat(CODE_INTEL_BUFFER_MAX_LENGTH);
        expect(yield* open(client, fits)).toMatchObject({ _tag: "synced" });
      }),
    );
  });

  describe("limits", () => {
    it.effect("keeps 8 buffers and drops the least recently used for a ninth", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        const paths = Array.from({ length: 9 }, (_, index) => `f${index}.tsp`);
        for (const path of paths.slice(0, 8)) {
          yield* open(client, `${path}\n`, keyOf(path));
          yield* TestClock.adjust(1);
        }
        // Using the oldest makes the next one the least recently used.
        expect(yield* client.buffer(keyOf("f0.tsp"))).toBeDefined();
        yield* TestClock.adjust(1);
        yield* open(client, "f8.tsp\n", keyOf("f8.tsp"));

        const held = yield* Effect.forEach(paths, (path) => client.buffer(keyOf(path)));
        expect(held.map((buffer) => buffer !== undefined)).toEqual([
          true,
          false,
          true,
          true,
          true,
          true,
          true,
          true,
          true,
        ]);
      }),
    );

    it.effect("drops a buffer idle for more than 2 minutes, and a read counts as use", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        yield* open(client, "idle\n", keyOf("idle.tsp"));
        yield* open(client, "used\n", keyOf("used.tsp"));

        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* client.buffer(keyOf("used.tsp"))).toBeDefined();
        yield* TestClock.adjust(1);

        expect(yield* client.buffer(keyOf("idle.tsp"))).toBeUndefined();
        expect(yield* client.buffer(keyOf("used.tsp"))).toBeDefined();
      }),
    );

    it.effect("keeps the last 4 completion lists, each under its own id", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        const lists = Array.from({ length: 5 }, (_, index) => ({
          key,
          revision: `r${index}`,
          items: [index],
        }));
        const ids = lists.map((list) => client.keepList(list));

        expect(new Set(ids).size).toBe(5);
        expect(client.list(ids[0]!)).toBeUndefined();
        expect(ids.slice(1).map((id) => client.list(id))).toEqual(lists.slice(1));
      }),
    );

    it.effect("drops every buffer and list when its scope closes, and lets its waiters go", () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const client = yield* BufferStore.connect.pipe(Scope.provide(scope));
        yield* open(client, "text\n");
        const listId = client.keepList({ key, revision: "r", items: [] });
        const waiting = yield* forkRequest(
          client.awaitRevision(key, fileContentRevision("never\n"), Duration.seconds(10)),
        );
        yield* TestClock.adjust(1);
        expect(yield* waiting.settled).toBe(false);

        yield* Scope.close(scope, Exit.void);
        // Far less than the 10 seconds the waiter was given.
        yield* TestClock.adjust(1);

        expect(yield* client.buffer(key)).toBeUndefined();
        expect(client.list(listId)).toBeUndefined();
        expect(yield* waiting.settled).toBe(true);
        expect(yield* waiting.outcome).toEqual({ _tag: "Success", value: undefined });
      }),
    );
  });

  describe("awaitRevision", () => {
    it.effect("resolves when a later sync reaches the revision, even for a buffer not yet held", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        const text = "final\n";
        const waiting = yield* forkRequest(
          client.awaitRevision(key, fileContentRevision(text), Duration.millis(250)),
        );
        yield* TestClock.adjust(100);
        expect(yield* waiting.settled).toBe(false);

        // A sync of another text wakes it, and it keeps waiting.
        yield* open(client, "middle\n");
        yield* TestClock.adjust(1);
        expect(yield* waiting.settled).toBe(false);

        yield* open(client, text);
        expect(yield* waiting.outcome).toMatchObject({
          _tag: "Success",
          value: { text, revision: fileContentRevision(text) },
        });
      }),
    );

    it.effect("answers at once for a held revision, and undefined after the wait for another", () =>
      Effect.gen(function* () {
        const client = yield* BufferStore.connect;
        const text = "held\n";
        yield* open(client, text);

        const held = yield* client.awaitRevision(key, fileContentRevision(text), Duration.millis(250));
        expect(held?.text).toBe(text);

        const missing = yield* forkRequest(
          client.awaitRevision(key, fileContentRevision("absent\n"), Duration.millis(250)),
        );
        yield* TestClock.adjust(249);
        expect(yield* missing.settled).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* missing.outcome).toEqual({ _tag: "Success", value: undefined });
      }),
    );
  });
});
