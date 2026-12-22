import {
  CommandId,
  ComputeClientRequestId,
  ComputeGrantId,
  MessageId,
  TurnItemId,
  type ComputeAnswerMachineInput,
  type ComputeAskMachineInput,
  type ComputeFailure,
  type ComputeGrant,
  type ComputeMachine,
  type ComputeMachineRequest,
  type ComputeRawPermission,
  type ComputeRawTarget,
  type ComputeThreadInput,
  type ComputeWorkerCommand,
  type ComputeWorkspaceId,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  latestActiveRun,
  type ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure, operationId, publicResult, readBinding, ref } from "./Core.ts";
import { mayNameFolder, validGrantRoot } from "./Policy.ts";
import { rawChannel, type ControllerPorts } from "./Routing.ts";
import { workspaceId } from "./WorkspaceAccess.ts";

type Threads = Pick<ThreadManagementService["Service"], "dispatch" | "getThreadRecords">;
type Service = ComputeService["Service"];
type Card = Extract<OrchestrationV2TurnItem, { readonly type: "machine_request" }>;

const MINUTE = 60_000;
const OPERATIONS: Record<ComputeMachineRequest["access"], readonly ComputeRawPermission[]> = {
  read: ["read"],
  run: ["read", "write", "exec"],
};

/** The one machine of that name or id. */
export function machineNamed(machines: readonly ComputeMachine[], name: string) {
  const wanted = name.toLowerCase();
  const named = machines.filter(
    (machine) =>
      machine.environmentId.toLowerCase() === wanted || machine.name.toLowerCase() === wanted,
  );
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Asks a machine about one folder, with the right to fill only that one. The right is never stored:
 * whoever calls this has checked where it comes from. A folder that starts with `~/` can only be
 * looked up with it.
 */
export const machineFolder = Effect.fn("MachineAccess.machineFolder")(function* (
  ports: ControllerPorts,
  authority: ComputeAuthority,
  {
    target,
    folder,
    byCard,
    expiresAtMs,
    ...binding
  }: {
    readonly target: ComputeRawTarget;
    readonly folder: string;
    /** A machine from before a person could allow just this refuses it then. */
    readonly byCard: boolean;
    readonly expiresAtMs: number;
    readonly workspaceId: ComputeWorkspaceId;
    readonly bindingRevision: number;
  },
) {
  const { threadId, policyRevision } = authority;
  const roots = [folder];
  const grant: ComputeGrant = {
    threadId,
    issuer: "mode",
    revision: 1,
    // Not the name of the grant it comes from: that one can end during a copy that goes on.
    grantId: ComputeGrantId.make(`deploy:${target.targetId}`),
    expiresAtMs,
    revokedAtMs: null,
    scope: byCard
      ? { kind: "raw", target, roots, operations: ["read"], deploy: {} }
      : { kind: "raw", target, roots, operations: ["exec"] },
  };
  const channel = yield* rawChannel(ports, { ...authority, grants: [grant] }, target);
  return (command: ComputeWorkerCommand) =>
    channel
      .request({
        version: 1,
        operationId: operationId(),
        target: ref(target),
        command,
        context: { ...binding, threadId, policyRevision, roots },
      })
      .pipe(
        Effect.mapError((error) => {
          if (error.code !== "unavailable" || error.reason === "storage") return error;
          // Its answer can be lost after the files are in place.
          return command.kind === "deliver" && command.step === "swap"
            ? failure("outcome_unknown", "link")
            : failure("unavailable", "link");
        }),
        publicResult,
      );
});

/** Where a folder is that a delivery can fill, and what still runs there, or why it can't. */
export const fillable = Effect.fn("MachineAccess.fillable")(function* (
  tell: Effect.Success<ReturnType<typeof machineFolder>>,
  folder: string,
) {
  const found = yield* tell({ kind: "deliver", step: "check", folder });
  return found.kind === "folder" ? found : yield* failure("unavailable", "protocol");
});

export function machineAccess(ports: ControllerPorts) {
  const { environmentId, policy, store, workspaces } = ports;

  const machines = Effect.fn("ComputeService.machines")(function* (
    actor: ComputeActor,
    { threadId }: ComputeThreadInput,
  ) {
    const found = yield* policy.machines(yield* policy.resolve(actor, threadId));
    return found.mayAskToDeploy ? found.machines : found.machines.filter(({ access }) => access);
  }, publicResult);

  /** The project's folder, or the user's home where access can't be given to that one. */
  const startFolder = Effect.fn("ComputeService.startFolder")(function* (threadId: ThreadId) {
    const project = yield* workspaces.projectFolder(threadId).pipe(Effect.orElseSucceed(() => ""));
    return validGrantRoot(project) ? project : yield* HostProcess.HomeDirectory;
  });

  const machineRequest = Effect.fn("ComputeService.machineRequest")(function* (
    actor: ComputeActor,
    input: ComputeAskMachineInput,
  ) {
    const { deploy } = input;
    const authority = yield* policy.resolve(actor, input.threadId);
    const found = yield* policy.machines(authority);
    if (!(deploy ? found.mayAskToDeploy : found.mayAsk)) return yield* failure("denied", "policy");
    // It may put files there without asking, so a card would only cost the user a click.
    if (deploy && deploy.command === undefined && found.maySwitch)
      return yield* failure("invalid_request", "grant");
    const machine = machineNamed(found.machines, input.machine ?? environmentId);
    if (!machine) return yield* failure("not_found", "link");
    let folders =
      input.folders ??
      (input.access === "run" && !deploy && machine.environmentId === environmentId
        ? [yield* startFolder(input.threadId)]
        : []);
    if (deploy) {
      const [folder, ...others] = folders;
      if (!folder || others.length || input.access !== "run" || !mayNameFolder(folder))
        return yield* failure("invalid_request", "roots");
      const target = yield* policy.machineTarget(machine.environmentId);
      if (!target) return yield* failure("not_found", "link");
      const { binding } = (yield* readBinding(store, input.threadId)).status;
      if (binding && binding.environmentId !== environmentId)
        yield* ports.peers.packs(binding.environmentId, authority.runtimeMode);
      const tell = yield* machineFolder(ports, authority, {
        target,
        folder,
        byCard: true,
        expiresAtMs: (yield* Clock.currentTimeMillis) + MINUTE,
        workspaceId: workspaceId(),
        bindingRevision: 0,
      });
      // The user reads the full path, and is not asked for a folder that would then be refused.
      folders = [(yield* fillable(tell, folder)).path];
    } else if (!folders.length || !folders.every(validGrantRoot))
      return yield* failure("invalid_request", "roots");
    const budget = (yield* store.budget.get(1))?.value.policy;
    const longest = budget ? budget.maxTtlSeconds * 1000 : 24 * 60 * MINUTE;
    return {
      environmentId: machine.environmentId,
      machineName: machine.name,
      reason: input.reason,
      access: input.access,
      folders: [...new Set(folders)],
      durationMs: Math.min((input.minutes ?? 60) * MINUTE, longest),
      ...(deploy && { deploy }),
    } satisfies ComputeMachineRequest;
  }, publicResult);
  return { machines, machineRequest };
}

const readCards = Effect.fn("MachineAccess.readCards")(function* (
  threads: Threads,
  threadId: ThreadId,
) {
  const records = yield* threads
    .getThreadRecords(threadId, ["runs", "turnItems"], {
      turnItemTypes: ["machine_request"],
      messageRoles: [],
    })
    .pipe(Effect.mapError(() => failure("unavailable", "storage")));
  const card = (id: TurnItemId): Card | undefined => {
    const item = records.turnItems.find((candidate) => candidate.id === id);
    return item?.type === "machine_request" && !records.thread.deletedAt ? item : undefined;
  };
  return { card, run: latestActiveRun(records) };
});

/** Shows the card and returns at once. The answer reaches the agent as a message. */
export const askForMachine = Effect.fn("MachineAccess.ask")(function* (
  threads: Threads,
  service: Service,
  actor: Extract<ComputeActor, { kind: "thread" }>,
  input: ComputeAskMachineInput,
) {
  const { threadId } = input;
  const id = `${encodeURIComponent(threadId)}:${encodeURIComponent(input.clientRequestId)}`;
  const turnItemId = TurnItemId.make(`turn-item:machine-request:${id}`);
  const { card, run } = yield* readCards(threads, threadId);
  const asked = card(turnItemId);
  if (asked) return { status: asked.machineStatus, machine: asked.request.machineName };
  const request = yield* service.machineRequest(actor, input);
  if (!run?.rootNodeId) return yield* failure("denied", "permission");
  yield* threads
    .dispatch({
      type: "machine_request.record",
      commandId: CommandId.make(`command:machine-request:${id}`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      turnItemId,
      request,
      machineStatus: "pending",
    })
    .pipe(Effect.mapError(() => failure("unavailable", "storage")));
  return {
    status: "pending" as const,
    machine: request.machineName,
    minutes: Math.floor(request.durationMs / MINUTE),
    next: "The user sees the request now. Their answer comes as a message. Go on with what needs no machine, or end your turn.",
  };
});

function allowedText({ request }: Card, { scope, expiresAtMs }: ComputeGrant) {
  if (scope.kind !== "raw") return "";
  const { targetId, generation } = scope.target;
  const until = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
  const { deploy, folders, machineName } = request;
  if (deploy) {
    const { command } = deploy;
    const rest =
      "You can do nothing else on that machine. For another folder or command, ask again.";
    return [
      `The user lets you put files in ${folders[0]} on ${machineName} until ${until}, as often as you need. Call compute_deploy with that machine and folder.`,
      ...(command === undefined
        ? [`It starts nothing there. ${rest}`]
        : [
            `Each time, this command then runs in that folder, and you get its output:`,
            command,
            `A program it leaves running goes on when the command has ended, also after a new deploy or the end of this permission. ${rest}`,
          ]),
    ].join("\n\n");
  }
  const what =
    request.access === "run"
      ? `run commands on ${request.machineName} until ${until}. They run as the user, with the user's own tools and logins, and start in ${request.folders[0]} unless you give another cwd`
      : `read ${request.folders.join(", ")} on ${request.machineName} until ${until}`;
  return `The user lets you ${what}. Pass target ${JSON.stringify({ targetId, generation })} with each compute tool call meant for that machine. Without it, a call goes to the sandbox as before. The sandbox's files are not on that machine: compute_deploy puts them there.`;
}

/**
 * Answers a card and tells the agent. Yes makes the ordinary grant, which needs an administrator.
 * A card that closed in the meantime takes the grant back.
 */
export const answerMachine = Effect.fn("MachineAccess.answer")(function* (
  threads: Threads,
  service: Service,
  actor: ComputeActor,
  { threadId, clientRequestId, turnItemId, answer }: ComputeAnswerMachineInput,
): Effect.fn.Return<void, ComputeFailure> {
  yield* service.authority(actor, { threadId });
  const card = (yield* readCards(threads, threadId)).card(turnItemId);
  if (!card || card.runId === null || card.nodeId === null) return yield* failure("not_found");
  if (card.machineStatus !== "pending") return yield* failure("request_conflict");
  const { runId, nodeId, request } = card;
  const { machineName } = request;
  const record = (grant: ComputeGrant | null) =>
    threads
      .dispatch({
        type: "machine_request.record",
        commandId: CommandId.make(`command:${turnItemId}:${grant?.grantId ?? "declined"}`),
        threadId,
        runId,
        nodeId,
        turnItemId,
        request,
        machineStatus: grant ? "allowed" : "declined",
        ...(grant && { grantId: grant.grantId, expiresAtMs: grant.expiresAtMs }),
        wake: {
          messageId: MessageId.make(`message:${turnItemId}`),
          text: grant
            ? allowedText(card, grant)
            : `The user did not give you ${machineName}. Do not ask again for the same thing. Go on without it, or say what is left undone.`,
          notification: {
            source: { kind: "background_task" },
            outcome: grant ? "completed" : "cancelled",
            summary: grant ? `Allowed ${machineName}` : `Did not allow ${machineName}`,
          },
        },
      })
      .pipe(Effect.mapError(() => failure("request_conflict")));
  if (answer === "decline") return yield* Effect.asVoid(record(null));
  const grant = yield* service.grant(actor, {
    threadId,
    clientRequestId,
    expiresAtMs: (yield* Clock.currentTimeMillis) + request.durationMs,
    scope: {
      kind: "raw",
      environmentId: request.environmentId,
      roots: request.folders,
      // Beside `deploy`, this is only what a T3 from before it understands.
      operations: OPERATIONS[request.deploy ? "read" : request.access],
      ...(request.deploy && { deploy: request.deploy }),
    },
  });
  const take = (verb: "undo" | "replace", { grantId, revision }: ComputeGrant) =>
    service.revoke(actor, {
      threadId,
      clientRequestId: ComputeClientRequestId.make(`${verb}:${grantId}`),
      grantId,
      expectedRevision: revision,
    });
  yield* record(grant).pipe(Effect.tapError(() => take("undo", grant)));
  if (!request.deploy) return;
  // An earlier command for that folder must not come back when this right ends.
  for (const old of yield* service.grants(actor, { threadId }))
    if (
      old.grantId !== grant.grantId &&
      old.revokedAtMs === null &&
      old.scope.kind === "raw" &&
      old.scope.deploy &&
      old.scope.target.environmentId === request.environmentId &&
      old.scope.roots[0] === request.folders[0]
    )
      yield* take("replace", old);
}, Effect.uninterruptible);
