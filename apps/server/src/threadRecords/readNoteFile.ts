// oxlint-disable effecttsgo/node-builtin-import -- FileSystem has neither lstat nor the descriptor's own path.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { decodeUtf8 } from "@t3tools/provider-core/server/collectStreamText";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type OpenMediaFile,
  openMediaFile,
  realPathWithoutNativeResolver,
  streamMediaFile,
} from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Holds 200,000 characters in any script. */
export const MAX_NOTE_BYTES = 600_000;

export class NoteFileError extends Schema.TaggedError<NoteFileError>()("NoteFileError", {
  path: Schema.String,
  reason: Schema.Literals([
    "missing",
    "outside",
    "private",
    "linked",
    "tooLarge",
    "binary",
    "empty",
  ]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return `No file that can be read at \`${this.path}\`.`;
      case "outside":
        return `\`${this.path}\` is outside this thread's checkout. Only a full-access thread may save such a file.`;
      case "private":
        return `\`${this.path}\` is T3 Code's own data, which no note may hold.`;
      case "linked":
        return `\`${this.path}\` has a second hard link, which may be outside this thread's checkout. Save a copy of it.`;
      case "tooLarge":
        return `\`${this.path}\` is too large: a note holds ${MAX_NOTE_BYTES / 1000} KB.`;
      case "binary":
        return `\`${this.path}\` is a binary file. A note holds UTF-8 text.`;
      case "empty":
        return `\`${this.path}\` is empty. To delete the note, pass an empty \`text\`.`;
    }
  }
}

/** A file's text, or why a note can't hold it. */
export const noteText = (path: string, bytes: Uint8Array): Effect.Effect<string, NoteFileError> => {
  if (bytes.length === 0) return Effect.fail(new NoteFileError({ path, reason: "empty" }));
  const { text, invalidUtf8 } = decodeUtf8(bytes);
  return invalidUtf8 || text.includes("\0")
    ? Effect.fail(new NoteFileError({ path, reason: "binary" }))
    : Effect.succeed(text);
};

const DESCRIPTORS = "/proc/self/fd";
const knowsDescriptorPaths = NodeFS.existsSync(DESCRIPTORS);
/** Enough that nobody swaps a folder in time for every one of them. */
const PATH_CHECKS = 64;

/**
 * Whether the open file lies at `file`. A folder above it can be swapped for a link and back between
 * any two looks at the path, so only the descriptor tells for sure, and only Linux can be asked.
 */
const liesAt = Effect.fn("liesAt")(function* (file: string, { handle, info }: OpenMediaFile) {
  if (knowsDescriptorPaths) {
    const descriptor = `${DESCRIPTORS}/${handle.fd}`;
    return (yield* Effect.promise(() => NodeFSP.readlink(descriptor).catch(() => null))) === file;
  }
  for (let check = 0; check < PATH_CHECKS; check++) {
    const now = yield* Effect.promise(() =>
      NodeFSP.lstat(file, { bigint: true }).catch(() => null),
    );
    if (now?.dev !== info.dev || now.ino !== info.ino) return false;
    if ((yield* realPathWithoutNativeResolver(file)) !== file) return false;
  }
  return true;
});

/** The deepest part of a path that is there, as a link or not. */
const deepestExisting = (path: Path.Path, file: string) =>
  Effect.promise(async () => {
    let part = file;
    const isThere = () =>
      NodeFSP.lstat(part).then(
        () => true,
        () => false,
      );
    while (path.dirname(part) !== part && !(await isThere())) part = path.dirname(part);
    return part;
  });

/**
 * Reads a file for an agent, which must not get at one it could not read itself: without
 * `anywhere`, only what lies inside `checkout` once every link and `..` is resolved.
 */
export const readNoteFile = Effect.fn("readNoteFile")(function* (input: {
  readonly path: string;
  readonly checkout: string;
  readonly anywhere: boolean;
}) {
  const path = yield* Path.Path;
  const fail = (reason: NoteFileError["reason"]) => new NoteFileError({ path: input.path, reason });
  const requested = path.resolve(input.checkout, input.path);
  const checkout = yield* realPathWithoutNativeResolver(input.checkout);
  const isInside = (file: string) =>
    input.anywhere || (checkout !== null && isWithinRoot(path, file, checkout));

  const file = yield* realPathWithoutNativeResolver(requested);
  if (file === null) {
    // Whether a file outside exists is not for this agent to learn either.
    const part = yield* realPathWithoutNativeResolver(yield* deepestExisting(path, requested));
    return yield* fail(input.anywhere || (part !== null && isInside(part)) ? "missing" : "outside");
  }
  if (!isInside(file)) return yield* fail("outside");
  const isServerInternalPath = yield* makeIsServerInternalPath;
  if (yield* isServerInternalPath(file)) return yield* fail("private");

  const opened = yield* openMediaFile(file).pipe(Effect.orElseSucceed(() => null));
  if (opened === null) return yield* fail("missing");
  if (!input.anywhere) {
    if (!(yield* liesAt(file, opened))) return yield* fail("outside");
    if (opened.info.nlink !== 1n) return yield* fail("linked");
  }
  const { size } = opened.info;
  if (size > BigInt(MAX_NOTE_BYTES)) return yield* fail("tooLarge");
  const content = streamMediaFile(opened, 0n, size);
  if (content === null) return yield* fail("empty");
  const bytes = yield* Stream.mkUint8Array(content).pipe(Effect.mapError(() => fail("missing")));
  return yield* noteText(input.path, bytes);
}, Effect.scoped);
