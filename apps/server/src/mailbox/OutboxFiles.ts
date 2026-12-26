// oxlint-disable effecttsgo/node-builtin-import -- opening without following links, reading the open handle and hard links are missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";
import { MailboxStorageError, MailFileHash, type MailMessageId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as OutboxStore from "./OutboxStore.ts";

const FILE_HEADER_BYTES = 4_096;

export interface CopiedFile {
  readonly sha256: MailFileHash;
  readonly bytes: number;
  readonly header: Uint8Array;
}

export class OutboxFileUnreadable extends Schema.TaggedError<OutboxFileUnreadable>()(
  "OutboxFileUnreadable",
  { path: Schema.String, cause: Schema.Defect() },
) {}

export class OutboxFiles extends Context.Service<
  OutboxFiles,
  {
    readonly pathOf: (messageId: MailMessageId, sha256: MailFileHash) => string;
    readonly copy: (
      messageId: MailMessageId,
      path: string,
    ) => Effect.Effect<CopiedFile, OutboxFileUnreadable | MailboxStorageError>;
    readonly write: (
      messageId: MailMessageId,
      text: string,
    ) => Effect.Effect<CopiedFile, MailboxStorageError>;
    readonly drop: (messageId: MailMessageId) => Effect.Effect<void>;
  }
>()("t3/mailbox/OutboxFiles") {}

const openSameFile = async (path: string) => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  const handle = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new Error("It isn't a regular file.");
    const there = await NodeFSP.lstat(path, { bigint: true });
    const isSame = there.ino === opened.ino && there.dev === opened.dev;
    if (!isSame || (await NodeFSP.realpath(path)) !== path) {
      throw new Error("The path leads somewhere else than when it was checked.");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
};

const copyTo = async (source: AsyncIterable<Uint8Array>, target: string) => {
  const hash = NodeCrypto.createHash("sha256");
  const headerParts: Array<Uint8Array> = [];
  let bytes = 0;
  await NodeStreamPromises.pipeline(
    source,
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        if (bytes < FILE_HEADER_BYTES) headerParts.push(Buffer.from(chunk));
        hash.update(chunk);
        bytes += chunk.byteLength;
        yield chunk;
      }
    },
    NodeFS.createWriteStream(target, { flush: true, mode: 0o600 }),
  );
  return {
    sha256: MailFileHash.make(hash.digest("hex")),
    bytes,
    header: new Uint8Array(Buffer.concat(headerParts).subarray(0, FILE_HEADER_BYTES)),
  };
};

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* OutboxStore.OutboxStore;
  const root = path.join(stateDir, "mailbox", "outbox-files");
  const folderOf = (messageId: MailMessageId) => path.join(root, messageId);
  const pathOf = (messageId: MailMessageId, sha256: MailFileHash) =>
    path.join(folderOf(messageId), sha256);

  const drop = (messageId: MailMessageId) =>
    fileSystem.remove(folderOf(messageId), { recursive: true, force: true }).pipe(Effect.ignore);

  const storageError = (cause: unknown) =>
    new MailboxStorageError({ operation: "outbox.copy", cause });

  const keep = Effect.fn("OutboxFiles.keep")(
    function* (messageId: MailMessageId, source: AsyncIterable<Uint8Array>) {
      const folder = folderOf(messageId);
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      const part = yield* fileSystem.makeTempFile({ directory: folder, prefix: "copy-" });
      const copied = yield* Effect.tryPromise({
        try: () => copyTo(source, part),
        catch: storageError,
      });
      yield* fileSystem.rename(part, pathOf(messageId, copied.sha256));
      return copied;
    },
    Effect.catchTags({ PlatformError: (cause) => Effect.fail(storageError(cause)) }),
  );

  yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(root))) return;
    const wanted: ReadonlySet<string> = yield* store.messagesWithWaitingFiles;
    const folders = yield* fileSystem.readDirectory(root);
    yield* Effect.forEach(
      folders.filter((folder) => !wanted.has(folder)),
      (folder) => fileSystem.remove(path.join(root, folder), { recursive: true, force: true }),
      { discard: true },
    );
  }).pipe(Effect.ignoreCause({ log: true }));

  return OutboxFiles.of({
    pathOf,
    copy: Effect.fn("OutboxFiles.copy")(
      function* (messageId, source) {
        const handle = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => openSameFile(source),
            catch: (cause) => new OutboxFileUnreadable({ path: source, cause }),
          }),
          (opened) => Effect.promise(() => opened.close().catch(() => undefined)),
        );
        return yield* keep(messageId, handle.createReadStream({ autoClose: false }));
      },
      (copying) => Effect.scoped(copying),
    ),
    write: Effect.fn("OutboxFiles.write")(function* (messageId, text) {
      const bytes = new TextEncoder().encode(text);
      return yield* keep(
        messageId,
        (async function* () {
          yield bytes;
        })(),
      );
    }),
    drop,
  });
});

export const layer = Layer.effect(OutboxFiles, make);
