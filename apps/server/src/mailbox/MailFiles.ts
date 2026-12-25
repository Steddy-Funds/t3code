// oxlint-disable effecttsgo/node-builtin-import -- reflinked copies and streaming hashes are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  MailboxStorageError,
  type MailFile,
  MailFileHash,
  type MailFileProgress,
  type MailFileState,
  type MailId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";

const KEPT_FREE_BYTES = 10 * 1024 ** 3;

export interface KeptFile {
  readonly sha256: MailFileHash;
  readonly bytes: number;
}

export class MailFiles extends Context.Service<
  MailFiles,
  {
    readonly pathOf: (sha256: MailFileHash) => string;
    readonly isHere: (sha256: MailFileHash) => Effect.Effect<boolean>;
    readonly statesOf: (
      files: ReadonlyArray<MailFile>,
    ) => Effect.Effect<ReadonlyMap<MailFileHash, MailFileState>>;
    readonly progressOf: (
      mailId: MailId,
      files: ReadonlyArray<MailFile>,
    ) => Effect.Effect<ReadonlyArray<MailFileProgress>>;
    readonly keepCopyOf: (path: string) => Effect.Effect<KeptFile, MailboxStorageError>;
  }
>()("t3/mailbox/MailFiles") {}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const folder = path.join(stateDir, "mailbox", "files");

  const pathOf = (sha256: MailFileHash) => path.join(folder, sha256);

  const isHere = (sha256: MailFileHash) =>
    fileSystem.exists(pathOf(sha256)).pipe(Effect.orElseSucceed(() => false));

  const statesOf = Effect.fn("MailFiles.statesOf")(function* (files: ReadonlyArray<MailFile>) {
    const freeDiskBytes = yield* FreeDiskBytes;
    const free = yield* Effect.cached(freeDiskBytes(stateDir));
    const states = yield* Effect.forEach(
      files,
      ({ sha256, bytes }) =>
        Effect.gen(function* () {
          if (yield* isHere(sha256)) return [sha256, "here"] as const;
          const fits = (yield* free) - bytes >= KEPT_FREE_BYTES;
          return [sha256, fits ? "arriving" : "left_with_sender"] as const;
        }),
      { concurrency: 8 },
    );
    return new Map(states);
  });

  const partOf = (mailId: MailId, sha256: MailFileHash) =>
    path.join(folder, `${sha256}.${mailId}.part`);

  const progressOf = Effect.fn("MailFiles.progressOf")(function* (
    mailId: MailId,
    files: ReadonlyArray<MailFile>,
  ) {
    const states = yield* statesOf(files);
    return yield* Effect.forEach(files, ({ sha256, bytes }) => {
      const state = states.get(sha256) ?? "arriving";
      const receivedBytes =
        state === "here"
          ? Effect.succeed(bytes)
          : fileSystem.stat(partOf(mailId, sha256)).pipe(
              Effect.map(({ size }) => Number(size)),
              Effect.orElseSucceed(() => 0),
            );
      return Effect.map(receivedBytes, (receivedBytes) => ({ sha256, state, receivedBytes }));
    });
  });

  const hashOf = (file: string) =>
    fileSystem.stream(file).pipe(
      Stream.runFold(
        () => ({ hash: NodeCrypto.createHash("sha256"), bytes: 0 }),
        ({ hash, bytes }, chunk) => ({
          hash: hash.update(chunk),
          bytes: bytes + chunk.byteLength,
        }),
      ),
      Effect.map(({ hash, bytes }) => ({ sha256: MailFileHash.make(hash.digest("hex")), bytes })),
    );

  const keepCopyOf = Effect.fn("MailFiles.keepCopyOf")(
    function* (source: string) {
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      const copy = path.join(folder, `${yield* random.uuidV4()}.copy`);
      return yield* Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => NodeFSP.copyFile(source, copy, NodeFSP.constants.COPYFILE_FICLONE),
          catch: (cause) => new MailboxStorageError({ operation: "files.copy", cause }),
        });
        const kept = yield* hashOf(copy);
        yield* fileSystem.rename(copy, pathOf(kept.sha256));
        return kept;
      }).pipe(Effect.ensuring(fileSystem.remove(copy, { force: true }).pipe(Effect.ignore)));
    },
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.fail(new MailboxStorageError({ operation: "files.keepCopyOf", cause })),
    }),
  );

  return MailFiles.of({ pathOf, isHere, statesOf, progressOf, keepCopyOf });
});

export const layer = Layer.effect(MailFiles, make);
