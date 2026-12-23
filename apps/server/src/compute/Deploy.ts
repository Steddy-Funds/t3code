import type {
  ComputeDeployInput,
  ComputeDeployment,
  ComputeGrant,
  ComputeRawTarget,
  ComputeWorkerCommand,
  ComputeWorkspaceId,
} from "@t3tools/contracts";
import { ComputeFailure, ComputeOperationId, computeRawPermissions } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { mayEdit } from "./Authority.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import { failure, fingerprint, openThread, publicResult, ref, refused } from "./Core.ts";
import type { ApprovedStart, dispatches } from "./Dispatch.ts";
import { fillable, machineFolder, machineNamed } from "./MachineAccess.ts";
import { inHome, mayNameFolder } from "./Policy.ts";
import type { ControllerPorts } from "./Routing.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";
import { inside } from "./worker/Files.ts";

const HOUR = 60 * 60_000;
export type Starts = Pick<ReturnType<typeof dispatches>, "dispatch" | "started">;

// The sandbox and the machine fail alike, and what to do next differs. `link` is the machine.
const inSandbox = (error: ComputeFailure) =>
  error.code === "unavailable" && error.reason === "link"
    ? failure("unavailable", "channel")
    : error;

/** The command a person approved with the folder, if they approved one. */
function startOf(
  { threadId, bindingRevision, clientRequestId, path, folder }: ComputeDeployInput,
  target: ComputeRawTarget,
  approved: ComputeGrant | undefined,
): ApprovedStart | null {
  const command = approved?.scope.kind === "raw" ? approved.scope.deploy?.command : undefined;
  if (!approved || command === undefined) return null;
  return {
    threadId,
    bindingRevision,
    clientRequestId,
    target: ref(target),
    operation: { kind: "exec", cwd: folder, command },
    approved: { grantId: approved.grantId, path },
  };
}

/** Where the files are in place by now, an error would not say so. */
const orNotStarted = <A, R>(effect: Effect.Effect<A, ComputeFailure, R>) =>
  effect.pipe(
    Effect.catchIf(refused, ({ code, reason }) =>
      Effect.succeed({ notStarted: { code, ...(reason && { reason }) } }),
    ),
  );

export function deployments(
  ports: ControllerPorts,
  lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore,
  { dispatch, started }: Starts,
) {
  const { store, policy, workspaces } = ports;
  const turns = new Map<string, Semaphore.Semaphore>();
  /** Two at once to one folder: the later call packs after the first is there, so it wins. */
  const turnOf = (key: string) => {
    const turn = turns.get(key) ?? Semaphore.makeUnsafe(1);
    turns.set(key, turn);
    return turn;
  };

  /**
   * The right to fill this one folder on that machine, and no more. A person gave it for just this,
   * or it comes from the right to run commands there, or for a thread that may switch to a machine
   * from its mode. Only the first starts something.
   */
  const rightTo = Effect.fn("ComputeController.rightToDeploy")(function* (
    actor: ComputeActor,
    { threadId, machine, folder, bindingRevision }: ComputeDeployInput,
    workspaceId: ComputeWorkspaceId,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const { runtimeMode, interactionMode, grants } = authority;
    if (!mayEdit(runtimeMode, interactionMode)) return yield* failure("denied", "grant");
    yield* openThread(store, threadId);
    const { maySwitch, mayAskToDeploy, machines, projectId } = yield* policy.machines(authority);
    const named = machineNamed(machines, machine);
    if (!named) return yield* failure("not_found", "link");
    const target = yield* policy.machineTarget(named.environmentId);
    if (!target) return yield* failure("not_found", "link");
    const covering = (
      covers: (scope: Extract<ComputeGrant["scope"], { kind: "raw" }>) => boolean,
    ) =>
      grants.findLast(
        ({ scope }) =>
          scope.kind === "raw" && scope.target.targetId === target.targetId && covers(scope),
      );
    // The last one given: a person can approve another command for the same folder.
    const approved = covering(
      ({ deploy, roots }) => deploy !== undefined && (inHome(folder) || roots[0] === folder),
    );
    const given = covering(
      (scope) =>
        computeRawPermissions(scope).includes("exec") &&
        (inHome(folder) || scope.roots.some((root) => inside(root, folder))),
    );
    // The user's limit for agents' tasks on a machine holds for files put there, too.
    const full = runtimeMode === "full-access";
    if (!approved && !(full && (given || maySwitch)))
      return yield* mayAskToDeploy
        ? failure("approval_required", full ? "task_limit" : "grant")
        : failure("denied", "policy");
    const atMs = yield* Clock.currentTimeMillis;
    const tell = yield* machineFolder(ports, authority, {
      target,
      folder,
      byCard: approved !== undefined,
      expiresAtMs: (approved ?? given)?.expiresAtMs ?? atMs + HOUR,
      workspaceId,
      bindingRevision,
    });
    return { tell, target, projectId, atMs, approved };
  });

  const deploy = Effect.fn("ComputeService.deploy")(function* (
    actor: ComputeActor,
    input: ComputeDeployInput,
  ) {
    const { threadId, bindingRevision, path } = input;
    if (!mayNameFolder(input.folder)) return yield* failure("invalid_request", "roots");
    const authority = yield* policy.resolve(actor, threadId);
    const { workspaceId } = yield* checkBound(ports, authority, bindingRevision);
    // Before the sandbox packs anything: most refusals come from here.
    const asked = yield* rightTo(actor, input, workspaceId);
    const { path: folder, running } = yield* fillable(asked.tell, input.folder);
    const machine = asked.target.name;
    const there = { ...input, folder };
    const { target, approved } = yield* rightTo(actor, there, workspaceId);
    const start = startOf(there, target, approved);

    const copy = Effect.fn("ComputeController.deliver")(function* () {
      const binding = yield* checkBound(ports, authority, bindingRevision);
      let right = yield* rightTo(actor, there, workspaceId);
      // Below full access a thread runs nothing in its sandbox, but its files can be saved from it.
      const permission = authority.runtimeMode === "full-access" ? "exec" : "capture";
      const sandbox = workspaceAccess(ports, actor, authority, binding, permission);
      // A capture clears the worker's store, so none may begin before the archive is here.
      const packed = yield* lockOf(workspaceId)
        .withPermit(workspaces.pack(sandbox, path))
        .pipe(Effect.mapError(inSandbox));

      const request = Effect.fn("ComputeController.toMachine")(function* (
        command: ComputeWorkerCommand,
      ) {
        // A copy can be thousands of requests. Each step of the delivery always checks again.
        if (command.kind === "deliver" || (yield* Clock.currentTimeMillis) - right.atMs >= 1000)
          right = yield* rightTo(actor, there, workspaceId);
        return yield* right.tell(command);
      }, publicResult);
      // It only takes away, so it goes out by the last right even if that has ended since.
      const discard = (named: readonly string[]) =>
        right
          .tell({ kind: "deliver", step: "discard", folder, named })
          .pipe(Effect.timeout("10 seconds"), Effect.ignore);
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
          machine,
          folder,
          files,
          sizeBytes: packed.sizeBytes,
          ...(kept && { kept }),
        } satisfies ComputeDeployment;
      }).pipe(Effect.onError(() => discard([])));
    });

    /** What this call already did. Newer files without another run would leave the two apart. */
    const repeated = Effect.gen(function* () {
      if (!start) return null;
      const earlier = yield* orNotStarted(
        Effect.map(started(actor, start), (job) => job && { job }),
      );
      return earlier && ({ machine, folder, ...earlier } satisfies ComputeDeployment);
    });
    const before = yield* repeated;
    if (before) return before;
    if (running !== undefined)
      return yield* new ComputeFailure({
        code: "busy",
        reason: "job",
        operationId: ComputeOperationId.make(running),
      });
    const turn = turnOf(fingerprint([threadId, target.targetId, folder]));
    return yield* turn.withPermit(
      Effect.gen(function* () {
        if (!start) return yield* copy();
        const meanwhile = yield* repeated;
        if (meanwhile) return meanwhile;
        const copied = yield* copy();
        const ran = yield* orNotStarted(
          Effect.flatMap(dispatch(actor, start), (result) =>
            result.kind === "job"
              ? Effect.succeed({ job: result.job, ...(result.output && { output: result.output }) })
              : Effect.fail(failure("unavailable", "protocol")),
          ),
        );
        return { ...copied, ...ran } satisfies ComputeDeployment;
      }),
    );
  }, publicResult);
  return { deploy };
}
