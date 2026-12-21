// Entry point of the bundle a sandbox runs. The pipe is its whole lifetime: when stdin closes, the
// scope kills every job and the process ends.
// oxlint-disable effecttsgo/node-builtin-import -- This process runs alone in the sandbox, outside the server's services.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { ComputeTargetRef, type ComputeWorkerFrame } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { failure } from "../Core.ts";
import { makeGuestWorkspace } from "../workspace/GuestWorkspace.ts";
import { encodeFrame } from "./Frames.ts";
import { serveWorker } from "./Guest.ts";
import { makeSupervisor } from "./Supervisor.ts";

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
  const [targetId, generation] = process.argv.slice(2);
  const target = yield* Schema.decodeUnknownEffect(ComputeTargetRef)({
    targetId,
    generation: Number(generation),
  });
  const home = NodePath.join(NodeOS.homedir(), "t3-compute");
  const supervisor = yield* makeSupervisor({
    target,
    environment: process.env,
    ...makeGuestWorkspace({
      stateDir: NodePath.join(home, "state"),
      skillsDir: NodePath.join(home, "skills"),
    }),
  });
  yield* serveWorker({
    incoming: NodeStream.fromReadable({ evaluate: () => process.stdin, onError: (cause) => cause }),
    send,
    target,
    channel: supervisor.channel("controller"),
  });
}).pipe(Effect.scoped);

NodeRuntime.runMain(
  main.pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
