import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { realPathWithoutNativeResolver } from "../../../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../../../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../../../workspace/KnownWorkspaces.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const mailFilePath = Effect.fn("mcp.mailFilePath")(function* (input: {
  readonly path: string;
  readonly checkout: string | null;
  readonly anywhere: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (input.checkout === null && !path.isAbsolute(input.path)) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Pass \`${input.path}\` as an absolute path: this client has no checkout here.`,
    });
  }
  const requested = path.resolve(input.checkout ?? "/", input.path);
  const file = yield* realPathWithoutNativeResolver(requested);
  if (!input.anywhere) {
    const checkout =
      input.checkout === null ? null : yield* realPathWithoutNativeResolver(input.checkout);
    if (file === null || checkout === null || !isWithinRoot(path, file, checkout)) {
      return yield* refused(
        checkout === null
          ? "Only a client with full access may send files."
          : `\`${input.path}\` is no file in this thread's checkout. Copy it there: only a full-access caller may send one from elsewhere.`,
      );
    }
  }
  const info = file === null ? null : yield* fs.stat(file).pipe(Effect.orElseSucceed(() => null));
  if (file === null || info?.type !== "File") {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `This call sent nothing: there is no file \`${input.path}\`.`,
    });
  }
  if (!input.anywhere && Option.exists(info.nlink, (links) => links > 1)) {
    return yield* refused(
      `\`${input.path}\` is a hard link. Send a copy of it: only a full-access caller may send a linked file.`,
    );
  }
  const isServerInternalPath = yield* makeIsServerInternalPath;
  if (yield* isServerInternalPath(file)) {
    return yield* refused(`\`${input.path}\` is T3 Code's own data, which no mail may carry.`);
  }
  const name = path.basename(requested);
  return { path: file, name: name === path.basename(file) ? undefined : name };
});
