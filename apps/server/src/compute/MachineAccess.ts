import {
  COMPUTE_LEVEL_OPERATIONS,
  CommandId,
  ComputeClientRequestId,
  MessageId,
  TurnItemId,
  type ComputeAnswerMachineInput,
  type ComputeAskMachineInput,
  type ComputeFailure,
  type ComputeGrant,
  type ComputeMachine,
  type ComputeMachineRequest,
  type ComputeStartAccess,
  type ComputeStartMachines,
  type ComputeThreadInput,
  type EnvironmentId,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
  computeMachineLevel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  latestActiveRun,
  type ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService, StartMachinesInput } from "./ComputeService.ts";
import { failure, publicResult } from "./Core.ts";
import { validGrantRoot } from "./Policy.ts";
import type { ControllerPorts } from "./Routing.ts";

type Threads = Pick<ThreadManagementService["Service"], "dispatch" | "getThreadRecords">;
type Service = ComputeService["Service"];
type Card = Extract<OrchestrationV2TurnItem, { readonly type: "machine_request" }>;

const MINUTE = 60_000;

/** The one machine of that name or id. */
export function machineNamed(machines: readonly ComputeMachine[], name: string) {
  const wanted = name.toLowerCase();
  const named = machines.filter(
    (machine) =>
      machine.environmentId.toLowerCase() === wanted || machine.name.toLowerCase() === wanted,
  );
  return named.length === 1 ? named[0] : undefined;
}

export function machineAccess({ environmentId, policy, store, workspaces }: ControllerPorts) {
  const machines = Effect.fn("ComputeService.machines")(function* (
    actor: ComputeActor,
    { threadId }: ComputeThreadInput,
  ) {
    const found = yield* policy.machines(yield* policy.resolve(actor, threadId));
    return found.mayAsk ? found.machines : found.machines.filter(({ access }) => access);
  }, publicResult);

  /** The project's folder, or the user's home where access can't be given to that one. */
  const folderFor = (project: string | undefined) =>
    project && validGrantRoot(project) ? Effect.succeed(project) : HostProcess.HomeDirectory;
  const startFolder = (threadId: ThreadId) =>
    workspaces.projectFolder(threadId).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap(folderFor),
    );

  const longestMs = store.budget
    .get(1)
    .pipe(Effect.map((row) => (row ? row.value.policy.maxTtlSeconds * 1000 : 24 * 60 * MINUTE)));

  const startMachines = Effect.fn("ComputeService.startMachines")(function* ({
    projectFolder,
    ...modes
  }: StartMachinesInput) {
    const problem = policy.rawProblem(modes);
    const folder = yield* folderFor(projectFolder);
    return {
      machines: (yield* policy.rawTargets).map((target) => ({
        environmentId: target.environmentId,
        name: target.name,
        ...(target.environmentId === environmentId && { folder }),
      })),
      longestMs: yield* longestMs,
      ...(problem && { problem }),
    } satisfies ComputeStartMachines;
  }, publicResult);

  const startAccessProblem: Service["startAccessProblem"] = ({ chosen, ...modes }) =>
    policy.rawProblem(modes) ? "mode" : chosen.folders.every(validGrantRoot) ? null : "folders";

  const startRequest = Effect.fn("ComputeService.startRequest")(function* (
    chosen: ComputeStartAccess,
  ) {
    return {
      environmentId: chosen.environmentId,
      machineName: yield* policy.machineName(chosen.environmentId),
      reason: "Chosen when this thread was started.",
      access: chosen.level === "read" ? "read" : "run",
      folders: [...new Set(chosen.folders)],
      durationMs: Math.min(chosen.durationMs, yield* longestMs),
      ...(chosen.level === "write" && { filesOnly: true }),
      atStart: true,
    } satisfies ComputeMachineRequest;
  }, publicResult);

  const machineRequest = Effect.fn("ComputeService.machineRequest")(function* (
    actor: ComputeActor,
    input: ComputeAskMachineInput,
  ) {
    const found = yield* policy.machines(yield* policy.resolve(actor, input.threadId));
    if (!found.mayAsk) return yield* failure("denied", "policy");
    const machine = machineNamed(found.machines, input.machine ?? environmentId);
    if (!machine) return yield* failure("not_found", "link");
    const folders =
      input.folders ??
      (input.access === "run" && machine.environmentId === environmentId
        ? [yield* startFolder(input.threadId)]
        : []);
    if (!folders.length || !folders.every(validGrantRoot))
      return yield* failure("invalid_request", "roots");
    return {
      environmentId: machine.environmentId,
      machineName: machine.name,
      reason: input.reason,
      access: input.access,
      folders: [...new Set(folders)],
      durationMs: Math.min((input.minutes ?? 60) * MINUTE, yield* longestMs),
    } satisfies ComputeMachineRequest;
  }, publicResult);
  return {
    machines,
    machineRequest,
    startMachines,
    startAccessProblem,
    startRequest,
    isThisMachine: (id: EnvironmentId) => id === environmentId,
  };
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

/** Said when a machine is allowed, and on the first turn of a thread that starts with one. */
export function allowedText(
  request: ComputeMachineRequest,
  { target, expiresAtMs }: Pick<NonNullable<ComputeMachine["access"]>, "target" | "expiresAtMs">,
  inSandbox: boolean,
) {
  const { targetId, generation } = target;
  const until = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
  const { machineName } = request;
  const folders = request.folders.join(", ");
  const what = {
    read: `read ${folders} on ${machineName} until ${until}`,
    write: `read and change files in ${folders} on ${machineName} until ${until}, but not run commands there`,
    run: `run commands on ${machineName} until ${until}. They run as the user, with the user's own tools and logins, and start in ${request.folders[0]} unless you give another cwd`,
  }[computeMachineLevel(request)];
  const without = inSandbox
    ? "Without it, a call goes to the sandbox as before. The sandbox's files are not on that machine."
    : "Your own shell and file tools stay on the machine you work on, whose files are not on that one.";
  return `The user lets you ${what}. Pass target ${JSON.stringify({ targetId, generation })} with each compute tool call meant for that machine. ${without}`;
}

type AnswerInput = Pick<ComputeAnswerMachineInput, "threadId" | "clientRequestId" | "turnItemId">;

const undo = (
  service: Service,
  actor: ComputeActor,
  { threadId, grantId, revision }: ComputeGrant,
) =>
  service.revoke(actor, {
    threadId,
    clientRequestId: ComputeClientRequestId.make(`undo:${grantId}`),
    grantId,
    expectedRevision: revision,
  });

const pendingCard = Effect.fn("MachineAccess.pendingCard")(function* (
  threads: Threads,
  { threadId, turnItemId }: Pick<AnswerInput, "threadId" | "turnItemId">,
) {
  const card = (yield* readCards(threads, threadId)).card(turnItemId);
  if (!card || card.runId === null || card.nodeId === null) return yield* failure("not_found");
  if (card.machineStatus !== "pending") return yield* failure("request_conflict");
  return { ...card, runId: card.runId, nodeId: card.nodeId };
});
type PendingCard = Effect.Success<ReturnType<typeof pendingCard>>;

const recordAnswer = (
  threads: Threads,
  { threadId, runId, nodeId, id: turnItemId, request }: PendingCard,
  grant: ComputeGrant | null,
  told: string | null,
) =>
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
      ...(told !== null && {
        wake: {
          messageId: MessageId.make(`message:${turnItemId}`),
          text: told,
          notification: {
            source: { kind: "background_task" },
            outcome: grant ? "completed" : "cancelled",
            summary: grant
              ? `Allowed ${request.machineName}`
              : `Did not allow ${request.machineName}`,
          },
        },
      }),
    })
    .pipe(Effect.mapError(() => failure("request_conflict")));

/** The one way a card's request becomes a grant. A card that closed meanwhile takes it back. */
const allow = Effect.fn("MachineAccess.allow")(function* (
  threads: Threads,
  service: Service,
  actor: ComputeActor,
  card: PendingCard,
  clientRequestId: AnswerInput["clientRequestId"],
  tell: (grant: ComputeGrant) => string | null,
) {
  const { threadId, request } = card;
  const grant = yield* service.grant(actor, {
    threadId,
    clientRequestId,
    expiresAtMs: (yield* Clock.currentTimeMillis) + request.durationMs,
    scope: {
      kind: "raw",
      environmentId: request.environmentId,
      roots: request.folders,
      operations: COMPUTE_LEVEL_OPERATIONS[computeMachineLevel(request)],
    },
  });
  yield* recordAnswer(threads, card, grant, tell(grant)).pipe(
    Effect.tapError(() => undo(service, actor, grant)),
  );
  return grant;
}, Effect.uninterruptible);

/** Answers a card and tells the agent. Yes makes the ordinary grant, which needs an administrator. */
export const answerMachine = Effect.fn("MachineAccess.answer")(function* (
  threads: Threads,
  service: Service,
  actor: ComputeActor,
  { answer, clientRequestId, ...input }: ComputeAnswerMachineInput,
): Effect.fn.Return<void, ComputeFailure> {
  const { threadId } = input;
  yield* service.authority(actor, { threadId });
  const card = yield* pendingCard(threads, input);
  const { machineName } = card.request;
  if (answer === "decline") {
    yield* recordAnswer(
      threads,
      card,
      null,
      `The user did not give you ${machineName}. Do not ask again for the same thing. Go on without it, or say what is left undone.`,
    );
    return;
  }
  const inSandbox = yield* service.bound(threadId);
  yield* allow(threads, service, actor, card, clientRequestId, ({ scope, expiresAtMs }) =>
    scope.kind === "raw"
      ? allowedText(card.request, { target: scope.target, expiresAtMs }, inSandbox)
      : null,
  );
}, Effect.uninterruptible);

/**
 * Starts a prepared run with the machine a person chose for it. The choice becomes a card that
 * they already allowed, right before `release`, so its time counts from the start and a start
 * that never comes this far leaves nothing. Started by anyone else (another person's retry, the
 * server), or when it can't be given now, the card waits for an answer and the run starts without it.
 */
export const startWithMachine = Effect.fn("MachineAccess.start")(function* <E, R>(
  threads: Threads,
  service: Service,
  {
    threadId,
    runId,
    attempt,
    startedBy,
  }: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attempt: CommandId;
    readonly startedBy: Extract<ComputeActor, { readonly kind: "client" }> | undefined;
  },
  release: Effect.Effect<void, E, R>,
) {
  const given = yield* Effect.gen(function* () {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs.find((candidate) => candidate.id === runId);
    const chosen = run?.machineAccess;
    if (!chosen || !run.rootNodeId) return null;
    // Started on this machine after all, it has more than the choice gives.
    if (run.place !== "sandbox" && service.isThisMachine(chosen.environmentId)) return null;
    const turnItemId = TurnItemId.make(`turn-item:machine-request:start:${attempt}`);
    yield* threads.dispatch({
      type: "machine_request.record",
      commandId: CommandId.make(`command:machine-request:start:${attempt}`),
      threadId,
      runId,
      nodeId: run.rootNodeId,
      turnItemId,
      request: yield* service.startRequest(chosen),
      machineStatus: "pending",
    });
    if (startedBy?.sessionId !== chosen.chosenBy) return null;
    const card = yield* pendingCard(threads, { threadId, turnItemId });
    const clientRequestId = ComputeClientRequestId.make(`start:${attempt}`);
    const grant = yield* allow(threads, service, startedBy, card, clientRequestId, () => null);
    return { actor: startedBy, grant };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logWarning("A thread starts without the machine chosen for it", { threadId, cause }),
        null,
      ),
    ),
  );
  yield* release.pipe(
    Effect.onError(() =>
      given ? undo(service, given.actor, given.grant).pipe(Effect.ignoreCause) : Effect.void,
    ),
  );
}, Effect.uninterruptible);

/** What the first turn of a thread is told of the machine it was started with. */
export const startMachineText = Effect.fn("MachineAccess.startText")(
  function* (
    threads: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
    service: Service,
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["machine_request"],
      messageRoles: [],
    });
    const card = turnItems.find(
      (item): item is Card =>
        item.type === "machine_request" &&
        item.runId === runId &&
        item.request.atStart === true &&
        item.machineStatus === "allowed",
    );
    if (!card) return "";
    const machines = yield* service.machines({ kind: "thread", threadId }, { threadId });
    const access = machines.find(
      (machine) => machine.environmentId === card.request.environmentId,
    )?.access;
    return access ? allowedText(card.request, access, yield* service.bound(threadId)) : "";
  },
  Effect.catchCause((cause) =>
    Effect.as(Effect.logWarning("Could not read the machine a thread started with", cause), ""),
  ),
);
