import type {
  ComputeDeployInput,
  ComputeDeployment,
  ComputeFailure,
  ComputeWorkerCommand,
  ComputeWorkspaceId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor } from "./ComputePorts.ts";
import { failure, fingerprint, operationId, publicResult, ref } from "./Core.ts";
import { machineRight } from "./MachineRight.ts";
import { inHome, validDeployFolder } from "./Policy.ts";
import type { ControllerPorts } from "./Routing.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";
import { inside } from "./worker/Files.ts";

const HOUR = 60 * 60_000;

// The sandbox and the machine fail alike, and what to do next differs. `link` is the machine.
const inSandbox = (error: ComputeFailure) =>
  error.code === "unavailable" && error.reason === "link"
    ? failure("unavailable", "channel")
    : error;
const onMachine = (error: ComputeFailure, delivers: boolean) => {
  if (error.code !== "unavailable" || error.reason === "storage") return error;
  // Its answer can be lost after the files are in place.
  return delivers ? failure("outcome_unknown", "link") : failure("unavailable", "link");
};

export function deployments(
  ports: ControllerPorts,
  lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore,
) {
  const { policy, workspaces } = ports;
  const turns = new Map<string, Semaphore.Semaphore>();
  /** Two at once to one folder: the later call packs after the first is there, so it wins. */
  const turnOf = (key: string) => {
    const turn = turns.get(key) ?? Semaphore.makeUnsafe(1);
    turns.set(key, turn);
    return turn;
  };

  /** A folder that starts with `~/` can only be looked up with it. */
  const rightTo = (actor: ComputeActor, input: ComputeDeployInput) =>
    machineRight(ports, actor, input, {
      name: "deploy",
      roots: [input.folder],
      covers: (roots) =>
        inHome(input.folder) || roots.some((root) => inside(root, input.folder)),
      lastsMs: HOUR,
    });

  const deploy = Effect.fn("ComputeService.deploy")(function* (
    actor: ComputeActor,
    input: ComputeDeployInput,
  ) {
    const { threadId, bindingRevision, path } = input;
    if (!validDeployFolder(inHome(input.folder) ? input.folder.slice(1) : input.folder))
      return yield* failure("invalid_request", "roots");
    const authority = yield* policy.resolve(actor, threadId);
    const { workspaceId } = yield* checkBound(ports, authority, bindingRevision);

    /** Asks the machine with the right as it was read last. */
    const tell = (
      { channel, target, authority }: Effect.Success<ReturnType<typeof rightTo>>,
      folder: string,
      command: ComputeWorkerCommand,
    ) =>
      channel
        .request({
          version: 1,
          operationId: operationId(),
          target: ref(target),
          command,
          context: {
            threadId,
            workspaceId,
            bindingRevision,
            policyRevision: authority.policyRevision,
            roots: [folder],
          },
        })
        .pipe(
          Effect.mapError((error) =>
            onMachine(error, command.kind === "deliver" && command.step === "swap"),
          ),
          publicResult,
        );

    // Before the sandbox packs anything: most refusals come from here.
    const asked = yield* rightTo(actor, input);
    const place = yield* tell(asked, input.folder, {
      kind: "deliver",
      step: "check",
      folder: input.folder,
    });
    if (place.kind !== "folder") return yield* failure("unavailable", "protocol");
    const folder = place.path;

    const copy = Effect.fn("ComputeController.deliver")(function* () {
      const binding = yield* checkBound(ports, authority, bindingRevision);
      let right = yield* rightTo(actor, { ...input, folder });
      const sandbox = workspaceAccess(ports, actor, authority, binding, "exec");
      // A capture clears the worker's store, so none may begin before the archive is here.
      const packed = yield* lockOf(workspaceId)
        .withPermit(workspaces.pack(sandbox, path))
        .pipe(Effect.mapError(inSandbox));

      const request = Effect.fn("ComputeController.toMachine")(function* (
        command: ComputeWorkerCommand,
      ) {
        // A copy can be thousands of requests. Each step of the delivery always checks again.
        if (command.kind === "deliver" || (yield* Clock.currentTimeMillis) - right.atMs >= 1000)
          right = yield* rightTo(actor, { ...input, folder });
        return yield* tell(right, folder, command);
      }, publicResult);
      // It only takes away, so it goes out by the last right even if that has ended since.
      const discard = (named: readonly string[]) =>
        tell(right, folder, { kind: "deliver", step: "discard", folder, named }).pipe(
          Effect.timeout("10 seconds"),
          Effect.ignore,
        );
      return yield* Effect.gen(function* () {
        const { digest } = packed;
        const { projectId } = right;
        yield* workspaces.send({ request }, packed);
        yield* request({ kind: "deliver", step: "unpack", folder, digest, projectId });
        const result = yield* request({ kind: "deliver", step: "swap", folder });
        if (result.kind !== "delivered") return yield* failure("unavailable", "protocol");
        const { files, kept } = result;
        if (kept) yield* discard(kept);
        return {
          machine: right.target.name,
          folder,
          files,
          sizeBytes: packed.sizeBytes,
          ...(kept && { kept }),
        } satisfies ComputeDeployment;
      }).pipe(Effect.onError(() => discard([])));
    });
    const turn = turnOf(fingerprint([threadId, asked.target.targetId, folder]));
    return yield* turn.withPermit(copy());
  }, publicResult);
  return { deploy };
}
