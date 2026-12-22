import type {
  ComputeDeployInput,
  ComputeDeployment,
  ComputeFailure,
  ComputeGrant,
  ComputeWorkerRequest,
  ComputeRawTarget,
  ComputeWorkspaceId,
} from "@t3tools/contracts";
import { ComputeGrantId, computeRawPermissions } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { mayEdit } from "./Authority.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import {
  failure,
  fingerprint,
  openThread,
  operationId,
  publicResult,
  ref,
  refused,
} from "./Core.ts";
import type { ApprovedStart, dispatches } from "./Dispatch.ts";
import { machineNamed } from "./MachineAccess.ts";
import { validGrantRoot } from "./Policy.ts";
import { rawChannel, type ControllerPorts } from "./Routing.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";
import { inside } from "./worker/Files.ts";

const HOUR = 60 * 60_000;
export type Starts = Pick<ReturnType<typeof dispatches>, "dispatch" | "started">;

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
   * or it comes from the right to run commands there, or for the user's own thread with full access
   * from its mode. Only the first starts something, and only that is stored.
   */
  const rightTo = Effect.fn("ComputeController.rightToDeploy")(function* (
    actor: ComputeActor,
    { threadId, machine, folder }: ComputeDeployInput,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const { runtimeMode, interactionMode, grants } = authority;
    if (!mayEdit(runtimeMode, interactionMode)) return yield* failure("denied", "grant");
    const full = runtimeMode === "full-access";
    yield* openThread(store, threadId);
    const { mayAsk, mayAskToDeploy, machines } = yield* policy.machines(authority);
    const named = machineNamed(machines, machine);
    if (!named) return yield* failure("not_found", "link");
    const target = yield* policy.machineTarget(named.environmentId);
    if (!target) return yield* failure("not_found", "link");
    const now = yield* Clock.currentTimeMillis;
    const there = grants.filter(
      ({ scope }) => scope.kind === "raw" && scope.target.targetId === target.targetId,
    );
    const approved = there.find(
      ({ scope }) => scope.kind === "raw" && scope.deploy && scope.roots[0] === folder,
    );
    if (approved) {
      const only = { ...authority, grants: [approved] };
      const channel = yield* rawChannel(ports, only, target);
      return { channel, authority, target, atMs: now, approved };
    }
    if (!full)
      return yield* mayAskToDeploy
        ? failure("approval_required", "grant")
        : failure("denied", "grant");
    const given = there.find(
      ({ scope }) =>
        scope.kind === "raw" &&
        computeRawPermissions(scope).includes("exec") &&
        scope.roots.some((root) => inside(root, folder)),
    );
    if (!given && !mayAsk) return yield* failure("denied", "policy");
    const grant: ComputeGrant = {
      threadId,
      issuer: "mode",
      revision: 1,
      grantId: ComputeGrantId.make(`deploy:${target.targetId}`),
      expiresAtMs: now + HOUR,
      revokedAtMs: null,
      ...given,
      scope: { kind: "raw", target, roots: [folder], operations: ["exec"] },
    };
    const only = { ...authority, grants: [grant] };
    const channel = yield* rawChannel(ports, only, target);
    return { channel, authority, target, atMs: now, approved: null };
  });

  const copy = Effect.fn("ComputeController.deliver")(function* (
    actor: ComputeActor,
    input: ComputeDeployInput,
  ) {
    const { threadId, bindingRevision, path, folder } = input;
    const authority = yield* policy.resolve(actor, threadId);
    const binding = yield* checkBound(ports, authority, bindingRevision);
    let right = yield* rightTo(actor, input);
    const { workspaceId } = binding;
    // Below full access a thread runs nothing in its sandbox, but its files can be saved from there.
    const permission = authority.runtimeMode === "full-access" ? "exec" : "capture";
    const sandbox = workspaceAccess(ports, actor, authority, binding, permission);
    // A capture clears the worker's store, so none may begin before the archive is here.
    const packed = yield* lockOf(workspaceId)
      .withPermit(workspaces.pack(sandbox, path))
      .pipe(Effect.mapError(inSandbox));

    const request = Effect.fn("ComputeController.toMachine")(function* (
      command: ComputeWorkerRequest["command"],
    ) {
      // A copy can be thousands of requests. Putting the files in place always checks again.
      if (command.kind === "deliver" || (yield* Clock.currentTimeMillis) - right.atMs >= 1000)
        right = yield* rightTo(actor, input);
      const { channel, target } = right;
      return yield* channel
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
        .pipe(Effect.mapError((error) => onMachine(error, command.kind === "deliver")));
    }, publicResult);
    yield* workspaces.send({ request }, packed);
    const result = yield* request({ kind: "deliver", digest: packed.digest, folder });
    if (result.kind !== "delivered") return yield* failure("unavailable", "protocol");
    const { files, kept } = result;
    return {
      machine: right.target.name,
      folder,
      files,
      sizeBytes: packed.sizeBytes,
      ...(kept && { kept }),
    } satisfies ComputeDeployment;
  });

  const startOf = (
    { threadId, bindingRevision, clientRequestId, path, folder }: ComputeDeployInput,
    target: ComputeRawTarget,
    approved: ComputeGrant | null,
  ): ApprovedStart | null => {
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
  };
  const run = (actor: ComputeActor, start: ApprovedStart) =>
    dispatch(actor, start).pipe(
      Effect.flatMap((result) =>
        result.kind === "job"
          ? Effect.succeed({ job: result.job, ...(result.output && { output: result.output }) })
          : Effect.fail(failure("unavailable", "protocol")),
      ),
      publicResult,
      // The files are in place by now, which an error would not say.
      Effect.catchIf(refused, ({ code, reason }) =>
        Effect.succeed({ notStarted: { code, ...(reason && { reason }) } }),
      ),
    );

  const deploy = Effect.fn("ComputeService.deploy")(function* (
    actor: ComputeActor,
    input: ComputeDeployInput,
  ) {
    const { threadId, folder } = input;
    if (!validGrantRoot(folder)) return yield* failure("invalid_request", "roots");
    const { target, approved } = yield* rightTo(actor, input);
    const start = startOf(input, target, approved);
    return yield* turnOf(fingerprint([threadId, target.targetId, folder])).withPermit(
      Effect.gen(function* () {
        // Its files are there. To copy newer ones without running the command again would mix two.
        const earlier = start && (yield* started(actor, start));
        if (earlier) return { machine: target.name, folder, job: earlier };
        const copied = yield* copy(actor, input);
        return start ? { ...copied, ...(yield* run(actor, start)) } : copied;
      }),
    );
  }, publicResult);
  return { deploy };
}
