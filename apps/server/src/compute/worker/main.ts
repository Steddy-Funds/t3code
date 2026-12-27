// Entry point of the bundle a sandbox runs. As root it supervises: the pipe is its whole lifetime,
// so when stdin closes every job is killed. With `files` it is that supervisor's helper, which
// opens workspace files and connections as a job account, so they reach only what a job can.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { ComputeTargetRef, type ComputeWorkerFrame } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { failure } from "../Core.ts";
import { attachmentsDirectory } from "../workspace/Attach.ts";
import { makeGuestWorkspace } from "../workspace/GuestWorkspace.ts";
import { makeAccounts } from "./Accounts.ts";
import { encodeFrame } from "./Frames.ts";
import { serveWorker } from "./Guest.ts";
import { imageNode, STATE } from "./Processes.ts";
import { makeSupervisor } from "./Supervisor.ts";

const readTarget = Schema.decodeUnknownEffect(ComputeTargetRef);

const send = (frame: ComputeWorkerFrame) =>
  encodeFrame(frame).pipe(
    Effect.flatMap((bytes) =>
      Effect.callback<void, ReturnType<typeof failure>>((resume) => {
        process.stdout.write(bytes, (error) =>
          resume(error ? Effect.fail(failure("unavailable", "channel")) : Effect.void),
        );
      }),
    ),
  );

const main = Effect.gen(function* () {
  const [mode, targetId, generation, jobPath = "", ownMemoryBytes, docker] = process.argv.slice(2);
  const target = yield* readTarget({ targetId, generation: Number(generation) });
  const serve = (supervisor: Effect.Success<ReturnType<typeof makeSupervisor>>) =>
    serveWorker({
      incoming: NodeStream.fromReadable({
        evaluate: () => process.stdin,
        onError: (cause) => cause,
      }),
      send,
      target,
      channel: supervisor.channel("controller"),
    });
  if (mode === "files")
    return yield* serve(yield* makeSupervisor({ target, environment: process.env }));

  // On the threads' disk, whichever that is. Paths are only used where no link is in them.
  const stateDir = yield* (yield* FileSystem.FileSystem).realPath(STATE);
  yield* serve(
    yield* makeSupervisor({
      target,
      disk: stateDir,
      environment: { ...process.env, SHELL: "/bin/bash", TMPDIR: "/tmp" },
      node: yield* Effect.promise(() => imageNode(jobPath)),
      accounts: yield* makeAccounts({
        target,
        path: jobPath,
        withDocker: docker === "docker",
        ownMemoryBytes: Number(ownMemoryBytes),
        environment: process.env,
        command: [
          process.execPath,
          process.argv[1] ?? "",
          "files",
          target.targetId,
          String(target.generation),
        ],
      }),
      ...makeGuestWorkspace({
        stateDir,
        skillsDir: "/opt/t3-compute/skills",
        attachmentsDir: attachmentsDirectory,
      }),
    }),
  );
}).pipe(Effect.scoped);

NodeRuntime.runMain(
  main.pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
