import { decodeUtf8 } from "@t3tools/provider-core/server/collectStreamText";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  openMediaFile,
  realPathWithoutNativeResolver,
  streamMediaFile,
} from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Holds 200,000 characters in any script. */
const MAX_BYTES = 600_000;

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
        return `\`${this.path}\` is too large: a note holds ${MAX_BYTES / 1000} KB.`;
      case "binary":
        return `\`${this.path}\` is a binary file. A note holds UTF-8 text.`;
      case "empty":
        return `\`${this.path}\` is empty. To delete the note, pass an empty \`text\`.`;
    }
  }
}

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
    const named = isInside(requested) || isWithinRoot(path, requested, input.checkout);
    return yield* fail(named ? "missing" : "outside");
  }
  if (!isInside(file)) return yield* fail("outside");
  const isServerInternalPath = yield* makeIsServerInternalPath;
  if (yield* isServerInternalPath(file)) return yield* fail("private");

  // It refuses a file that was swapped since its path was resolved.
  const opened = yield* openMediaFile(file).pipe(Effect.orElseSucceed(() => null));
  if (opened === null) return yield* fail("missing");
  if (!input.anywhere && opened.info.nlink !== 1n) return yield* fail("linked");
  const { size } = opened.info;
  if (size > BigInt(MAX_BYTES)) return yield* fail("tooLarge");
  const content = streamMediaFile(opened, 0n, size);
  if (content === null) return yield* fail("empty");
  const bytes = yield* Stream.mkUint8Array(content).pipe(Effect.mapError(() => fail("missing")));
  const { text, invalidUtf8 } = decodeUtf8(bytes);
  return invalidUtf8 || text.includes("\0") ? yield* fail("binary") : text;
}, Effect.scoped);
