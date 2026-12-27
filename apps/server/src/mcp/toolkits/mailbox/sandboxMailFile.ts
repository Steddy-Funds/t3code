import { type ComputeFailure, OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ComputeService } from "../../../compute/ComputeService.ts";
import { fingerprint } from "../../../compute/Core.ts";
import * as ServerConfig from "../../../config.ts";

const MAX_MEGABYTES = 64;

const refusal = (path: string, { code, reason }: ComputeFailure) => {
  const refused = (kind: OrchestratorMcpFailure["code"], why: string) =>
    new OrchestratorMcpFailure({ code: kind, message: `This call sent nothing: ${why}` });
  if (reason === "quota")
    return refused("invalid_request", `\`${path}\` is over ${MAX_MEGABYTES} MB.`);
  if (reason === "withheld")
    return refused(
      "capability_denied",
      `\`${path}\` stays in the sandbox: its name suggests logins.`,
    );
  if (reason === "saved_value")
    return refused("capability_denied", `\`${path}\` holds a login or key saved for this project.`);
  if (code === "denied")
    return refused("capability_denied", `\`${path}\` may not leave this sandbox.`);
  if (code === "not_found")
    return refused("invalid_request", `there is no file \`${path}\` in this sandbox.`);
  return refused(
    "orchestration_error",
    `\`${path}\` couldn't be read from the sandbox. Try again, or send the mail without it.`,
  );
};

export const makeSandboxMailFiles = Effect.gen(function* () {
  const compute = yield* ComputeService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const threads = yield* KeyedLock.make<ThreadId>();
  const copies = path.join(stateDir, "mail-from-sandbox");
  const folderOf = (threadId: ThreadId) => path.join(copies, fingerprint(threadId));
  yield* fs
    .remove(copies, { recursive: true, force: true })
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("copies of a sandbox's mail files were not cleared", { cause }),
      ),
    );

  return {
    copyHere: Effect.fn("mcp.sandboxMailFile")(function* (threadId: ThreadId, file: string) {
      const bytes = yield* compute
        .readToPublish(
          { kind: "thread", threadId },
          { threadId, path: file, maxBytes: MAX_MEGABYTES * 1024 * 1024 },
        )
        .pipe(Effect.mapError((error) => refusal(file, error)));
      const name = file.slice(file.lastIndexOf("/") + 1);
      const folder = path.join(folderOf(threadId), fingerprint(file));
      const copy = path.join(folder, "file");
      const realPath = yield* fs.makeDirectory(folder, { recursive: true }).pipe(
        Effect.andThen(fs.writeFile(copy, bytes, { mode: 0o600 })),
        Effect.andThen(fs.realPath(copy)),
        Effect.tapError((cause) =>
          Effect.logWarning("a sandbox's mail file was not copied", { threadId, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: `This call sent nothing: \`${file}\` couldn't be copied out of the sandbox.`,
            }),
        ),
      );
      return { path: realPath, name };
    }),
    whileCopied: <A, E, R>(threadId: ThreadId, send: Effect.Effect<A, E, R>) =>
      threads.withLock(
        threadId,
        send.pipe(
          Effect.ensuring(fs.remove(folderOf(threadId), { recursive: true }).pipe(Effect.ignore)),
        ),
      ),
  };
});
