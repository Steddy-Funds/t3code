import {
  CODE_INTEL_BUFFER_MAX_LENGTH,
  type CodeBufferSync,
  type CodePosition,
  type CodeTextChange,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { LanguageRow } from "./LanguageRegistry.ts";

const MAX_BUFFERS_PER_CLIENT = 8;
const BUFFER_IDLE_MS = 2 * 60_000;
const MAX_LISTS_PER_CLIENT = 4;

/** One client's unsaved text of one file. Only that client's requests ever see it. */
export interface Buffer {
  readonly row: LanguageRow;
  readonly documentLanguageId: string;
  /**
   * What the language server is told: the file's real path, approved by the rule
   * `projects.readFile` applies when the buffer was first synced, or this connection's scratch URI.
   */
  readonly uri: string;
  readonly text: string;
  readonly revision: string;
}

/** Where a buffer lives: the workspace root, and the path as the client names it. */
export interface BufferKey {
  readonly root: string;
  readonly path: string;
}

/** The file a first sync names, already checked by the caller. */
export type BufferTarget = Omit<Buffer, "text" | "revision">;

export type SyncOutcome =
  | { readonly _tag: "synced"; readonly revision: string }
  | { readonly _tag: "stale" }
  | { readonly _tag: "too_large" };

/** A completion list as the server answered it, kept so one item can be resolved later. */
export interface KeptList {
  readonly key: BufferKey;
  readonly revision: string;
  /** The language server's own items, in the order the client got them. */
  readonly items: ReadonlyArray<unknown>;
}

interface Entry {
  buffer: Buffer;
  lastUsedAt: number;
}

/** One RPC connection's buffers and completion lists, dropped when it closes. */
export interface CodeIntelClient {
  /** Present while the client has a buffer of that file, the idle ones dropped. */
  readonly buffer: (key: BufferKey) => Effect.Effect<Buffer | undefined>;
  /**
   * Applies `sync` to the buffer (`change` against its last confirmed revision) and keeps the
   * result only when it hashes to `revision`. `target` is consulted only for a buffer not held.
   */
  readonly sync: (
    key: BufferKey,
    target: BufferTarget,
    sync: CodeBufferSync,
    revision: string,
  ) => Effect.Effect<SyncOutcome>;
  /** The buffer once it reaches `revision`, or `undefined` after `wait`. */
  readonly awaitRevision: (
    key: BufferKey,
    revision: string,
    wait: Duration.Duration,
  ) => Effect.Effect<Buffer | undefined>;
  readonly keepList: (list: KeptList) => string;
  readonly list: (listId: string) => KeptList | undefined;
  /**
   * The URI a scratch document of this connection goes to the language server under. Its secret
   * is the connection's own, so no other connection can name the document.
   */
  readonly scratchUri: (name: string) => string;
}

/** Scratch buffers share the key space with files: this prefix can never begin a client path. */
export const scratchKeyPath = (name: string) => `\u0000scratch/${name}`;

const keyOf = (key: BufferKey) => `${key.root}\u0000${key.path}`;

/** UTF-16 offset of an LSP position; `undefined` when it lies outside `text`. */
function offsetOf(text: string, position: CodePosition): number | undefined {
  let lineStart = 0;
  for (let line = 0; line < position.line; line += 1) {
    const newline = text.indexOf("\n", lineStart);
    if (newline === -1) return undefined;
    lineStart = newline + 1;
  }
  const newline = text.indexOf("\n", lineStart);
  let lineEnd = newline === -1 ? text.length : newline;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
  const offset = lineStart + position.character;
  return offset > lineEnd ? undefined : offset;
}

/**
 * Applies LSP-style changes in order, each against the text the one before left. `undefined`
 * when a range lies outside its text or ends before it starts: the base was not the client's.
 */
export function applyTextChanges(
  text: string,
  changes: ReadonlyArray<CodeTextChange>,
): string | undefined {
  let current = text;
  for (const change of changes) {
    const start = offsetOf(current, change.range.start);
    const end = offsetOf(current, change.range.end);
    if (start === undefined || end === undefined || end < start) return undefined;
    current = current.slice(0, start) + change.text + current.slice(end);
  }
  return current;
}

/**
 * One connection's buffer state. It holds nothing outside memory, so it needs no scope: it goes
 * when the connection's handlers that hold it do. (The RPC layer's own scope closes once the
 * socket's handler is built, before the first request.)
 */
export const connect: Effect.Effect<CodeIntelClient> = Effect.sync(() => {
  const entries = new Map<string, Entry>();
  // Requests waiting for a revision of a file, held apart from the entry: the first sync may not have come.
  const waiters = new Map<string, Array<Deferred.Deferred<void>>>();
  const lists = new Map<string, KeptList>();
  let nextListId = 0;
  const scratchSecret = SecureRandom.uuidV4Unsafe();

  const wake = (id: string) =>
    Effect.suspend(() => {
      const waiting = waiters.get(id);
      if (waiting === undefined) return Effect.void;
      waiters.delete(id);
      return Effect.forEach(waiting, (waiter) => Deferred.succeed(waiter, undefined), {
        discard: true,
      });
    });

  /** Drops idle buffers, then the least recently used past the cap. */
  const evict = (now: number, keep: string | undefined) => {
    for (const [id, entry] of entries) {
      if (id !== keep && now - entry.lastUsedAt > BUFFER_IDLE_MS) entries.delete(id);
    }
    while (entries.size > MAX_BUFFERS_PER_CLIENT) {
      let oldest: [string, Entry] | undefined;
      for (const candidate of entries) {
        if (candidate[0] === keep) continue;
        if (oldest === undefined || candidate[1].lastUsedAt < oldest[1].lastUsedAt) {
          oldest = candidate;
        }
      }
      if (oldest === undefined) break;
      entries.delete(oldest[0]);
    }
  };

  const live = Effect.fnUntraced(function* (id: string) {
    const now = yield* Clock.currentTimeMillis;
    evict(now, undefined);
    const entry = entries.get(id);
    if (entry !== undefined) entry.lastUsedAt = now;
    return entry;
  });

  const buffer: CodeIntelClient["buffer"] = (key) =>
    Effect.map(live(keyOf(key)), (entry) => entry?.buffer);

  const sync: CodeIntelClient["sync"] = Effect.fnUntraced(
    function* (key, target, change, revision) {
      const id = keyOf(key);
      const now = yield* Clock.currentTimeMillis;
      const entry = entries.get(id);
      let text: string | undefined;
      if (change._tag === "open") {
        text = change.text;
      } else if (entry !== undefined && entry.buffer.revision === change.base) {
        text = applyTextChanges(entry.buffer.text, change.changes);
      }
      if (text === undefined) return { _tag: "stale" } as const;
      if (text.length > CODE_INTEL_BUFFER_MAX_LENGTH) {
        entries.delete(id);
        return { _tag: "too_large" } as const;
      }
      if (fileContentRevision(text) !== revision) return { _tag: "stale" } as const;
      entries.set(id, {
        buffer: { ...(entry?.buffer ?? target), text, revision },
        lastUsedAt: now,
      });
      evict(now, id);
      yield* wake(id);
      return { _tag: "synced", revision } as const;
    },
  );

  const awaitRevision: CodeIntelClient["awaitRevision"] = Effect.fnUntraced(
    function* (key, revision, wait) {
      const id = keyOf(key);
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
      for (;;) {
        const entry = yield* live(id);
        if (entry?.buffer.revision === revision) return entry.buffer;
        const left = deadline - (yield* Clock.currentTimeMillis);
        if (left <= 0) return undefined;
        const changed = yield* Deferred.make<void>();
        const waiting = waiters.get(id) ?? [];
        waiting.push(changed);
        waiters.set(id, waiting);
        yield* Deferred.await(changed).pipe(
          Effect.timeoutOption(Duration.millis(left)),
          // A wait that timed out or was cancelled leaves nothing behind.
          Effect.ensuring(
            Effect.sync(() => {
              const still = waiters.get(id)?.filter((waiter) => waiter !== changed) ?? [];
              if (still.length === 0) waiters.delete(id);
              else waiters.set(id, still);
            }),
          ),
        );
      }
    },
  );

  const keepList: CodeIntelClient["keepList"] = (list) => {
    nextListId += 1;
    const listId = String(nextListId);
    lists.set(listId, list);
    for (const old of lists.keys()) {
      if (lists.size <= MAX_LISTS_PER_CLIENT) break;
      lists.delete(old);
    }
    return listId;
  };

  return {
    buffer,
    sync,
    awaitRevision,
    keepList,
    list: (listId) => lists.get(listId),
    scratchUri: (name) => `t3-scratch://${scratchSecret}/${encodeURIComponent(name)}`,
  } satisfies CodeIntelClient;
});
