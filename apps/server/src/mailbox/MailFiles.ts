// oxlint-disable effecttsgo/node-builtin-import -- reflinked copies and streaming hashes are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  MailboxStorageError,
  type MailFile,
  MailFileHash,
  MailFileProgress,
  type MailId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as MailThumbnails from "./MailThumbnails.ts";

const KEPT_FREE_BYTES = 10 * 1024 ** 3;

export interface KeptFile {
  readonly sha256: MailFileHash;
  readonly bytes: number;
}

export class MailFileOffsetError extends Schema.TaggedError<MailFileOffsetError>()(
  "MailFileOffsetError",
  { progress: MailFileProgress },
) {}

export class MailFileSpoiltError extends Schema.TaggedError<MailFileSpoiltError>()(
  "MailFileSpoiltError",
  { sha256: MailFileHash },
) {}

export class MailFiles extends Context.Service<
  MailFiles,
  {
    readonly pathOf: (sha256: MailFileHash) => string;
    readonly isHere: (sha256: MailFileHash) => Effect.Effect<boolean>;
    readonly progressOf: (
      mailId: MailId,
      files: ReadonlyArray<MailFile>,
    ) => Effect.Effect<ReadonlyArray<MailFileProgress>>;
    readonly keepCopyOf: (path: string) => Effect.Effect<KeptFile, MailboxStorageError>;
    readonly adopt: (
      sha256: MailFileHash,
      path: string,
    ) => Effect.Effect<void, MailboxStorageError>;
    readonly receive: (input: {
      readonly mailId: MailId;
      readonly file: MailFile;
      readonly offset: number;
      readonly body: Stream.Stream<Uint8Array, unknown>;
    }) => Effect.Effect<
      MailFileProgress,
      MailFileOffsetError | MailFileSpoiltError | MailboxStorageError
    >;
  }
>()("t3/mailbox/MailFiles") {}

export const hashOfFile = Effect.fn("MailFiles.hashOfFile")(function* (file: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { hash, bytes } = yield* fileSystem.stream(file).pipe(
    Stream.runFold(
      () => ({ hash: NodeCrypto.createHash("sha256"), bytes: 0 }),
      ({ hash, bytes }, chunk) => ({ hash: hash.update(chunk), bytes: bytes + chunk.byteLength }),
    ),
  );
  return { sha256: MailFileHash.make(hash.digest("hex")), bytes };
});

const asStorageError =
  (operation: string) =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    body.pipe(
      Effect.mapError((error) =>
        error instanceof PlatformError.PlatformError
          ? new MailboxStorageError({ operation, cause: error })
          : (error as Exclude<E, PlatformError.PlatformError>),
      ),
    );

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const thumbnails = yield* Effect.serviceOption(MailThumbnails.MailThumbnails);
  const hashOf = (file: string) =>
    hashOfFile(file).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
  const folder = path.join(stateDir, "mailbox", "files");

  const locks = yield* KeyedLock.make<string>();

  const pathOf = (sha256: MailFileHash) => path.join(folder, sha256);

  const enqueueThumbnail = (sha256: MailFileHash) =>
    Option.isSome(thumbnails) ? thumbnails.value.enqueue(pathOf(sha256)) : Effect.void;

  const isHere = (sha256: MailFileHash) =>
    fileSystem.exists(pathOf(sha256)).pipe(Effect.orElseSucceed(() => false));

  const partOf = (mailId: MailId, sha256: MailFileHash) =>
    path.join(folder, `${sha256}.${mailId}.part`);

  const progressOf = Effect.fn("MailFiles.progressOf")(function* (
    mailId: MailId,
    files: ReadonlyArray<MailFile>,
  ) {
    const freeDiskBytes = yield* FreeDiskBytes;
    const free = yield* Effect.cached(freeDiskBytes(stateDir));
    return yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* ({ sha256, bytes }) {
        if (yield* isHere(sha256)) return { sha256, state: "here" as const, receivedBytes: bytes };
        const receivedBytes = yield* fileSystem.stat(partOf(mailId, sha256)).pipe(
          Effect.map(({ size }) => Number(size)),
          Effect.orElseSucceed(() => 0),
        );
        const fits = (yield* free) - (bytes - receivedBytes) >= KEPT_FREE_BYTES;
        return {
          sha256,
          state: fits ? ("arriving" as const) : ("left_with_sender" as const),
          receivedBytes,
        };
      }),
      { concurrency: 8 },
    );
  });

  const keepCopyOf = Effect.fn("MailFiles.keepCopyOf")(function* (source: string) {
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    const copy = path.join(folder, `${yield* random.uuidV4()}.copy`);
    return yield* Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => NodeFSP.copyFile(source, copy, NodeFSP.constants.COPYFILE_FICLONE),
        catch: (cause) => new MailboxStorageError({ operation: "files.copy", cause }),
      });
      const kept = yield* hashOf(copy);
      yield* fileSystem.rename(copy, pathOf(kept.sha256));
      yield* enqueueThumbnail(kept.sha256);
      return kept;
    }).pipe(Effect.ensuring(fileSystem.remove(copy, { force: true }).pipe(Effect.ignore)));
  }, asStorageError("files.keepCopyOf"));

  const adopt: MailFiles["Service"]["adopt"] = Effect.fn("MailFiles.adopt")(function* (
    sha256,
    source,
  ) {
    if (yield* isHere(sha256)) return;
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    const link = path.join(folder, `${yield* random.uuidV4()}.copy`);
    yield* fileSystem.link(source, link).pipe(
      Effect.catch(() => fileSystem.copyFile(source, link)),
      Effect.andThen(fileSystem.rename(link, pathOf(sha256))),
      Effect.andThen(enqueueThumbnail(sha256)),
      Effect.ensuring(fileSystem.remove(link, { force: true }).pipe(Effect.ignore)),
    );
  }, asStorageError("files.adopt"));

  const append = Effect.fn("MailFiles.append")(function* (
    part: string,
    room: number,
    body: Stream.Stream<Uint8Array, unknown>,
  ) {
    const file = yield* fileSystem.open(part, { flag: "a" });
    let left = room;
    yield* body.pipe(
      Stream.catch(() => Stream.empty),
      Stream.takeWhile(() => left >= 0),
      Stream.runForEach((chunk) => {
        left -= chunk.byteLength;
        return left < 0 ? Effect.void : file.writeAll(chunk);
      }),
    );
    yield* file.sync;
    return left < 0 ? "too_long" : "fits";
  }, Effect.scoped);

  const receive: MailFiles["Service"]["receive"] = Effect.fn("MailFiles.receive")(function* ({
    mailId,
    file,
    offset,
    body,
  }) {
    const { sha256, bytes } = file;
    const part = partOf(mailId, sha256);
    const progress = Effect.gen(function* () {
      const [found] = yield* progressOf(mailId, [file]);
      return found ?? { sha256, state: "arriving" as const, receivedBytes: 0 };
    });
    return yield* Effect.gen(function* () {
      const before = yield* progress;
      if (before.state === "here") {
        yield* fileSystem.remove(part, { force: true });
        return before;
      }
      if (before.state === "left_with_sender") return before;
      if (before.receivedBytes !== offset) {
        return yield* new MailFileOffsetError({ progress: before });
      }
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      const written = yield* append(part, bytes - offset, body);
      const after = yield* progress;
      if (written === "fits" && after.receivedBytes < bytes) return after;
      const isWhole = written === "fits" && (yield* hashOf(part)).sha256 === sha256;
      if (!isWhole) {
        yield* fileSystem.remove(part, { force: true });
        return yield* new MailFileSpoiltError({ sha256 });
      }
      yield* fileSystem.rename(part, pathOf(sha256));
      yield* enqueueThumbnail(sha256);
      return { sha256, state: "here" as const, receivedBytes: bytes };
    }).pipe((receiving) => locks.withLock(part, receiving));
  }, asStorageError("files.receive"));

  return MailFiles.of({ pathOf, isHere, progressOf, keepCopyOf, adopt, receive });
});

export const layer = Layer.effect(MailFiles, make);
