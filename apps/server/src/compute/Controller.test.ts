// oxlint-disable effecttsgo/node-builtin-import -- One test needs a real folder and real processes.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  COMPUTE_MACHINE,
  AuthStandardClientScopes,
  AuthSessionId,
  ComputeAdapterId,
  ComputeClientRequestId,
  ComputeGrantId,
  ComputeJobId,
  ComputeOperationId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ComputeAdapter,
  type ComputeBudget,
  type ComputeCaptureResult,
  type ComputeCommits,
  type ComputeDispatchResult,
  ComputeFailure,
  type ComputeGrant,
  type ComputeGrantScope,
  type ComputeHoldId,
  type ComputeKept,
  type ComputeLeftOut,
  type ComputeSnapshotSummary,
  type ComputeMachine,
  type ComputeOperation,
  type ComputeProcessOperation,
  type ComputeProvider,
  ComputeProviderInstanceId,
  type ComputeSandboxStart,
  type ComputeSandboxTarget,
  type ComputeSaveProviderInput,
  type ComputeStrategy,
  type ComputeSkillSource,
  type ComputeSnapshotEntry,
  type ComputeWorkerRequest,
  type ComputeWorkerResult,
  SANDBOX_SIZES,
  type SandboxSize,
  type OrchestrationV2AppThread,
  ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { follow } from "../orchestration-v2/SandboxTurnStop.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import { monthAt, quotaUse } from "./Accounting.ts";
import { effectiveAuthority } from "./Authority.ts";
import { switchRequestId } from "./SwitchMessage.ts";
import type {
  ComputeActor,
  ComputeArrival,
  ComputeReturnPlaces,
  ComputeTransport,
  ComputeWorkerChannel,
  ComputeWorkspaceAccess,
} from "./ComputePorts.ts";
import { ComputeService } from "./ComputeService.ts";
import * as ComputeStore from "./ComputeStore.ts";
import {
  layer as controllerLayer,
  makeController,
  reconcile,
  recoverCreates,
  recoverPreparations,
} from "./Controller.ts";
import {
  failure,
  fingerprint,
  lentAdapterId,
  newReceipt,
  operationId,
  publicResult,
  ref,
  threadRoot,
} from "./Core.ts";
import { extension, type Refusals } from "./Extension.ts";
import { emptying } from "./Emptying.ts";
import {
  computeInstructions,
  newsText,
  returnedText,
  returnProblemText,
  takenBackText,
} from "./Launch.ts";
import { closeEnded, recordStatus } from "./Jobs.ts";
import { OWN_SIZE, SHARED_SIZES, SHARING } from "./Limits.ts";
import { rawTarget } from "./Policy.ts";
import { mapResources } from "./Placement.ts";
import { ownMachine, rawHost } from "./RawHost.ts";
import { reclaim, sinceSave, type Previews } from "./Reclaim.ts";
import { refusal } from "./Refusals.ts";
import { admitRun, recordAttempt } from "./records/RunRecords.ts";
import { liveTarget, type ControllerPorts } from "./Routing.ts";
import type { ComputeSavedValue } from "./SavedValues.ts";
import { applySettlement } from "./Settlement.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";
import { captureUnattended, saveAll } from "./workspace/AutoCapture.ts";
import { KeptCut, KeptPatience } from "./workspace/Kept.ts";
import { captureExceptions, leftOutFields } from "./workspace/Manifest.ts";
import { runOf } from "./workspace/Workspaces.testkit.ts";
import { captureHere, makeWorkers, testProviders } from "./Workers.testkit.ts";
import { workspaceAccess } from "./WorkspaceAccess.ts";
import { sandboxAttachmentPath } from "./workspace/Attach.ts";

const layer = ComputeStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
type MachineCommits = Effect.Success<ReturnType<ControllerPorts["workspaces"]["machineCommits"]>>;
const now = 1_000_000;
const threadId = ThreadId.make("owner");
const otherId = ThreadId.make("other");
const thirdId = ThreadId.make("third");
const owner: ComputeActor = { kind: "thread", threadId };
const other: ComputeActor = { kind: "thread", threadId: otherId };
const admin: ComputeActor = {
  kind: "client",
  sessionId: AuthSessionId.make("admin"),
  scopes: AuthAdministrativeClientScopes,
};
const environmentId = EnvironmentId.make("controller");
const resources = { cpuMillicores: 500, memoryBytes: 1024, diskBytes: 4096 };
const total = { cpuMillicores: 2000, memoryBytes: 4096, diskBytes: 16384 };
const GIB = 1024 ** 3;
const roots = ["/src"];
const sample = { sampledAtMs: now, receivedAtMs: now, total, available: total };
const request = { threadId, clientRequestId: "place", ttlSeconds: 60, resources };

function adapter(provider: ComputeProvider): ComputeAdapter {
  return {
    adapterId: ComputeAdapterId.make(`${provider}:${environmentId}`),
    provider,
    instanceId: ComputeProviderInstanceId.make(provider),
    name: provider,
    revision: 1,
    enabled: true,
    environmentId,
    linkId: null,
    capabilities: ["inventory", "channel", "create", "stop"],
  };
}

function target(id: string, provider: ComputeProvider = "sbx"): ComputeSandboxTarget {
  return {
    kind: "sandbox",
    targetId: ComputeTargetId.make(id),
    generation: 1,
    adapterId: adapter(provider).adapterId,
    environmentId,
    provider,
    resourceId: id,
    name: id,
    product: "small",
    status: "running",
    channelReady: true,
    lastPingAtMs: now,
    expiresAtMs: null,
    sample,
    cost: {
      kind: "included",
      policyRevision: 1,
      quota: total,
      maxTtlSeconds: 600,
      validUntilMs: now + 600_000,
    },
  };
}

const docker = target("a");
const boat = target("b", "boat");
const bind = {
  threadId,
  expectedRevision: 0,
  clientRequestId: "bind",
  target: ref(docker),
  source: { kind: "worker" as const },
};

const terminated = {
  kind: "terminated" as const,
  confirmedAtMs: now + 61_000,
  exitCode: null,
  signal: "SIGTERM",
};

interface RealWorker {
  readonly root: string;
  readonly processes: (principal: string) => ComputeWorkerChannel;
}

/** The worker that runs in a sandbox, here on this machine and on the fixture's date. */
const realWorker = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "compute-revoke-"))),
    ),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const real = yield* TestClock.withLive(Clock.clockWith(Effect.succeed));
  const offset = real.currentTimeMillisUnsafe() - now;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() - offset,
    currentTimeMillis: real.currentTimeMillis.pipe(Effect.map((ms) => ms - offset)),
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
    currentTimeNanos: real.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  };
  const supervisor = yield* makeSupervisor({ target: null, environment: process.env }).pipe(
    Effect.provideService(Clock.Clock, clock),
  );
  return {
    root,
    processes: (principal) => {
      const channel = supervisor.channel(principal);
      return {
        ...channel,
        request: (message) =>
          channel.request(message).pipe(Effect.provideService(Clock.Clock, clock)),
      };
    },
  } satisfies RealWorker;
}).pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer))));

const admission = {
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  runtime: {
    adapterVersion: "1",
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    harnessVersion: "2",
  },
  startedAtMs: now,
};

const fixture = Effect.fn("compute.fixture")(function* (
  targets: ComputeSandboxTarget[],
  machine?: RealWorker,
) {
  const roots = [machine?.root ?? "/src"];
  yield* TestClock.setTime(now);
  const store = yield* ComputeStore.ComputeStore;
  for (const provider of ["sbx", "boat"] as const) yield* store.adapters.insert(adapter(provider));
  const added = testProviders(environmentId);
  const calls: string[] = [];
  const requests: ComputeWorkerRequest[] = [];
  const state = {
    unknown: false,
    silent: null as ComputeProvider | null,
    hanging: null as ComputeProvider | null,
    title: "thread",
    brought: [] as string[],
    onMachine: { head: null, uncommitted: 0, ahead: null, pack: null } as MachineCommits,
    pushed: [] as string[],
    savedValues: [] as ComputeSavedValue[],
    appVariables: {} as Record<string, string>,
    foreign: false,
    orphaned: false,
    pushFails: false,
    narrowed: false,
    refsLeft: 0,
    leftOut: [] as ComputeLeftOut["files"],
    kept: undefined as ComputeKept | undefined,
    agentFiles: [] as string[],
    file: null as string | null,
    arrival: { kind: "clash", files: [], diverged: true } as ComputeArrival,
    revision: 1,
    refsLost: 0,
    received: [] as string[],
    whileReceiving: Effect.void as Effect.Effect<void, ComputeFailure>,
    problems: [] as ComputeCommits["problems"],
    unlisted: false,
    recovers: null as ComputeFailure | null,
    revoked: false,
    changing: false,
    runtimeMode: "full-access" as RuntimeMode,
    fail: false,
    refuses: null as ComputeFailure | null,
    providerRefuses: null as ComputeFailure | null,
    persons: true as boolean | ThreadId,
    allowCreate: true,
    own: false,
    hourlyMicros: null as number | null,
    whileCreating: Effect.void,
    /** While a start that costs money waits for its turn. */
    whileWaiting: Effect.void,
    createdName: "created",
    ownDisk: false,
    createdSample: sample,
    sizedAsAsked: false,
    projects: new Map<ThreadId, ProjectId>(),
    /** The thread that gave each. */
    tasks: new Map([[otherId, threadId]]),
    sideChat: null as ThreadId | null,
    stops: false,
    skills: null as ComputeSkillSource | null,
    keptBytes: 1 as number | null,
    duringDispatch: null as Effect.Effect<ComputeGrant, ComputeFailure> | null,
    targets,
    inTurn: false as boolean | ReadonlySet<ThreadId>,
    project: { size: "standard" as SandboxSize },
    children: [] as string[],
    atWork: null as Effect.Success<ReturnType<ControllerPorts["policy"]["atWorkIn"]>>,
    committed: true,
    uncommitted: 0,
    changesFrom: null as "machine" | null,
    maySwitch: true,
    machines: [] as ComputeMachine[],
    whileSaving: Effect.void as Effect.Effect<void, ComputeFailure>,
    whileRestoring: Effect.void as Effect.Effect<void, ComputeFailure>,
    whileBringing: Effect.void as Effect.Effect<void, ComputeFailure>,
    merging: false,
    unchanged: false,
    whileComparing: Effect.void as Effect.Effect<void, ComputeFailure>,
    patch: "",
    whilePreparing: Effect.void as Effect.Effect<void>,
    copying: null as ((access: ComputeWorkspaceAccess) => Effect.Effect<void>) | null,
    /** What the worker says when a folder is to be deleted, or is only checked for that. */
    whenEmptying: (_check: boolean): Effect.Effect<void, ComputeFailure> => Effect.void,
  };
  let changes = 1;
  const readFile = { kind: "dispatch", operation: { kind: "read", path: "file" } } as const;
  const started = new Set<string>();
  const namespaces = new Set<string>();
  const worker: ComputeWorkerChannel = {
    request: (request) =>
      Effect.gen(function* (): Effect.fn.Return<ComputeWorkerResult, ReturnType<typeof failure>> {
        requests.push(request);
        if (state.unknown) return yield* failure("unavailable", "channel");
        if (state.refuses) return yield* state.refuses;
        const { command } = request;
        if (command.kind === "empty") yield* state.whenEmptying(command.check === true);
        if (command.kind === "terminal") return { kind: "ack" };
        if ("jobId" in command) {
          const { jobId } = command;
          if (command.kind === "dispatch") {
            if (state.duringDispatch) yield* state.duringDispatch.pipe(Effect.orDie);
            started.add(jobId);
          }
          if (!started.has(jobId)) return { kind: "job", jobId, status: { state: "unknown" } };
          return {
            kind: "job",
            jobId,
            status:
              command.kind === "cancel" && state.stops
                ? { state: "exited", exit: terminated }
                : { state: "running", handle: "process" },
          };
        }
        return {
          kind: "content",
          encoding: "utf8",
          content: request.target.targetId,
          digest: "a".repeat(64),
          truncated: false,
        };
      }),
    events: () => Stream.empty,
    tunnel: (_, outgoing) => outgoing,
  };
  const transport: ComputeTransport = {
    enrolled: (_, adapterId) =>
      Effect.sync(() => adapter(adapterId.startsWith("sbx:") ? "sbx" : "boat")),
    inventory: (route) =>
      Effect.gen(function* () {
        calls.push("inventory");
        if (state.hanging === route.adapter.provider) return yield* Effect.never;
        if (state.unlisted) return yield* failure("unavailable", "provider");
        return state.targets.filter((t) => t.adapterId === route.adapter.adapterId);
      }),
    create: ({ adapter: { provider, adapterId } }, input, pay) =>
      Effect.gen(function* (): Effect.fn.Return<ComputeSandboxTarget, ComputeFailure> {
        calls.push("create");
        yield* state.whileCreating;
        const micros = added.prices.get(added.accounts.get(adapterId) ?? "machine");
        if (micros !== undefined && pay) {
          yield* pay({ extraStart: { micros } }, false);
          yield* state.whileWaiting;
          yield* pay({ extraStart: { micros } }, true);
          calls.push(`paid for ${input.product}`);
        }
        if (state.unknown || state.silent === provider)
          return yield* failure("unavailable", "provider");
        if (state.providerRefuses) return yield* state.providerRefuses;
        const { validUntilMs, policyRevision, keepStarts, paidStartMicros } = input;
        if (keepStarts && !paidStartMicros && added.kept.has(adapter(provider).adapterId))
          return yield* new ComputeFailure({ code: "busy", reason: "rate", startsKept: true });
        const { hourlyMicros } = state;
        const made = target(state.createdName, provider);
        const created: ComputeSandboxTarget = {
          ...made,
          product: input.product,
          expiresAtMs: validUntilMs,
          ...(state.ownDisk && { ownDisk: true as const }),
          sample: state.sizedAsAsked
            ? { ...sample, total: input.resources, available: input.resources }
            : state.createdSample,
          ...(made.cost.kind === "included" && { cost: { ...made.cost, validUntilMs } }),
          ...(hourlyMicros !== null && {
            cost: { kind: "metered", rateRevision: policyRevision, hourlyMicros, validUntilMs },
          }),
        };
        state.targets = [...state.targets, created];
        return created;
      }),
    recover: ({ adapter: { provider } }) =>
      Effect.suspend(() => {
        const made = state.targets.find(
          (row) => row.targetId === state.createdName && row.provider === provider,
        );
        if (state.recovers) return Effect.fail(state.recovers);
        if (state.unknown || state.silent === provider)
          return Effect.fail(failure("unavailable", "provider"));
        return made ? Effect.succeed(made) : Effect.fail(failure("not_found", "provider"));
      }),
    stop: ({ runtimeMode, interactionMode }) =>
      Effect.gen(function* () {
        calls.push("stop");
        // A linked server refuses it in any other mode.
        if (runtimeMode !== "full-access" || interactionMode !== "default")
          return yield* failure("denied", "permission");
        if (state.providerRefuses) return yield* state.providerRefuses;
      }),
    extend: (_, { targetId }, validUntilMs) =>
      Effect.gen(function* () {
        calls.push(`extend ${(validUntilMs - now) / 3_600_000}`);
        if (state.providerRefuses) return yield* state.providerRefuses;
        state.targets = state.targets.map((row) =>
          row.targetId === targetId
            ? {
                ...row,
                expiresAtMs: validUntilMs,
                ...(row.cost && { cost: { ...row.cost, validUntilMs } }),
              }
            : row,
        );
        if (state.unknown) return yield* failure("unavailable", "link");
        return validUntilMs;
      }),
    channel: () =>
      Effect.gen(function* () {
        calls.push("channel");
        if (state.fail) return yield* failure("unavailable", "channel");
        return machine?.processes("sandbox") ?? worker;
      }),
  };
  const grant = (id: string, scope: ComputeGrantScope): ComputeGrant => ({
    threadId,
    issuer: fingerprint(["admin"]),
    revision: 1,
    expiresAtMs: now + 1_000_000,
    revokedAtMs: null,
    grantId: ComputeGrantId.make(id),
    scope,
  });
  for (const t of targets)
    yield* store.grants.insert(
      grant(t.targetId, {
        kind: "sandbox",
        target: ref(t),
        operations: [
          "bind",
          "read",
          "write",
          "exec",
          "terminal",
          "lease",
          "stop",
          "service",
          "preview",
          "capture",
          "replace",
          "offload",
        ],
        roots,
      }),
    );
  yield* store.grants.insert(
    grant("new", { kind: "create", adapterId: docker.adapterId, products: ["small"] }),
  );
  const ports: ControllerPorts = {
    environmentId,
    store,
    drivers: transport,
    providers: added.providers,
    isIdle: (id) => Effect.sync(() => added.idle.has(id)),
    lent: () => Effect.succeed(null),
    linkName: () => Effect.succeed(null),
    openLinks: Effect.succeed([]),
    peers: {
      ...transport,
      linkId: () => Effect.succeed("link"),
      renews: () => false,
      raw: () => Effect.die("no machine is linked"),
      lent: () => Effect.die("no machine is linked"),
      packs: () => Effect.void,
    },
    machine: (authority, target) => {
      namespaces.add(authority.namespace);
      return machine
        ? ownMachine(rawHost(true, machine.processes))(authority, target)
        : Effect.succeed(worker);
    },
    verifyClient: () => Effect.void,
    policy: {
      resolve: (actor, id) =>
        Effect.gen(function* () {
          if (actor.kind !== "client" && actor.threadId !== id)
            return yield* failure("denied", "permission");
          const bound = (yield* store.bindings.get(id).pipe(Effect.orDie))?.value.binding;
          const live = (yield* store.grants
            .forThread(threadId)
            .pipe(Effect.mapError(() => failure("unavailable", "storage"))))
            .map((row) => row.value)
            .filter((g) => g.revokedAtMs === null)
            .filter((g) => state.allowCreate || g.scope.kind !== "create")
            .map(({ scope, ...g }) => ({
              ...g,
              // The real worker keeps a second thread out of the first one's folder.
              scope:
                scope.kind === "sandbox"
                  ? {
                      ...scope,
                      roots:
                        bound?.roots ??
                        (id === threadId
                          ? scope.roots
                          : scope.roots.map((root) => `${root}-${id}`)),
                    }
                  : scope,
            }));
          return {
            threadId: id,
            namespace: fingerprint([actor, id]),
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            foreign: state.foreign,
            orphaned: state.orphaned,
            narrowed: state.narrowed,
            policyRevision: state.changing ? ++changes : 1,
            grants: state.revoked ? [] : live,
            own: state.own,
          };
        }),
      grantScope: () => Effect.fail(failure("denied", "permission")),
      inTurn: (id) =>
        Effect.sync(() =>
          typeof state.inTurn === "boolean" ? state.inTurn : state.inTurn.has(id),
        ),
      projectSandbox: () => Effect.sync(() => state.project),
      runRequest: () =>
        Effect.succeed({
          text: "Build it",
          attachments: 0,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        }),
      childrenAtWork: () => Effect.sync(() => state.children),
      atWorkIn: () => Effect.sync(() => state.atWork),
      projectOf: (id) => Effect.sync(() => state.projects.get(id) ?? ProjectId.make("project")),
      isSideChat: (id) => Effect.sync(() => state.sideChat === id),
      isPersons: (id) => Effect.sync(() => state.persons === true || state.persons === id),
      thisMachine: Effect.succeed("Workshop"),
      machines: ({ runtimeMode }) =>
        Effect.succeed({
          mayAsk: runtimeMode === "full-access",
          maySwitch: runtimeMode === "full-access" && state.maySwitch,
          mayAskToDeploy: runtimeMode === "full-access",
          machines: state.machines,
          projectId: ProjectId.make("project"),
        }),
      rawTargets: Effect.succeed([]),
      machineName: Effect.succeed,
      rawProblem: () => null,
      machineTarget: () => Effect.succeed(null),
    },
    workspaces: {
      ownWorktree: () => Effect.undefined,
      approvedSkills: () => Effect.sync(() => state.skills),
      keptBytes: () => Effect.sync(() => state.keptBytes),
      runFile: () => Effect.succeed({ path: "/run", sizeBytes: 1 }),
      readKept: () => Effect.succeed(new Uint8Array()),
      keptHere: (id) => Effect.succeed(`/kept/${id}`),
      skillDisabled: (id, name) => Effect.succeed(id === otherId && name === "off"),
      savedValues: () => Effect.sync(() => state.savedValues),
      appVariables: (_threadId, from) =>
        Effect.sync(() => (from === "a-sandbox" ? state.appVariables : {})),
      withoutValues: (_threadId, snapshot) => Effect.succeed(snapshot),
      prepare: (access, source) =>
        state.fail
          ? Effect.fail(failure("unavailable", "workspace"))
          : Effect.as(
              state.copying?.(access) ??
                (state.changing ? access.request(readFile) : state.whilePreparing),
              {
                ...(source.kind === "revision" && {
                  startCommit: source.commit.startsWith("refs/") ? "b".repeat(40) : source.commit,
                }),
                workspaceId: access.workspaceId,
                target: access.target,
                roots: access.roots,
                revision: 1,
                snapshotDigest: null,
              },
            ),
      attach: () => Effect.void,
      attachRunFile: () => Effect.succeed("/attached"),
      pack: () => Effect.fail(failure("denied", "workspace")),
      send: () => Effect.fail(failure("denied", "workspace")),
      context: () => Effect.succeed({ instructions: "", skillIndex: "", skillDigest: null }),
      capture: (access, { unmerged }) =>
        Effect.as(
          Effect.suspend(() =>
            state.merging && !unmerged
              ? Effect.fail(failure("unsupported_surface", "merge"))
              : state.whileSaving,
          ),
          {
            digest: fingerprint([
              access.workspaceId,
              state.leftOut,
              state.file,
              state.revision,
              ...(state.kept ? [state.kept] : []),
            ]),
            ...(state.kept && { kept: state.kept }),
            workspaceId: access.workspaceId,
            revision: ++state.revision,
            policyRevision: access.policyRevision,
            bases: [{ root: access.roots[0]!, commit: null, treeDigest: "e".repeat(64) }],
            entries: [
              {
                root: 0,
                path: "removed",
                layer: "worktree",
                value: { kind: "deleted" },
                approval: "policy",
              },
              ...(state.file && !state.leftOut.some(({ path }) => path === state.file)
                ? [
                    {
                      root: 0,
                      path: state.file,
                      layer: "worktree" as const,
                      value: {
                        kind: "file" as const,
                        digest: "f".repeat(64),
                        sizeBytes: 1,
                        executable: false,
                      },
                      approval: "policy" as const,
                    },
                  ]
                : []),
            ],
            ...(state.refsLeft && { refsLeft: state.refsLeft }),
            ...leftOutFields(state.leftOut),
            withheld: [
              ...state.agentFiles,
              ...Array.from({ length: 101 }, (_, i) => `.env.${i}`),
            ].map((path) => ({ root: 0, path })),
            withheldCount: 5000,
            verifiedAtMs: now,
          },
        ),
      files: () => Effect.succeed({ entries: [], truncated: false }),
      file: (from, path) =>
        Effect.as("request" in from ? from.request(readFile) : Effect.void, {
          content: path,
          digest: "a".repeat(64),
          truncated: false,
        }),
      searchFiles: () => Effect.succeed({ entries: [], truncated: false }),
      changes: () =>
        Effect.map(
          Effect.suspend(() => state.whileComparing),
          () => ({ files: [], patch: state.patch, truncated: false, withheld: 0 }),
        ),
      commitChanges: () => Effect.fail(failure("unsupported_surface", "workspace")),
      captureHere: captureHere(store, now),
      projectFolder: () => Effect.succeed("/src"),
      arrive: () => Effect.sync(() => state.arrival),
      isCheckedOut: () => Effect.succeed(false),
      machineCommits: () => Effect.succeed(state.onMachine),
      copyBytes: () => Effect.succeed(2 * GIB),
      branchName: (_threadId, name = state.title) => Effect.succeed(`t3/${name}`),
      branch: (_threadId, branch) =>
        Effect.succeed({
          branchState: state.pushed.includes(branch)
            ? "pushed"
            : state.brought.includes(branch)
              ? "here"
              : "none",
          remote: "forge.test/owner/project",
        }),
      push: (_threadId, { branch }) =>
        Effect.sync(() => {
          if (state.pushFails) {
            state.pushed = state.pushed.filter((name) => name !== branch);
            return { pushed: false };
          }
          state.pushed.push(branch);
          return { pushed: true };
        }),
      receive: (access, { branch }) =>
        Effect.map(
          Effect.suspend(() => state.whileReceiving),
          () => {
            state.received.push(`${access.threadId}: ${branch}`);
            return branch;
          },
        ),
      commits: (from, { apply, packed, own, branch = own }) =>
        Effect.gen(function* () {
          if ("request" in from)
            yield* from.request({ kind: "commits", start: "a".repeat(40), tip: null });
          if (apply) yield* state.whileBringing;
          const applied = apply && state.committed;
          if (applied) state.brought.push(branch);
          return {
            ...("request" in from ? {} : { savedAtMs: from.verifiedAtMs }),
            ...(packed && !state.unchanged && !state.problems.length && { pack: "c".repeat(64) }),
            branch,
            base: "a".repeat(40),
            head: (state.committed ? "b" : "a").repeat(40),
            applied,
            commits: [],
            ciFiles: [],
            uncommitted: state.uncommitted,
            problems: state.problems,
          };
        }),
      restore: (access, manifest, keptIn) =>
        state.fail
          ? Effect.fail(failure("unavailable", "workspace"))
          : Effect.as(
              Effect.suspend(() => state.whileRestoring),
              {
                workspaceId: access.workspaceId,
                target: access.target,
                roots: access.roots,
                revision: manifest.revision,
                snapshotDigest: manifest.digest,
                ...(state.onMachine.head && { startCommit: "a".repeat(40) }),
                ...(state.refsLost && { refsLost: state.refsLost }),
                ...(state.changesFrom && { changesFrom: state.changesFrom }),
                ...(keptIn && { keptFrom: keptIn }),
              },
            ),
    },
  };
  return {
    store,
    ports,
    service: makeController(ports),
    state,
    calls,
    requests,
    started,
    grant,
    namespaces,
    added,
  };
});

it.effect(
  "prefers the current worker over sbx, then Boat, and never creates on retry or loss",
  () =>
    Effect.gen(function* () {
      const { service, state, calls } = yield* fixture([boat, docker]);
      const choices = () =>
        service
          .list(owner, { threadId })
          .pipe(Effect.map((items) => items.map((item) => item.target.name)));
      assert.deepEqual(yield* choices(), ["a", "b"]);
      yield* service.bind(owner, { ...bind, target: ref(boat) });
      assert.deepEqual(yield* choices(), ["b", "a"]);
      const held = yield* service.place(owner, request);
      assert.equal(held.target.targetId, boat.targetId);
      assert.deepEqual(yield* service.place(owner, request), held);
      assert.equal(
        (yield* service.place(owner, { ...request, ttlSeconds: 2 }).pipe(Effect.flip)).code,
        "request_conflict",
      );
      state.targets = [docker, { ...boat, status: "stopped" }];
      assert.deepEqual(yield* choices(), ["a"]);
      state.targets = [];
      assert.deepEqual(yield* choices(), []);
      assert.equal(
        (yield* service.session(owner, { threadId }).pipe(Effect.flip)).reason,
        "generation",
      );
      assert.deepEqual([...new Set(calls)], ["inventory"]);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "admits both forms of included reuse at the unconfigured zero cap and excludes stale or unknown workers",
  () =>
    Effect.gen(function* () {
      const { service, state, calls } = yield* fixture([
        docker,
        { ...boat, cost: { kind: "unknown" } },
      ]);
      const hold = yield* service.place(owner, request);
      assert.equal(hold.reservedMicros, 0);
      yield* service.release(owner, { threadId, holdId: hold.holdId, clientRequestId: "release" });
      const input = {
        threadId,
        clientRequestId: "lease",
        ttlSeconds: 60,
        maxCostMicros: 0,
        target: ref(docker),
      };
      const lease = yield* service.lease(owner, input);
      assert.equal(lease.kind, "exclusive");
      assert.deepEqual(yield* service.lease(owner, input), lease);
      assert.equal(
        (yield* service.place(other, { ...request, threadId: otherId }).pipe(Effect.flip)).code,
        "no_capacity",
      );
      assert.equal(
        (yield* service
          .lease(owner, { ...input, target: ref(boat), clientRequestId: "unknown" })
          .pipe(Effect.flip)).reason,
        "unknown_cost",
      );
      assert.isNull((yield* service.inventory(admin)).budget);
      // The clock of the machine that runs it is an hour ahead.
      const ahead = now + 3_600_000;
      const reading = { ...sample, sampledAtMs: ahead, receivedAtMs: ahead };
      state.targets = [{ ...docker, lastPingAtMs: ahead, sample: reading }];
      assert.lengthOf(yield* service.list(owner, { threadId }), 1);
      yield* TestClock.setTime(now + 91_000);
      assert.deepEqual(yield* service.list(owner, { threadId }), []);
      assert.isTrue((yield* service.inventory(admin)).items.every((item) => item.stale));
      assert.deepEqual([...new Set(calls)], ["inventory"]);
    }).pipe(Effect.provide(layer)),
);

it.effect("shows sandboxes without their money, and asks a provider once for all open pages", () =>
  Effect.gen(function* () {
    const stopped = { ...target("ended", "boat"), status: "stopped" as const };
    const { service, calls } = yield* fixture([docker, stopped]);
    yield* service.lease(owner, {
      threadId,
      clientRequestId: "lease",
      ttlSeconds: 60,
      maxCostMicros: 0,
      target: ref(docker),
    });
    calls.length = 0;
    const operator: ComputeActor = { ...admin, scopes: AuthStandardClientScopes };
    const pages = Effect.all(
      [
        service.subscribeSandboxes(operator).pipe(Stream.take(1), Stream.runCollect),
        service.subscribeSandboxes(operator).pipe(Stream.take(1), Stream.runCollect),
        service.subscribeInventory(admin).pipe(Stream.take(1), Stream.runCollect),
      ],
      { concurrency: "unbounded" },
    );
    const [[seen]] = yield* pages;
    assert.deepEqual(calls, ["inventory", "inventory"]);
    const { targetId, generation, environmentId, provider, name, status, lastPingAtMs } = docker;
    const { sample } = docker;
    assert.deepEqual(seen?.items, [
      {
        stale: false,
        activeJobs: 0,
        threadIds: [threadId],
        target: {
          targetId,
          generation,
          environmentId,
          provider,
          name,
          status,
          lastPingAtMs,
          sample,
        },
        emptying: false,
      },
    ]);
    yield* TestClock.adjust("30 seconds");
    yield* pages;
    assert.lengthOf(calls, 4);
    const refused = yield* service.subscribeSandboxes(owner).pipe(Stream.runDrain, Effect.flip);
    assert.equal(refused.code, "denied");
  }).pipe(Effect.provide(layer)),
);

it.effect("lists stopped sandboxes and never places a thread in one", () =>
  Effect.gen(function* () {
    const { service, calls } = yield* fixture(
      Array.from({ length: 4 }, (_, index) => ({
        ...target(String(index), "boat"),
        status: "stopped",
        channelReady: false,
        lastPingAtMs: null,
        sample: null,
        cost: { kind: "unknown" },
      })),
    );
    assert.lengthOf((yield* service.inventory(admin)).items, 4);
    assert.deepEqual(yield* service.list(owner, { threadId }), []);
    for (let i = 0; i < 2; i++)
      assert.equal((yield* service.place(owner, request).pipe(Effect.flip)).code, "no_capacity");
    assert.deepEqual([...new Set(calls)], ["inventory"]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "serializes competing last-slot claims and prevents a lease on a foreign idle binding",
  () =>
    Effect.gen(function* () {
      const { service, store } = yield* fixture([docker]);
      const results = yield* Effect.forEach(
        [
          service.place(owner, { ...request, resources: total }),
          service.place(other, { ...request, threadId: otherId, resources: total }),
        ],
        Effect.result,
        { concurrency: 2 },
      );
      assert.lengthOf(results.filter(Result.isSuccess), 1);
      const row = (yield* store.holds.active())[0]!;
      const { holdId, threadId: winningThread } = row.value;
      yield* service.release(
        { kind: "thread", threadId: winningThread },
        { threadId: winningThread, holdId, clientRequestId: "release" },
      );
      yield* service.bind(owner, bind);
      assert.equal(
        (yield* service
          .lease(other, {
            threadId: otherId,
            target: ref(docker),
            clientRequestId: "take",
            ttlSeconds: 5,
            maxCostMicros: 0,
          })
          .pipe(Effect.flip)).reason,
        "lease",
      );
      assert.equal((yield* service.inventory(admin)).items[0]?.distinctThreads, 1);
      assert.equal((yield* service.inventory(owner).pipe(Effect.flip)).code, "denied");
    }).pipe(Effect.provide(layer)),
);

const create = {
  ...request,
  adapterId: docker.adapterId,
  product: docker.product,
  maxCostMicros: 1,
};
const budget = {
  clientRequestId: "budget",
  expectedRevision: 0,
  policy: {
    revision: 1,
    capMicros: 1,
    startsAtMs: now,
    endsAtMs: now + 60_000,
    maxTtlSeconds: 60,
    quota: total,
    rates: [{ adapterId: docker.adapterId, product: "small", hourlyMicros: 1 }],
  },
};

/** The same limits saved again, with a price that still covers what the provider asks. */
const nextBudget = {
  clientRequestId: "budget again",
  expectedRevision: 1,
  policy: {
    ...budget.policy,
    revision: 2,
    rates: budget.policy.rates.map((rate) => ({ ...rate, hourlyMicros: 2 })),
    createWithoutAsking: [docker.adapterId],
  },
};

/** A thread the user started, with nothing granted: the setting alone lets it have a sandbox. */
const bySetting = Effect.fn("compute.bySetting")(function* () {
  const made = yield* fixture([]);
  const { store, state } = made;
  yield* revokeCreate(store);
  const at = yield* DateTime.now;
  const instanceId = ProviderInstanceId.make("codex");
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Start",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "fixture" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
  const lineageOf = (id: ThreadId): OrchestrationV2AppThread["lineage"] => {
    const parentThreadId = state.tasks.get(id);
    return parentThreadId
      ? { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" }
      : { ...thread.lineage, rootThreadId: id };
  };
  const threads = {
    findThread: (id: ThreadId) =>
      Effect.succeed({
        ...thread,
        id,
        runtimeMode: id === threadId ? state.runtimeMode : thread.runtimeMode,
        deletedAt: id === threadId && state.orphaned ? at : null,
        ...(id === threadId &&
          state.foreign && {
            linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" as const },
          }),
        lineage: lineageOf(id),
      }),
  };
  const ports: ControllerPorts = {
    ...made.ports,
    policy: {
      ...made.ports.policy,
      resolve: (actor, id) => effectiveAuthority(store, threads, actor, id),
    },
  };
  const service = makeController(ports);
  yield* service.setBudget(admin, {
    ...budget,
    policy: {
      ...budget.policy,
      capMicros: 10,
      endsAtMs: now + 600_000,
      maxTtlSeconds: 300,
      quota: { cpuMillicores: 5000, memoryBytes: 10 * GIB, diskBytes: 100 * GIB },
      createWithoutAsking: [docker.adapterId],
    },
  });
  const start = service.startSandbox({
    threadId,
    source: { commit: "a".repeat(40), branch: "main" },
    onProgress: () => Effect.void,
  });
  return { ...made, ports, service, start, threads };
});

const revokeCreate = Effect.fn(function* (store: ComputeStore.ComputeStore["Service"]) {
  const row = yield* store.grants.get(ComputeGrantId.make("new"));
  assert.isTrue(
    row !== null && (yield* store.grants.replace({ ...row.value, revokedAtMs: now }, row.version)),
  );
}, Effect.orDie);

it.effect("tells a thread what the user lets it create while nothing is made without asking", () =>
  Effect.gen(function* () {
    const { service, store } = yield* fixture([]);
    const quota = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB };
    const policy = { ...budget.policy, endsAtMs: now + 3_600_000, maxTtlSeconds: 600, quota };
    yield* service.setBudget(admin, { ...budget, policy });
    const { adapterId, product } = create;
    const advised = yield* service.advise(owner, { threadId });
    assert.deepInclude(advised.new, { adapterId, product });
    yield* revokeCreate(store);
    assert.isUndefined((yield* service.advise(owner, { threadId })).new);
  }).pipe(Effect.provide(layer)),
);

it.effect("suggests a new sandbox that has what was asked for, and says when none does", () =>
  Effect.gen(function* () {
    const { service, store } = yield* fixture([]);
    const { value: grant } = (yield* store.grants.get(ComputeGrantId.make("new")))!;
    const { adapterId } = boat;
    const products = ["small", "default"];
    const policy = {
      ...budget.policy,
      endsAtMs: now + 3_600_000,
      maxTtlSeconds: 600,
      quota: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 100 * GIB },
      rates: [
        ...budget.policy.rates,
        ...products.map((product, index) => ({ adapterId, product, hourlyMicros: index + 1 })),
      ],
    };
    yield* service.setBudget(admin, { ...budget, policy });
    const suggested = (cpus: number, gib: number, disk: number) =>
      service
        .advise(owner, {
          threadId,
          resources: { cpuMillicores: cpus * 1000, memoryBytes: gib * GIB, diskBytes: disk * GIB },
        })
        .pipe(Effect.map((advised) => advised.new));
    assert.deepInclude(yield* suggested(1, 6, 20), {
      provider: "sbx",
      resources: { cpuMillicores: 2000, memoryBytes: 6 * GIB, diskBytes: 20 * GIB },
    });
    yield* revokeCreate(store);
    yield* store.grants.insert({
      ...grant,
      grantId: ComputeGrantId.make("new at Boat"),
      scope: { kind: "create", adapterId, products },
    });
    assert.deepInclude(yield* suggested(2, 4, 10), { product: "small" });
    assert.deepInclude(yield* suggested(4, 8, 10), { product: "default" });
    assert.deepEqual(yield* suggested(8, 16, 10), {
      problem: "No sandbox you may create has 8 CPUs, 16 GB of memory and 10 GB of disk.",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("requires a grant and priced budget, rounds up, and replays one explicit creation", () =>
  Effect.gen(function* () {
    const { service, calls, state, store } = yield* fixture([]);
    assert.equal((yield* service.create(owner, create).pipe(Effect.flip)).code, "budget_exceeded");
    yield* service.setBudget(admin, budget);
    state.allowCreate = false;
    assert.equal((yield* service.create(owner, create).pipe(Effect.flip)).code, "denied");
    state.allowCreate = true;
    const first = yield* service.create(owner, create);
    assert.deepEqual(yield* service.create(owner, create), { ...first, listedAtMs: now });
    const [access, ...extra] = (yield* service.grants(admin, { threadId })).filter(
      ({ scope }) => scope.kind === "sandbox",
    );
    assert.lengthOf(extra, 0);
    assert.equal(access?.issuer, fingerprint(["admin"]));
    assert.equal(access?.expiresAtMs, first.expiresAtMs);
    assert.deepEqual(access?.scope, {
      kind: "sandbox",
      target: ref(first),
      roots: [threadRoot(threadId)],
      operations: [
        "bind",
        "read",
        "write",
        "git",
        "exec",
        "terminal",
        "service",
        "preview",
        "lease",
        "capture",
        "offload",
        "replace",
        "stop",
      ],
    });
    assert.isNull((yield* service.binding(owner, { threadId })).binding);
    assert.equal(
      (yield* service.create(owner, { ...create, clientRequestId: "another" }).pipe(Effect.flip))
        .reason,
      "cap",
    );
    assert.equal((yield* store.budget.get(1))?.value.reservedMicros, 1);
    assert.deepEqual(calls, ["create"]);
    yield* revokeCreate(store);
    state.targets = [first];
    const bound = yield* service.bind(owner, { ...bind, target: ref(first) });
    assert.equal(bound.binding?.state, "bound");
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a thread in a sandbox by the setting alone, and runs its commands there", () =>
  Effect.gen(function* () {
    const { service, start } = yield* bySetting();
    assert.equal((yield* start).targetName, "created");
    const { revision: bindingRevision, binding } = yield* service.binding(owner, { threadId });
    assert.equal(binding?.state, "bound");
    const cwd = binding?.roots[0] ?? "";
    const operation = { kind: "exec" as const, cwd, command: "true" };
    yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "command",
      operation,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a sandbox with Docker to the thread it was made for", () =>
  Effect.gen(function* () {
    const { service, start, state } = yield* bySetting();
    yield* start;
    const { binding } = yield* service.binding(owner, { threadId });
    const guestId = ThreadId.make("guest");
    const guest: ComputeActor = { kind: "thread", threadId: guestId };
    const total = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB };
    // Room is an average over minutes, so a reading counts in full only much later.
    const sample = { sampledAtMs: now + 3_600_000, receivedAtMs: now, total, available: total };
    state.targets = state.targets.map((row) => ({ ...row, sample }));
    assert.lengthOf(yield* service.list(guest, { threadId: guestId }), 1);
    state.targets = state.targets.map((row) => ({ ...row, docker: true as const }));
    yield* service.list(owner, { threadId });
    assert.deepEqual(yield* service.list(guest, { threadId: guestId }), []);
    const refused = yield* service
      .bind(guest, {
        threadId: guestId,
        clientRequestId: "join",
        expectedRevision: 0,
        target: binding?.target ?? assert.fail("the first thread has its sandbox"),
        source: bind.source,
      })
      .pipe(Effect.flip);
    assert.equal(refused.code, "denied");
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a thread with the size of its project, or says why not", () =>
  Effect.gen(function* () {
    const { service, start, state, store } = yield* bySetting();
    const limits = (cpus: number, products: ReadonlyArray<string>, revision: number) =>
      service.setBudget(admin, {
        clientRequestId: `limits ${revision}`,
        expectedRevision: revision - 1,
        policy: {
          ...budget.policy,
          revision,
          capMicros: 100,
          endsAtMs: now + 600_000,
          maxTtlSeconds: 300,
          quota: { cpuMillicores: cpus * 1000, memoryBytes: 64 * GIB, diskBytes: 200 * GIB },
          rates: [
            { ...budget.policy.rates[0]!, product: "shell" },
            ...products.map((product, at) => ({
              adapterId: boat.adapterId,
              product,
              hourlyMicros: at + 1,
            })),
          ],
          createWithoutAsking: [products.length ? boat.adapterId : docker.adapterId],
        },
      });
    const made = Effect.map(store.operations.provisions(now), (rows) =>
      rows.map(({ value }) => value.quote?.resources),
    );
    const refused = Effect.map(Effect.flip(start), (error) => error.start.problem?.reason);
    state.project = { size: "large" };

    // Neither limits below the size nor a provider without it make a smaller one.
    yield* limits(6, [], 2);
    assert.equal(yield* refused, "size");
    yield* limits(32, ["small", "default"], 3);
    assert.equal(yield* refused, "size");
    assert.deepInclude(yield* service.advise(owner, { threadId }), {
      new: {
        problem:
          "The sandbox size of this project is larger than the limits or any sandbox provider allow.",
      },
    });
    assert.deepEqual(yield* made, []);

    yield* limits(32, ["small", "large"], 4);
    const advised = yield* service.advise(owner, { threadId });
    assert.deepInclude(advised.new, { product: "large" });
    yield* start;
    assert.deepEqual(yield* made, [SANDBOX_SIZES.large]);

    // A thread that goes on gets what its project has by then.
    state.project = { size: "standard" };
    state.targets = [];
    yield* service.list(owner, { threadId });
    state.createdName = "next";
    yield* limits(32, [], 5);
    yield* start;
    const next = yield* store.targets.get(ComputeTargetId.make("next"));
    assert.equal(next?.value.status, "running");
    assert.deepInclude(yield* made, SHARED_SIZES[0]);
  }).pipe(Effect.provide(layer)),
);

it.effect("makes no sandbox with Docker, and charges nothing for the ask", () =>
  Effect.gen(function* () {
    const { service, store, calls } = yield* fixture([]);
    yield* service.setBudget(admin, budget);
    const { code, reason } = yield* Effect.flip(
      service.create(owner, { ...create, docker: true as const }),
    );
    assert.equal(`${code}/${reason}`, "unsupported_surface/docker");
    assert.equal((yield* store.budget.get(1))?.value.committedMicros, 0);
    assert.deepEqual(yield* store.operations.provisions(now), []);
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("saves and leaves a sandbox made with Docker, and goes on in one without", () =>
  Effect.gen(function* () {
    const { service, start, state, store } = yield* bySetting();
    yield* start;
    state.targets = state.targets.map((row) => ({ ...row, docker: true as const }));
    yield* service.list(owner, { threadId });
    const { revision: bindingRevision, binding } = yield* service.binding(owner, { threadId });
    const operation = { kind: "exec" as const, cwd: binding!.roots[0]!, command: "true" };
    const inIt = { threadId, bindingRevision };
    yield* service.dispatch(owner, { ...inIt, clientRequestId: "command", operation });
    yield* service.capture(owner, { ...inIt, clientRequestId: "save" });
    yield* service.stopSandbox(admin, { clientRequestId: "stop", target: binding!.target });
    state.targets = [];
    yield* service.list(owner, { threadId });
    state.createdName = "next";
    yield* start;
    const next = yield* store.targets.get(ComputeTargetId.make("next"));
    assert.equal(next?.value.status, "running");
    assert.isUndefined(next?.value.docker);
    const news = newsText((yield* service.session(owner, { threadId }))!);
    assert.include(news, "Docker containers, images and volumes are gone");
  }).pipe(Effect.provide(layer)),
);

it.effect("gives a task a smaller sandbox where its project's size doesn't fit", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* bySetting();
    yield* store.delegations.insert({
      threadId: otherId,
      parentThreadId: threadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [ComputeGrantId.make(`setting:${boat.adapterId}`)],
      createdAtMs: now,
    });
    state.project = { size: "large" };
    const limits = (cpus: number, capMicros: number, revision: number) =>
      service.setBudget(admin, {
        clientRequestId: `limits ${revision}`,
        expectedRevision: revision - 1,
        policy: {
          ...budget.policy,
          revision,
          capMicros,
          endsAtMs: now + 600_000,
          maxTtlSeconds: 300,
          quota: { cpuMillicores: cpus * 1000, memoryBytes: 64 * GIB, diskBytes: 200 * GIB },
          rates: [
            { adapterId: boat.adapterId, product: "small", hourlyMicros: 12 },
            { adapterId: boat.adapterId, product: "large", hourlyMicros: 120 },
          ],
          createWithoutAsking: [boat.adapterId],
        },
      });
    const next = Effect.map(
      service.advise(other, { threadId: otherId }),
      (advised) => advised.new && "product" in advised.new && advised.new.product,
    );
    yield* limits(16, 100, 2);
    assert.equal(yield* next, "large");
    yield* limits(4, 100, 3);
    assert.equal(yield* next, "small");
    yield* limits(16, 5, 4);
    assert.equal(yield* next, "small");
    yield* service.startSandbox({
      threadId: otherId,
      source: { commit: "a".repeat(40), branch: "main" },
      onProgress: () => Effect.void,
    });
    assert.equal(
      (yield* store.targets.get(ComputeTargetId.make("created")))?.value.product,
      "small",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["free", "hourly"] as const)(
  "lets another thread use a %s sandbox the setting made while it has room",
  (price) =>
    Effect.gen(function* () {
      const { service, start, state, store, requests } = yield* bySetting();
      if (price === "hourly") state.hourlyMicros = 1;
      yield* start;
      const { binding, hourlyMicros } = yield* service.binding(owner, { threadId });
      if (!binding) return assert.fail("the first thread has its sandbox");
      assert.equal(hourlyMicros, price === "hourly" ? 1 : 0);
      const guestId = ThreadId.make("guest");
      const guest: ComputeActor = { kind: "thread", threadId: guestId };
      const list = service.list(guest, { threadId: guestId });
      // Its commands use what is free, so a full one is not offered.
      assert.deepEqual(yield* list, []);
      const large = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB };
      const sampledAtMs = now + 3_600_000;
      const reading = { sampledAtMs, receivedAtMs: now, total: large, available: large };
      state.targets = state.targets.map((row) => ({ ...row, sample: reading }));
      const [offered, ...others] = yield* list;
      assert.lengthOf(others, 0);
      assert.isTrue(offered?.shared);
      assert.notInclude(offered?.operations, "stop");
      assert.deepEqual(
        (yield* service.authorized(guest, { threadId: guestId })).map(({ kind }) => kind),
        ["create"],
      );
      yield* TestClock.adjust("10 seconds");
      const advised = yield* service.advise(guest, { threadId: guestId });
      assert.deepInclude(advised.sandboxes[0], {
        shared: true,
        readingAgeSeconds: 10,
        threads: 1,
        threadsOnHost: 1,
        hourlyUsd: price === "hourly" ? 0.000001 : 0,
      });
      assert.deepInclude(advised.new, { provider: "sbx", maxCostMicros: 1 });
      const { target } = binding;
      const { revision: bindingRevision } = yield* service.bind(guest, {
        threadId: guestId,
        clientRequestId: "join",
        expectedRevision: 0,
        target,
        source: bind.source,
      });
      const [own] = offered?.roots ?? [];
      assert.equal(own, threadRoot(guestId));
      assert.notEqual(own, binding.roots[0]);
      const run = (cwd = own ?? "") =>
        service.dispatch(guest, {
          threadId: guestId,
          bindingRevision,
          clientRequestId: `command in ${cwd}`,
          operation: { kind: "exec", cwd, command: "true" },
        });
      const result = yield* run();
      if (result.kind !== "job") return assert.fail("a command must have a tracked job");
      const { jobId } = result.job;
      const job = yield* service.job(guest, { threadId: guestId, jobId });
      assert.equal(job.state, "running");
      assert.deepEqual(requests.at(-1)?.context.roots, [`${own}`]);
      const stop = { threadId: guestId, clientRequestId: "stop", target };
      assert.equal((yield* service.stop(guest, stop).pipe(Effect.flip)).code, "denied");
      const { holds: [hold] = [], sharedWith } = yield* service.binding(owner, { threadId });
      assert.deepEqual(sharedWith, [guestId]);
      const { policy } = (yield* store.budget.get(1))!.value;
      yield* service.setBudget(admin, {
        ...nextBudget,
        policy: { ...policy, revision: 2, quota: { ...policy.quota, diskBytes: 10 * GIB } },
      });
      assert.deepEqual((yield* service.advise(guest, { threadId: guestId })).new, {
        problem: "There is no room for another sandbox: 10 of 10 GB of disk are in use.",
      });

      // The first thread can take neither the sandbox nor its reservation from the second one.
      assert.equal(
        (yield* service.stop(owner, { ...stop, threadId }).pipe(Effect.flip)).code,
        "busy",
      );
      if (hold) {
        const release = { threadId, clientRequestId: "release", holdId: hold.holdId };
        assert.equal((yield* service.release(owner, release).pipe(Effect.flip)).code, "busy");
      }
      const deleted = { threadId, sequence: 1, settledAtMs: now };
      yield* store.transaction(applySettlement(store, deleted, true));
      yield* run(`${own}/src`);
      assert.isNotNull(yield* service.session(guest, { threadId: guestId }));
      yield* service.dispatch(guest, {
        threadId: guestId,
        bindingRevision,
        clientRequestId: "read",
        operation: { kind: "read", path: `${own}/file` },
      });

      const last = { threadId: guestId, bindingRevision };
      const saved = yield* service.capture(guest, { ...last, clientRequestId: "save" });
      const old = (yield* store.targets.get(target.targetId))!;
      // It ends with the sandbox, at the latest at its deadline.
      for (const { value } of yield* store.holds.forTarget(target.targetId))
        assert.equal(value.expiresAtMs, old.value.expiresAtMs);
      yield* store.targets.replace({ ...old.value, status: "stopped" }, old.version);
      yield* closeEnded(store);
      assert.lengthOf(yield* store.holds.forTarget(target.targetId), 0);
      state.targets = [];
      state.createdName = "next";
      const next = yield* service.create(guest, { ...create, threadId: guestId });
      if (saved.kind !== "captured") return assert.fail("its files must be saved");
      const status = yield* service.replace(guest, {
        ...last,
        clientRequestId: "go on",
        target: ref(next),
        snapshotDigest: saved.snapshot.digest,
      });
      assert.deepInclude(status.binding, { state: "bound", roots: offered?.roots });
      assert.equal(status.binding?.snapshotDigest, saved.snapshot.digest);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["made", "made, but ended", "made, but given up", "never made"] as const)(
  "goes on within one try after a create without an answer, its sandbox %s",
  (outcome) =>
    Effect.gen(function* () {
      const { service, start, state, calls, ports, store } = yield* bySetting();
      state.unknown = true;
      assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "no_answer");
      yield* recoverCreates(ports);
      assert.lengthOf(yield* store.operations.pending(), 1);
      if (outcome === "made, but given up") yield* service.dropSandbox(threadId);
      state.unknown = false;
      if (outcome === "made" || outcome === "made, but given up")
        state.targets = [{ ...target("created"), expiresAtMs: now + 100_000 }];
      if (outcome === "made, but ended") state.recovers = failure("not_found", "expired");
      yield* recoverCreates(ports);
      assert.lengthOf(yield* store.operations.pending(), 0);
      assert.deepInclude((yield* store.budget.get(1))?.value, {
        reservedMicros: outcome === "made" || outcome === "made, but given up" ? 1 : 0,
        committedMicros: outcome === "made, but ended" ? 1 : 0,
      });
      assert.equal(calls.includes("stop"), outcome === "made, but given up");
      if (outcome === "made, but given up") state.createdName = "created next";
      assert.equal((yield* start).targetName, state.createdName);
      assert.lengthOf(
        calls.filter((call) => call === "create"),
        outcome === "made" ? 1 : 2,
      );
    }).pipe(Effect.provide(layer)),
);

const byBoth = Effect.fn("compute.byBoth")(function* () {
  const made = yield* bySetting();
  const { policy } = budget;
  yield* made.service.setBudget(admin, {
    ...nextBudget,
    policy: {
      ...nextBudget.policy,
      capMicros: 10,
      endsAtMs: now + 600_000,
      quota: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 100 * GIB },
      rates: [...policy.rates, { ...policy.rates[0]!, adapterId: boat.adapterId }],
      createWithoutAsking: [docker.adapterId, boat.adapterId],
    },
  });
  return made;
});

it.effect.each([
  ["a person's thread", "sbx", {}],
  ["a task", "boat", {}],
  ["a task that may pay there", "sbx", { sbx: 50_000 }],
  ["a task that may pay elsewhere", "boat", { boat: 50_000 }],
  ["a task without enough left this month", "boat", { sbx: 49_999 }],
] as const)("%s starts at %s when only a plan's kept starts are left", ([whose, provider, caps]) =>
  Effect.gen(function* () {
    const { service, start, state, added, store } = yield* byBoth();
    state.persons = whose === "a person's thread";
    added.kept.add(docker.adapterId);
    const { value, version } = (yield* store.budget.get(1))!;
    const providers = [docker, boat].map(({ adapterId, provider }) => {
      const capMicros = new Map<string, number>(Object.entries(caps)).get(provider);
      const extraStarts = capMicros && { maxMicros: 50_000, capMicros };
      return { adapterId, usedMicros: 0, ...(extraStarts && { extraStarts }) };
    });
    const policy = { ...value.policy, capMicros: 1_000_000 };
    yield* store.budget.replace({ ...value, policy, providers }, version);
    const advised = yield* service.advise(owner, { threadId });
    assert.deepInclude(advised.new, { provider });
    assert.equal((yield* start).provider, provider);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts with the next provider when the first doesn't answer", () =>
  Effect.gen(function* () {
    const { start, state, store, ports, calls, service } = yield* byBoth();
    const startsAgainAtMs = now + 60_000;
    state.providerRefuses = new ComputeFailure({ code: "busy", reason: "rate", startsAgainAtMs });
    const none = yield* start.pipe(Effect.flip);
    assert.deepEqual(none.start.problem, { reason: "no_starts", startsAgainAtMs });
    assert.include(none.message, DateTime.formatIso(DateTime.makeUnsafe(startsAgainAtMs)));
    assert.lengthOf(calls.splice(0), 2);
    assert.lengthOf(yield* store.operations.pending(), 0);
    state.providerRefuses = null;
    state.silent = "sbx";
    assert.deepInclude(yield* start, { provider: "boat", targetName: "created" });
    assert.lengthOf(yield* store.operations.pending(), 1);
    state.createdName = "smaller";
    const second = ThreadId.make("second");
    yield* service.create(
      { kind: "thread", threadId: second },
      {
        ...create,
        threadId: second,
        adapterId: boat.adapterId,
        resources: { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: 5 * GIB },
      },
    );
    assert.sameDeepMembers(
      (yield* store.operations.provisions(now)).map(({ value }) => value.quote?.resources),
      [
        [4, 10],
        [2, 10],
        [2, 5],
      ].map(([cpu = 0, disk = 0]) => ({
        cpuMillicores: cpu * 1000,
        memoryBytes: cpu * 2 * GIB,
        diskBytes: disk * GIB,
      })),
    );
    state.silent = null;
    state.createdName = "late";
    state.targets.push({ ...target("late"), expiresAtMs: now + 50_000 });
    yield* recoverCreates(ports);
    assert.equal(calls.at(-1), "stop");
    assert.equal(
      (yield* store.targets.get(ComputeTargetId.make("late")))?.value.status,
      "stopping",
    );
  }).pipe(Effect.provide(layer)),
);

/** The first thread's sandbox has room for two that work, and lasts for hours. */
const answeringAt =
  (at: number, seen: ComputeSandboxTarget["sample"]) =>
  (row: ComputeSandboxTarget): ComputeSandboxTarget => ({
    ...row,
    lastPingAtMs: at,
    sample: seen,
    ...(row.cost.kind === "included" ? { cost: { ...row.cost, validUntilMs: at + 600_000 } } : {}),
  });

const roomy = Effect.gen(function* () {
  const made = yield* bySetting();
  const { service, state } = made;
  yield* service.setBudget(admin, {
    ...nextBudget,
    policy: {
      ...nextBudget.policy,
      capMicros: 1000,
      endsAtMs: now + 24 * 3_600_000,
      maxTtlSeconds: 4 * 3600,
      quota: { cpuMillicores: 20_000, memoryBytes: 40 * GIB, diskBytes: 100 * GIB },
    },
  });
  const size = { cpuMillicores: 2000, memoryBytes: 3.8 * GIB, diskBytes: 10 * GIB };
  const whole = mapResources((key) => Math.floor(size[key]));
  state.createdSample = { ...sample, total: whole, available: whole };
  let boxes = 0;
  state.whileCreating = Effect.sync(() => {
    state.createdName = `box ${++boxes}`;
  });
  const start = (id: ThreadId) =>
    service
      .startSandbox({
        threadId: id,
        source: { commit: "a".repeat(40) },
        onProgress: () => Effect.void,
      })
      .pipe(Effect.map(({ targetName }) => targetName));
  return { ...made, start };
});
const fourthId = ThreadId.make("fourth");

it.effect(
  "starts threads of a project in one sandbox while it has room, each in its own folder",
  () =>
    Effect.gen(function* () {
      const { service, start, state } = yield* roomy;
      state.inTurn = true;
      // Two that start together share the one that the first of them makes.
      const together = [threadId, thirdId, fourthId];
      const names = yield* Effect.forEach(together, start, { concurrency: "unbounded" });
      assert.deepEqual(names.toSorted(), ["box 1", "box 1", "box 2"]);
      for (const id of together) {
        const { binding } = yield* service.binding(
          { kind: "thread", threadId: id },
          { threadId: id },
        );
        assert.deepEqual(binding?.roots, [threadRoot(id)]);
      }
      const [fifth, sixth, seventh] = ["fifth", "sixth", "seventh"].map((id) => ThreadId.make(id));
      assert.equal(yield* start(fifth!), "box 2");
      state.ownDisk = true;
      assert.equal(yield* start(sixth!), "box 3");
      const roots = Effect.fnUntraced(function* (id: ThreadId) {
        return (yield* service.binding({ kind: "thread", threadId: id }, { threadId: id })).binding
          ?.roots;
      });
      assert.match((yield* roots(fifth!))?.[0] ?? "", /^\/home\/t3-/);
      assert.deepEqual(yield* roots(sixth!), [threadRoot(sixth!, { ownDisk: true })]);
      // Threads that wait for their next message leave room. The fullest is filled first.
      state.inTurn = false;
      assert.oneOf(yield* start(seventh!), ["box 1", "box 2"]);
      assert.equal(
        yield* start(seventh!),
        (yield* service.binding({ kind: "thread", threadId: seventh! }, { threadId: seventh! }))
          .targetName,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("gives each thread and each task a sandbox of its own while sharing is off", () =>
  Effect.gen(function* () {
    SHARING.on = false;
    yield* Effect.addFinalizer(() => Effect.sync(() => void (SHARING.on = true)));
    const { start, state, store } = yield* roomy;
    state.sizedAsAsked = true;
    const names = yield* Effect.forEach([threadId, thirdId], start, { concurrency: "unbounded" });
    assert.sameMembers(names, ["box 1", "box 2"]);
    const task = ThreadId.make("task");
    state.tasks.set(task, threadId);
    yield* store.delegations.insert(childOf(threadId, task));
    assert.equal(yield* start(task), "box 3");
    // Later ones find them running, with room.
    assert.equal(yield* start(fourthId), "box 4");
    for (const { value } of yield* store.operations.provisions(now))
      assert.deepInclude(value.quote?.resources, OWN_SIZE);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const childOf = (parentThreadId: ThreadId, child: ThreadId) => ({
  threadId: child,
  parentThreadId,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  inheritedGrantIds: [ComputeGrantId.make(`setting:${docker.adapterId}`)],
  createdAtMs: now,
});

it.effect.each(["auto", "narrowed task", "new sandbox", "new sandbox for a task"] as const)(
  "keeps a sandbox for its starting thread: %s",
  (reason) =>
    Effect.gen(function* () {
      const { service, start, state, store } = yield* roomy;
      const task = reason === "narrowed task" || reason === "new sandbox for a task";
      const id = task ? otherId : threadId;
      if (reason === "auto") state.runtimeMode = "auto";
      if (task)
        yield* store.delegations.insert({
          ...childOf(threadId, id),
          runtimeMode: reason === "narrowed task" ? "auto" : "full-access",
        });
      const { targetName } = yield* service.startSandbox({
        threadId: id,
        source: { commit: "a".repeat(40) },
        fresh: reason.startsWith("new sandbox"),
        onProgress: () => Effect.void,
      });
      assert.equal(targetName, "box 1");
      assert.equal(yield* start(thirdId), "box 2");
      assert.equal(yield* start(fourthId), "box 2");
      const made = (yield* store.operations.provisions(now)).find(
        ({ value }) => value.threadId === id,
      );
      assert.deepInclude(made?.value.quote?.resources, OWN_SIZE);
      assert.isTrue((yield* store.targets.get(ComputeTargetId.make("box 1")))?.value.unshared);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([threadId, thirdId])(
  "keeps the current occupants when a thread gets a guest link: %s",
  (shared) =>
    Effect.gen(function* () {
      const { start, service } = yield* roomy;
      assert.equal(yield* start(threadId), "box 1");
      assert.equal(yield* start(thirdId), "box 1");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
          updated_at, payload_json)
        VALUES (${shared}, 'project', 't', 'codex', 'full-access', 'default', '', '',
          '{"guestShare":{"id":"share"}}')`;
      assert.equal(yield* start(fourthId), "box 2");
      const stays = shared === threadId ? thirdId : threadId;
      assert.isNotNull(
        yield* service.session({ kind: "thread", threadId: stays }, { threadId: stays }),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["narrowed", "foreign", "orphaned"] as const)(
  "uses the task's effective permissions for app variables in sandbox commands: %s",
  (reason) =>
    Effect.gen(function* () {
      const { service, start, state, store, requests } = yield* roomy;
      state.appVariables = { EXAMPLE_SETTING: "example" };
      yield* store.delegations.insert({
        ...childOf(threadId, otherId),
        runtimeMode: reason === "narrowed" ? "auto" : "full-access",
      });
      yield* start(otherId);
      state.foreign = reason === "foreign";
      state.orphaned = reason === "orphaned";
      const { binding, revision } = yield* service.binding(other, { threadId: otherId });
      yield* service.dispatch(other, {
        threadId: otherId,
        bindingRevision: revision,
        clientRequestId: "command",
        operation: { kind: "exec", cwd: binding!.roots[0]!, command: "true" },
      });
      const command = requests.at(-1)?.command;
      assert.equal(command?.kind, "dispatch");
      assert.notProperty(command, "environment");
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["sbx", "boat"] as const)(
  "has ten threads with tasks of their own share one or two %s sandboxes",
  (provider) =>
    Effect.gen(function* () {
      const { service, start, state, store, calls } = yield* roomy;
      const { adapterId } = provider === "sbx" ? docker : boat;
      const { policy } = (yield* store.budget.get(1))!.value;
      const rate = { adapterId, product: "default", hourlyMicros: 2 };
      yield* service.setBudget(admin, {
        clientRequestId: "provider",
        expectedRevision: 2,
        policy: { ...policy, revision: 3, rates: [rate], createWithoutAsking: [adapterId] },
      });
      state.sizedAsAsked = true;
      let before = threadId;
      for (let i = 0; i < 10; i++) {
        const thread = ThreadId.make(`thread ${i}`);
        const task = ThreadId.make(`task ${i}`);
        state.inTurn = new Set([before, thread]);
        yield* start(thread);
        state.tasks.set(task, thread);
        yield* store.delegations.insert({
          ...childOf(thread, task),
          inheritedGrantIds: [ComputeGrantId.make(`setting:${adapterId}`)],
        });
        state.inTurn = new Set([before, thread, task]);
        yield* start(task);
        before = thread;
      }
      // Docker's has 8 CPU and 16 GB. For Boat only the half of that has a price.
      assert.equal(calls.filter((call) => call === "create").length, provider === "sbx" ? 1 : 2);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["whole", {}, "large"],
  ["no price for the large one", {}, "default"],
  ["most of what is left to spend", { capMicros: 319 }, "default"],
  ["the cap", { capMicros: 40 }, "small"],
  [
    "the CPUs",
    { quota: { cpuMillicores: 3000, memoryBytes: 8 * GIB, diskBytes: 100 * GIB } },
    "small",
  ],
  [
    "two projects",
    { quota: { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: 100 * GIB } },
    "small",
  ],
  [
    "three projects",
    { quota: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 100 * GIB } },
    "default",
  ],
  [
    "one more of the least",
    { quota: { cpuMillicores: 10_000, memoryBytes: 20 * GIB, diskBytes: 100 * GIB } },
    "large",
  ],
] as const)(
  "makes a sandbox for several threads, or a smaller one where the limits need it: %s",
  ([why, limits, product]) =>
    Effect.gen(function* () {
      const { service, start, state, store, calls } = yield* roomy;
      state.sizedAsAsked = true;
      const { policy } = (yield* store.budget.get(1))!.value;
      const { adapterId } = boat;
      yield* service.setBudget(admin, {
        clientRequestId: "sizes",
        expectedRevision: 2,
        policy: {
          ...policy,
          ...limits,
          revision: 3,
          rates: [
            { adapterId, product: "xlarge", hourlyMicros: 41 },
            { adapterId, product: "large", hourlyMicros: 40 },
            { adapterId, product: "default", hourlyMicros: 20 },
            { adapterId, product: "small", hourlyMicros: 10 },
          ].filter(({ product: one }) => one !== "large" || why !== "no price for the large one"),
          createWithoutAsking: [adapterId],
        },
      });
      // An agent's own has the smaller size, since no other thread is sent there.
      const { new: own } = yield* service.advise(owner, { threadId });
      assert.deepInclude(own, { product: "small" });
      state.inTurn = true;
      if (why === "two projects") {
        // The one that is made has no room for the second thread, which doesn't wait for it.
        const answer = yield* Deferred.make<void>();
        state.whileCreating = Effect.andThen(Deferred.await(answer), state.whileCreating);
        const both = yield* Effect.forkChild(
          Effect.forEach([threadId, thirdId], start, { concurrency: "unbounded" }),
        );
        const made = () => calls.filter((call) => call === "create").length;
        yield* eventually(Effect.sync(() => made() === 2));
        yield* Deferred.succeed(answer, undefined);
        assert.sameMembers(yield* Fiber.join(both), ["box 1", "box 2"]);
      } else yield* start(threadId);
      const products = Effect.map(store.operations.provisions(now), (rows) =>
        rows.map(({ value }) => value.product).toSorted(),
      );
      assert.deepEqual(yield* products, why === "two projects" ? ["small", "small"] : [product]);
      if (product === "small") return;
      // Boat itself takes the room of one more.
      const beside = product === "large" ? 6 : 2;
      for (let i = 0; i < beside; i++)
        assert.equal(yield* start(ThreadId.make(`beside ${i}`)), "box 1");
      assert.equal(yield* start(ThreadId.make("another")), "box 2");
      if (why !== "three projects") return;
      assert.equal(yield* start(ThreadId.make("fifth")), "box 3");
      assert.deepEqual(yield* products, ["default", "small", "small"]);
    }).pipe(Effect.provide(layer)),
);

it.effect("sends threads elsewhere when memory stays used, not while an install runs", () =>
  Effect.gen(function* () {
    const { service, start, state } = yield* roomy;
    yield* start(threadId);
    const { total } = state.createdSample;
    const guest: ComputeActor = { kind: "thread", threadId: thirdId };
    const used = Effect.fnUntraced(function* (cpuMillicores: number, minutes: number) {
      for (let i = 0; i < minutes * 2; i++) {
        yield* TestClock.adjust("30 seconds");
        const at = yield* Clock.currentTimeMillis;
        const available = { ...total, cpuMillicores, memoryBytes: GIB };
        const seen = { sampledAtMs: at, receivedAtMs: at, total, available };
        state.targets = state.targets.map(answeringAt(at, seen));
        yield* service.list(owner, { threadId });
      }
      return yield* service.advise(guest, { threadId: thirdId });
    });
    const installing = yield* used(0, 2);
    assert.lengthOf(installing.sandboxes, 1);
    assert.notProperty(installing, "full");
    const later = yield* used(2000, 4);
    assert.lengthOf(later.sandboxes, 0);
    assert.deepEqual(later.full, [
      {
        name: "box 1",
        provider: "sbx",
        reason: "Only 1.8 of 3.8 GB of memory are free there, and another thread needs 2.",
      },
    ]);
    assert.equal(yield* start(thirdId), "box 2");
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a task in its parent's sandbox, also when another one is fuller", () =>
  Effect.gen(function* () {
    const { start, state, store } = yield* roomy;
    state.inTurn = true;
    for (const [id, box] of [
      [threadId, "box 1"],
      [thirdId, "box 1"],
      [fourthId, "box 2"],
      [ThreadId.make("fifth"), "box 2"],
    ] as const)
      assert.equal(yield* start(id), box);
    state.inTurn = false;
    const settled = { threadId: thirdId, sequence: 1, settledAtMs: now };
    yield* store.transaction(applySettlement(store, settled));
    yield* store.delegations.insert(childOf(threadId, otherId));
    assert.equal(yield* start(otherId), "box 1");
    assert.equal(yield* start(ThreadId.make("sixth")), "box 2");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["free", "paid by the hour"] as const)(
  "starts a task in a sandbox its parent made itself, where no other thread is sent: %s",
  (cost) =>
    Effect.gen(function* () {
      const { service, start, state, store } = yield* roomy;
      if (cost !== "free") state.hourlyMicros = 2;
      const input = { ...create, maxCostMicros: 100, ttlSeconds: 4 * 3600 };
      const made = yield* service.create(owner, input);
      yield* service.bind(owner, { ...bind, target: ref(made) });
      yield* store.delegations.insert(childOf(threadId, otherId));
      assert.equal(yield* start(otherId), "box 1");
      assert.equal(yield* start(thirdId), "box 2");
      assert.equal(yield* start(fourthId), "box 2");
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "other project",
  "full",
  "full disk",
  "ends soon",
  "unsaved",
  "unshared",
  "before accounts",
  "with Docker",
  "too small",
  "not at the picked provider",
] as const)(
  "gives a new thread a sandbox of its own beside one that is no place for it: %s",
  (why) =>
    Effect.gen(function* () {
      const { service, start, state, store } = yield* roomy;
      if (why === "too small") state.project = { size: "medium" };
      yield* start(threadId);
      if (why === "with Docker")
        state.targets = state.targets.map((row) => ({ ...row, docker: true as const }));
      if (why === "too small") state.project = { size: "large" };
      if (why === "not at the picked provider") {
        const { value, version } = (yield* store.budget.get(1))!;
        const rates = [docker, boat].map(({ adapterId }) => ({
          ...value.policy.rates[0]!,
          adapterId,
        }));
        const createWithoutAsking = [docker.adapterId, boat.adapterId];
        const policy = { ...value.policy, rates, createWithoutAsking };
        yield* store.budget.replace({ ...value, policy }, version);
        yield* store.bindings.insert({
          threadId: thirdId,
          revision: 0,
          binding: null,
          pickedAdapterId: boat.adapterId,
        });
      }
      if (why === "other project") state.projects.set(thirdId, ProjectId.make("another"));
      if (why === "full" || why === "full disk") {
        const { total } = state.createdSample;
        // A copy takes 2 GB, and 3 stay free.
        const less = why === "full" ? { memoryBytes: GIB } : { diskBytes: 4.9 * GIB };
        const available = {
          ...total,
          ...mapResources((key) => Math.floor({ ...total, ...less }[key])),
        };
        state.targets = state.targets.map((row) => ({
          ...row,
          sample: { sampledAtMs: now + 3_600_000, receivedAtMs: now, total, available },
        }));
      }
      if (why === "ends soon")
        state.targets = state.targets.map((row) => ({ ...row, expiresAtMs: now + 1_800_000 }));
      if (why === "unshared") {
        const [made] = yield* store.targets.all();
        yield* store.targets.replace({ ...made!.value, unshared: true }, made!.version);
      }
      if (why === "unsaved") {
        const { value, version } = (yield* store.bindings.get(threadId))!;
        const saveProblem = { reason: "other" as const, sinceMs: now };
        yield* store.bindings.replace({ ...value, saveProblem }, version);
      }
      if (why === "before accounts") {
        const [made] = yield* store.grants.bySetting(now);
        const { scope } = made!.value;
        if (scope.kind !== "sandbox") return assert.fail("expected the right to the sandbox");
        const old = { ...scope, roots: ["/home/t3-job/project"] };
        yield* store.grants.replace({ ...made!.value, scope: old }, made!.version);
      }
      yield* service.list(owner, { threadId });
      assert.equal(yield* start(thirdId), "box 2");
    }).pipe(Effect.provide(layer)),
);

it.effect("lets other threads into a sandbox a person made, but not into an agent's", () =>
  Effect.gen(function* () {
    const { service } = yield* roomy;
    const guest: ComputeActor = { kind: "thread", threadId: thirdId };
    const open = service
      .list(guest, { threadId: thirdId })
      .pipe(Effect.map((rows) => rows.map(({ target }) => target.targetId)));
    const input = { ...create, maxCostMicros: 100, ttlSeconds: 4 * 3600 };
    const byAgent = yield* service.create(owner, input);
    assert.deepEqual(yield* open, []);
    const joining = { ...bind, threadId: thirdId, target: ref(byAgent) };
    assert.equal((yield* service.bind(guest, joining).pipe(Effect.flip)).code, "denied");
    const byPerson = yield* service.create(admin, { ...input, clientRequestId: "by a person" });
    assert.deepEqual(yield* open, [byPerson.targetId]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a thread that wants a sandbox of its own apart, in its later ones too", () =>
  Effect.gen(function* () {
    const { service, start, state, store } = yield* roomy;
    yield* service.wantOwnSandbox(threadId, true);
    const together = [threadId, thirdId];
    const [own, shared] = yield* Effect.forEach(together, start, { concurrency: "unbounded" });
    assert.sameMembers([own, shared], ["box 1", "box 2"]);
    assert.include(
      computeInstructions((yield* service.session(owner, { threadId }))!),
      "Only this thread and its subagents can work in this sandbox.",
    );
    yield* store.delegations.insert(childOf(threadId, otherId));
    assert.equal(yield* start(otherId), own);
    // One that never had a sandbox can ask again without it.
    yield* service.wantOwnSandbox(fourthId, true);
    yield* service.wantOwnSandbox(fourthId, false);
    assert.equal(yield* start(fourthId), shared);

    const endsAndGoesOn = Effect.fnUntraced(function* (name: string | undefined) {
      state.targets = state.targets.filter((row) => row.name !== name);
      yield* service.list(owner, { threadId });
      return yield* start(threadId);
    });
    assert.equal(yield* endsAndGoesOn(own), "box 3");
    const change = Effect.fnUntraced(function* (to: "machine" | "sandbox") {
      const { revision: bindingRevision } = yield* service.binding(owner, { threadId });
      yield* service.switchTo(owner, { threadId, bindingRevision, clientRequestId: to, to });
    });
    yield* change("machine");
    assert.isNotNull(yield* service.applySwitch(threadId));
    yield* service.wantOwnSandbox(threadId, false);
    yield* change("sandbox");
    assert.equal(yield* endsAndGoesOn("box 3"), "box 4");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a thread that made its sandbox apart later too, until it joins a shared one", () =>
  Effect.gen(function* () {
    const { service, start, state } = yield* roomy;
    assert.equal(yield* start(thirdId), "box 1");
    const shared = state.targets.find(({ name }) => name === "box 1")!;
    const bindTo = Effect.fnUntraced(function* (target: ComputeSandboxTarget) {
      const { revision: expectedRevision } = yield* service.binding(owner, { threadId });
      const clientRequestId = `into ${target.name}`;
      const source = { kind: "revision", commit: "a".repeat(40) } as const;
      const to = { threadId, expectedRevision, clientRequestId, target: ref(target), source };
      yield* service.bind(owner, to);
    });
    const end = Effect.fnUntraced(function* (name: string) {
      state.targets = state.targets.filter((row) => row.name !== name);
      yield* service.list(owner, { threadId });
    });
    const input = { ...create, maxCostMicros: 100, ttlSeconds: 4 * 3600 };
    yield* bindTo(yield* service.create(owner, input));
    yield* end("box 2");
    assert.equal(yield* start(threadId), "box 3");
    yield* end("box 3");
    yield* bindTo(shared);
    yield* end("box 1");
    assert.equal(yield* start(threadId), "box 4");
    assert.equal(yield* start(thirdId), "box 4");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["comes back", "stays away", "had no room"] as const)(
  "has a thread that starts right after a restart wait for a shared sandbox: one that %s",
  (how) =>
    Effect.gen(function* () {
      const { start, state, store, ports, calls } = yield* roomy;
      yield* start(threadId);
      if (how === "had no room") {
        state.inTurn = true;
        yield* start(thirdId);
      }
      const running = state.targets;
      yield* TestClock.adjust("1 second");
      const connecting = { channelReady: false, connection: "connecting", sample: null } as const;
      state.targets = running.map((row) => ({ ...row, ...connecting, lastPingAtMs: null }));
      yield* store.transaction(recoverPreparations(store));
      const before = yield* Clock.currentTimeMillis;
      let createdAt = before;
      const { whileCreating } = state;
      state.whileCreating = Effect.gen(function* () {
        yield* whileCreating;
        createdAt = yield* Clock.currentTimeMillis;
        const read = { sampledAtMs: createdAt, receivedAtMs: createdAt };
        state.createdSample = { ...state.createdSample, ...read };
      });
      calls.length = 0;
      const next = yield* Effect.forkChild(
        makeController(ports).startSandbox({
          threadId: fourthId,
          source: { commit: "a".repeat(40) },
          onProgress: () => Effect.void,
        }),
      );
      if (how === "comes back") {
        // It looks again every second.
        yield* eventually(Effect.sync(() => calls.includes("inventory")));
        yield* TestClock.adjust("5 seconds");
        assert.isUndefined(next.pollUnsafe());
        const at = yield* Clock.currentTimeMillis;
        state.targets = running.map(
          answeringAt(at, { ...state.createdSample, sampledAtMs: at, receivedAtMs: at }),
        );
      }
      if (how !== "had no room")
        yield* eventually(Effect.sync(() => next.pollUnsafe() !== undefined));
      const { targetName } = yield* Fiber.join(next);
      const made = calls.filter((call) => call === "create").length;
      assert.deepEqual([targetName, made], how === "comes back" ? ["box 1", 0] : ["box 2", 1]);
      const waited = (createdAt - before) / 1000;
      if (how === "stays away") assert.isTrue(waited >= 30 && waited < 60, `${waited} seconds`);
      if (how === "had no room") assert.equal(waited, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["fails", "hangs"] as const)(
  "makes a sandbox for a thread whose start in a shared one %s, which stays",
  (how) =>
    Effect.gen(function* () {
      const { service, start, state, calls } = yield* roomy;
      yield* start(threadId);
      if (how === "fails") state.fail = true;
      const hanging = yield* Deferred.make<void>();
      if (how === "hangs")
        state.whilePreparing = Effect.andThen(Deferred.succeed(hanging, undefined), Effect.never);
      state.whileCreating = Effect.sync(() => {
        state.fail = false;
        state.whilePreparing = Effect.void;
        state.createdName = "own";
      });
      const third = yield* Effect.forkChild(start(thirdId));
      if (how === "hangs") {
        yield* eventually(Deferred.isDone(hanging));
        yield* TestClock.adjust("5 minutes");
      }
      assert.equal(yield* Fiber.join(third), "own");
      assert.notInclude(calls, "stop");
      const { connection, sharedWith } = yield* service.binding(owner, { threadId });
      assert.notEqual(connection, "stopped");
      assert.isUndefined(sharedWith);
    }).pipe(Effect.provide(layer)),
);

it.effect("waits for a slow copy, and leaves nothing of one that stops moving", () =>
  Effect.gen(function* () {
    const made = yield* roomy;
    const { start, state, requests } = made;
    yield* start(threadId);
    let read = 0;
    state.copying = (access) =>
      Effect.sleep("4 minutes").pipe(
        Effect.andThen(access.request({ kind: "commits", start: "a".repeat(40), tip: null })),
        Effect.tap(() => Effect.sync(() => void read++)),
        Effect.repeat({ times: 2 }),
        Effect.orDie,
        Effect.andThen(Effect.never),
      );
    yield* overTime(
      made,
      Effect.fnUntraced(function* (service, pass) {
        const third = yield* service
          .startSandbox({
            threadId: thirdId,
            source: { commit: "a".repeat(40) },
            onProgress: () => Effect.void,
          })
          .pipe(Effect.forkChild);
        yield* pass(16);
        assert.equal(read, 3);
        assert.isUndefined(third.pollUnsafe());
        state.copying = null;
        yield* pass(3);
        assert.equal((yield* Fiber.join(third)).targetName, "box 2");
        const copied = requests.find(
          ({ command, context }) => command.kind === "commits" && context.threadId === thirdId,
        )!;
        const emptied = requests.filter(({ command }) => command.kind === "empty");
        assert.deepEqual(
          emptied.map(({ command, target, context }) => [command, target, context.workspaceId]),
          [[{ kind: "empty", saved: null }, copied.target, copied.context.workspaceId]],
        );
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves a sandbox to a thread on its way there, until a person stops it", () =>
  Effect.gen(function* () {
    const { service, start, calls } = yield* roomy;
    yield* start(threadId);
    const { binding, revision } = yield* service.binding(owner, { threadId });
    const stop = { threadId, target: ref(binding!.target), clientRequestId: "stop" };
    const inside = { code: "busy", reason: "workspace" } as const;
    assert.deepInclude(yield* Effect.flip(service.stop(owner, stop)), inside);
    assert.include(refusal("stop_compute", inside).message, "stops the sandbox by itself");
    yield* service.unbind(admin, { threadId, bindingRevision: revision, clientRequestId: "leave" });
    let asked = false;
    const { targetName } = yield* service.startSandbox({
      threadId: thirdId,
      source: { commit: "a".repeat(40) },
      onProgress: Effect.fnUntraced(function* () {
        if (asked) return;
        asked = true;
        assert.equal((yield* Effect.flip(service.stop(owner, stop))).code, "busy");
        assert.notInclude(calls, "stop");
        yield* service.stop(admin, stop);
      }, Effect.orDie),
    });
    assert.include(calls, "stop");
    assert.equal(targetName, "box 2");
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "over",
  "saved by a person meanwhile",
  "partly saved",
  "with a file that now holds a saved value",
  "with a file no snapshot has",
  "changed at the last moment",
  "waiting",
  "called back",
  "a side chat",
] as const)(
  "deletes a task's files from its parent's sandbox only once it is over and all is saved: %s",
  (how) =>
    Effect.gen(function* () {
      const { ports, service, start, state, store, requests } = yield* roomy;
      const childOf = (id: ThreadId, parentThreadId: ThreadId) =>
        store.delegations.insert({
          threadId: id,
          parentThreadId,
          runtimeMode: "full-access",
          interactionMode: "default",
          inheritedGrantIds: [ComputeGrantId.make(`setting:${docker.adapterId}`)],
          createdAtMs: now,
        });
      // Room for the parent and two tasks.
      const size = mapResources((key) => 2 * state.createdSample.total[key]);
      state.createdSample = { ...state.createdSample, total: size, available: size };
      yield* start(threadId);
      yield* childOf(otherId, threadId);
      yield* start(otherId);
      const status = service.binding(other, { threadId: otherId });
      const { binding, revision, sharedWith } = yield* status;
      assert.deepEqual(sharedWith, [threadId]);
      const { target } = binding!;
      const run = runOf(otherId, { endedAtMs: now + 60_000, outcome: "succeeded" });
      yield* store.runs.insert({ ...run, target });
      if (how === "over") {
        state.tasks.set(thirdId, threadId);
        yield* childOf(thirdId, threadId);
        yield* start(thirdId);
        yield* store.runs.insert({
          ...run,
          threadId: thirdId,
          attemptId: RunAttemptId.make("third"),
          target,
        });
      }
      if (how === "a side chat") state.sideChat = otherId;
      if (how === "partly saved") state.refsLeft = 1;
      const lastDigest = Effect.map(status, (seen) => seen.binding?.snapshotDigest);
      let good: string | null | undefined;
      if (how === "with a file that now holds a saved value") {
        state.file = "key.txt";
        const turn = { threadId: otherId, bindingRevision: revision, clientRequestId: "turn:1" };
        yield* service.capture({ kind: "t3", threadId: otherId }, turn);
        good = yield* lastDigest;
        state.leftOut = [{ root: 0, path: "key.txt", reason: "name", savedValue: "KEY" }];
      }
      // Its own subagent, which works on the machine.
      if (how === "waiting") {
        yield* childOf(fourthId, otherId);
        yield* store.runs.insert({
          ...runOf(fourthId),
          attemptId: RunAttemptId.make("below"),
        });
      }
      const send = (clientRequestId: string) =>
        service.dispatch(other, {
          threadId: otherId,
          bindingRevision: revision,
          clientRequestId,
          operation: { kind: "exec", cwd: ".", command: "true", detached: true },
        });
      if (how === "with a file no snapshot has" || how === "changed at the last moment")
        state.whenEmptying = (check) =>
          how === "with a file no snapshot has"
            ? Effect.fail(failure("unsupported_surface", "workspace"))
            : check
              ? Effect.void
              : Effect.fail(failure("snapshot_mismatch", "workspace"));
      let saves = 0;
      const landed = yield* Deferred.make<void>();
      const person = yield* Deferred.make<Fiber.Fiber<ComputeCaptureResult, ComputeFailure>>();
      yield* emptying(ports, (actor, input) => {
        saves++;
        // Its parent sends it a message during the save.
        const before = how === "called back" ? send("late") : Effect.void;
        const saved = Effect.andThen(before, service.capture(actor, input));
        if (how !== "saved by a person meanwhile") return saved;
        // Theirs begins before the folder is given up, and finds it empty.
        const theirs = Effect.suspend(() => {
          state.whileSaving = Deferred.await(landed);
          state.leftOut = [{ root: 0, path: "gone", reason: "size" }];
          return service.capture(admin, { ...input, clientRequestId: "person" });
        });
        return Effect.tap(saved, () =>
          theirs.pipe(
            Effect.forkDetach({ startImmediately: true }),
            Effect.flatMap((fiber) => Deferred.succeed(person, fiber)),
          ),
        );
      }).emptyUnused.pipe(Effect.forkScoped);
      const emptied = () =>
        requests.flatMap(({ command, context }) =>
          command.kind === "empty" && !command.check
            ? [[context.threadId, context.workspaceId]]
            : [],
        );
      const pass = Effect.fnUntraced(function* (minutes: number) {
        for (let step = 0; step < minutes * 6; step++) {
          const time = yield* Clock.currentTimeMillis;
          const seen = { ...state.createdSample, sampledAtMs: time, receivedAtMs: time };
          state.targets = state.targets.map(answeringAt(time, seen));
          yield* service.list(owner, { threadId });
          yield* TestClock.adjust("10 seconds");
        }
      });
      yield* pass(5);
      assert.deepEqual(emptied(), []);
      yield* pass(3);
      if (how === "changed at the last moment") {
        assert.lengthOf(emptied(), 1);
        const stayed = yield* status;
        assert.deepInclude(stayed.binding, { target, workspaceId: binding!.workspaceId });
        assert.notProperty(stayed.binding, "emptiedAtMs");
        return;
      }
      if (how !== "over" && how !== "saved by a person meanwhile") {
        assert.deepEqual(emptied(), []);
        assert.notEqual((yield* status).connection, "stopped");
        if (how === "waiting" || how === "called back" || how === "a side chat") return;
        if (good) return assert.equal(yield* lastDigest, good);
        // Another save can't take more until the task changes something.
        yield* pass(4);
        assert.equal(saves, 1);
        yield* send("more");
        for (const { value } of yield* store.jobs.forThread(otherId))
          yield* recordStatus(store, value.jobId, { state: "exited", exit: terminated });
        yield* pass(4);
        assert.equal(saves, 2);
        return;
      }
      assert.deepEqual(emptied()[0], [otherId, binding!.workspaceId]);
      assert.lengthOf(emptied(), how === "over" ? 2 : 1);
      if (how === "saved by a person meanwhile") {
        yield* Deferred.succeed(landed, undefined);
        const { code } = yield* Effect.flip(Fiber.join(yield* Deferred.await(person)));
        assert.equal(code, "stale_binding");
        state.whileSaving = Effect.void;
      }
      const over = yield* status;
      // An older server finds no sandbox there either.
      assert.isNull(yield* store.targets.get(over.binding!.target.targetId));
      assert.deepInclude(over, { connection: "stopped", continues: true });
      assert.notProperty(over, "changedSinceSave");
      assert.notProperty(over, "sharedWith");
      const digest = over.binding!.snapshotDigest!;
      yield* service.snapshot(other, { threadId: otherId, digest, offset: 0, limit: 1 });
      assert.notProperty(yield* service.binding(owner, { threadId }), "sharedWith");
      // Its next message goes on from the save, here in the same sandbox.
      const { snapshotDigest } = over.binding!;
      assert.isString(snapshotDigest);
      assert.equal(yield* start(otherId), "box 1");
      const again = yield* status;
      assert.deepInclude(again.binding, { state: "bound", target, snapshotDigest });
      assert.notEqual(again.connection, "stopped");
      assert.notEqual(again.binding?.workspaceId, binding!.workspaceId);
      assert.deepInclude(again.continued, { cleared: true });
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("has threads that start together make no more sandboxes than they need", () =>
  Effect.gen(function* () {
    const { start, state, calls } = yield* roomy;
    const made = () => calls.filter((call) => call === "create").length;
    const creating = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<void>();
    const { whileCreating } = state;
    state.whileCreating = Deferred.succeed(creating, undefined).pipe(
      Effect.andThen(Deferred.await(answer)),
      Effect.andThen(whileCreating),
    );
    const first = yield* Effect.forkChild(start(threadId));
    yield* Deferred.await(creating);
    const given = yield* Effect.forkChild(start(thirdId));
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(given);
    const next = yield* Effect.forkChild(start(fourthId));
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(answer, undefined);
    assert.equal(yield* Fiber.join(next), "box 1");
    assert.equal(yield* Fiber.join(first), "box 1");

    // One waits here until its time is up, and joins the sandbox that another makes meanwhile.
    const hanging = yield* Deferred.make<void>();
    state.whilePreparing = Effect.andThen(Deferred.succeed(hanging, undefined), Effect.never);
    const late = yield* Effect.forkChild(start(ThreadId.make("late")));
    yield* eventually(Deferred.isDone(hanging));
    state.whilePreparing = Effect.void;
    state.inTurn = true;
    yield* TestClock.adjust("290 seconds");
    const at = yield* Clock.currentTimeMillis;
    state.createdSample = { ...state.createdSample, sampledAtMs: at, receivedAtMs: at };
    assert.equal(yield* start(ThreadId.make("sixth")), "box 2");
    yield* TestClock.adjust("10 seconds");
    assert.equal(yield* Fiber.join(late), "box 2");
    assert.equal(made(), 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("stops a start without waiting for its create, whose sandbox is then ended", () =>
  Effect.gen(function* () {
    const { service, start, state, calls } = yield* bySetting();
    const creating = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<void>();
    state.whileCreating = Deferred.succeed(creating, undefined).pipe(
      Effect.andThen(Deferred.await(answer)),
    );
    const first = yield* Effect.forkChild(start);
    yield* Deferred.await(creating);
    yield* Fiber.interrupt(first);
    assert.deepEqual(calls, ["create"]);
    state.whileCreating = Effect.sync(() => {
      state.createdName = "second";
    });
    const second = yield* Effect.forkChild(start);
    yield* Deferred.succeed(answer, undefined);
    assert.equal((yield* Fiber.join(second)).targetName, "second");
    const stops = () => calls.filter((call) => call === "stop").length;
    assert.equal(stops(), 1);
    // The thread may no longer stop it, but T3 still ends what it made.
    state.runtimeMode = "auto-accept-edits";
    yield* service.dropSandbox(threadId);
    yield* eventually(Effect.sync(() => stops() === 2));
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves a sandbox that has ended when the thread goes on here", () =>
  Effect.gen(function* () {
    const { service, start, state } = yield* bySetting();
    yield* start;
    state.targets = [];
    yield* service.list(owner, { threadId });
    yield* service.dropSandbox(threadId);
    assert.isNull((yield* service.binding(owner, { threadId })).binding);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["saved", "brought", "unsaved"] as const)(
  "goes on by itself in a new sandbox, its files %s before the first one ended",
  (files) =>
    Effect.gen(function* () {
      const { service, start, state, store } = yield* bySetting();
      yield* start;
      const { revision: bindingRevision, binding } = yield* service.binding(owner, { threadId });
      const bound = { threadId, bindingRevision };
      const read = service.binding(owner, { threadId });
      yield* TestClock.adjust(1000);
      if (files === "saved") {
        yield* service.capture(owner, { ...bound, clientRequestId: "a" });
        yield* TestClock.adjust(1000);
        // Nothing new, so the first snapshot stays. Its files were complete a second longer.
        yield* service.capture(owner, { ...bound, clientRequestId: "b" });
        assert.equal((yield* read).savedAtMs, now + 2000);
        assert.notProperty(yield* read, "changedSinceSave");
      }
      if (files === "brought") yield* service.bringCommits(owner, { ...bound, push: false });
      const run = (startedAtMs: number, endedAtMs: number) => {
        const id = RunAttemptId.make(`attempt ${startedAtMs}`);
        const times = { attemptId: id, startedAtMs, endedAtMs, outcome: "succeeded" as const };
        return store.runs.insert({ ...runOf(threadId), ...times, target: binding!.target });
      };
      yield* run(now, now + 5000);
      yield* service.bind(admin, { ...bind, threadId: thirdId, target: binding!.target });
      state.targets = [];
      yield* service.list(owner, { threadId });
      const over = yield* read;
      assert.deepInclude(over, { ended: { reason: "gone" }, continues: true });
      // Whoever put a second thread there, it goes on the same way.
      assert.isTrue((yield* service.binding(admin, { threadId: thirdId })).continues);
      assert.isTrue(over.changedSinceSave);

      const row = (yield* store.budget.get(1))!;
      const policy = { ...row.value.policy, endsAtMs: now + 10_000 };
      yield* store.budget.replace({ ...row.value, policy }, row.version);
      const stuck = yield* read;
      assert.equal(stuck.cannotContinue?.reason, "limits_ended");
      assert.notProperty(stuck, "continues");
      yield* store.budget.replace(row.value, row.version + 1);

      state.createdName = "next";
      const next = yield* service.startSandbox({
        threadId,
        source: null,
        onProgress: () => Effect.void,
      });
      assert.deepInclude(next, {
        targetName: "next",
        ...(files === "saved"
          ? { restoredAtMs: now + 2000 }
          : { startedFrom: files === "brought" ? "branch" : "start" }),
      });
      const { binding: moved } = yield* read;
      const workspace = yield* store.workspaces.get(moved!.workspaceId);
      if (files !== "saved")
        assert.equal(workspace?.value.startCommit, (files === "brought" ? "b" : "a").repeat(40));
      const news = Effect.map(service.session(owner, { threadId }), (session) =>
        session ? newsText(session) : null,
      );
      assert.include(yield* news, files === "saved" ? "1970" : "None of its files were saved");
      assert.property(yield* read, "continued");
      yield* TestClock.adjust(1000);
      const startedAtMs = yield* Clock.currentTimeMillis;
      yield* run(startedAtMs, startedAtMs);
      assert.equal(yield* news, "");
      assert.notProperty(yield* read, "continued");

      // It is lost long before its time, so its time can't be the reason.
      state.targets = state.targets.map((row) => ({ ...row, expiresAtMs: now + 1_800_000 }));
      yield* service.list(owner, { threadId });
      state.targets = [];
      yield* service.list(owner, { threadId });
      assert.deepEqual((yield* read).ended, { reason: "gone", again: true });
      yield* TestClock.adjust("1 hour");
      assert.deepEqual((yield* read).ended, { reason: "gone" });
    }).pipe(Effect.provide(layer)),
);

/** `movable`, saved, with a server that runs. Its sandbox then no longer answers. */
const silenced = Effect.gen(function* () {
  const made = yield* movable;
  const { service, ports, store, state, binding, send } = made;
  const { revision: bindingRevision } = binding;
  const times = { startedAtMs: now - 2, endedAtMs: now - 1, outcome: "succeeded" as const };
  yield* store.runs.insert({ ...runOf(threadId), ...times, target: binding.target });
  yield* send("server");
  const [job] = yield* store.jobs.forThread(threadId);
  yield* service.capture(owner, { threadId, bindingRevision, clientRequestId: "save" });
  const answering = state.targets;
  /** What T3's next look at its sandboxes finds. */
  const find = Effect.fnUntraced(function* (what: Partial<ComputeSandboxTarget> | "answers") {
    const at = yield* Clock.currentTimeMillis;
    state.targets = answering.map(
      what === "answers"
        ? answeringAt(at, { ...sample, sampledAtMs: at, receivedAtMs: at })
        : (row) => ({ ...row, channelReady: false, sample: null, ...what }),
    );
    yield* service.list(owner, { threadId });
    yield* reconcile(ports);
  });
  yield* find({ connection: "unreachable" });
  const shown: ComputeSandboxStart[] = [];
  const goOn = service.startSandbox({
    threadId,
    source: null,
    onProgress: (_stage, start) => Effect.sync(() => void shown.push(start)),
  });
  return { ...made, jobId: job!.value.jobId, find, shown, goOn };
});

it.effect("goes on in another sandbox once T3 gave up one that stays silent", () =>
  Effect.gen(function* () {
    const made = yield* silenced;
    const { service, store, state, status, binding, jobId, old, next, find, shown, goOn } = made;
    // A person's command from before the thread came there. The agent isn't told of it as its own.
    const own = (yield* store.jobs.get(jobId))!.value;
    const sent = (yield* store.operations.get(own.operationId))!.value;
    const operationId = ComputeOperationId.make("person");
    const person = { ...own, jobId: ComputeJobId.make("person"), operationId };
    yield* store.operations.insert({
      ...sent,
      operationId,
      clientRequestId: ComputeClientRequestId.make("person"),
      jobId: person.jobId,
      byUser: true,
    });
    yield* store.jobs.insert(person);
    // Someone asked for a stop once, whose answer was lost. The sandbox ran on.
    const { jobId: _jobId, ...stop } = sent;
    yield* store.operations.insert({
      ...stop,
      verb: "stop",
      operationId: ComputeOperationId.make("old stop"),
      clientRequestId: ComputeClientRequestId.make("old stop"),
      state: "unknown",
      updatedAtMs: now - 5 * 60_000,
    });
    const cutOff = (confirmedAtMs: number) =>
      service
        .elsewhereCutOff({
          ...person,
          state: "failed",
          exit: { kind: "terminated", confirmedAtMs, exitCode: null, signal: "SIGKILL" },
        })
        .pipe(Effect.map(({ reason }) => reason));
    assert.equal(yield* cutOff(person.expiresAtMs - 1), "generation");
    assert.equal(yield* cutOff(person.expiresAtMs), "expired");
    assert.isTrue((yield* status).continuesIfSilent);
    const going = yield* Effect.forkChild(goOn);
    yield* TestClock.adjust("4 minutes");
    assert.deepEqual(shown, [{ silent: true }]);
    assert.isUndefined(yield* next);

    yield* find({ connection: "lost", silentSinceMs: now });
    assert.deepInclude(yield* status, {
      connection: "stopped",
      ended: { reason: "gone", silentSinceMs: now },
      continues: true,
    });
    yield* TestClock.adjust("10 seconds");
    assert.deepInclude(yield* Fiber.join(going), {
      targetName: "next",
      restoredAtMs: now,
      silent: true,
      stillRuns: 1,
    });
    const session = (yield* service.session(owner, { threadId }))!;
    assert.notProperty(session, "endedJobs");
    assert.include(newsText(session), `may go on in the old sandbox: service ${jobId}`);
    assert.equal(yield* cutOff(person.expiresAtMs - 1), "channel");

    // It has newer files, so it isn't stopped. What pays for it counts until its time is up.
    assert.equal(yield* old, "running");
    const [hold] = yield* store.holds.forTarget(binding.target.targetId);
    assert.notEqual(hold?.value.state, "released");
    state.targets = state.targets.map((row) =>
      row.targetId === binding.target.targetId ? { ...row, connection: "ready" } : row,
    );
    yield* service.list(owner, { threadId });
    assert.equal((yield* status).binding?.target.targetId, "next");

    // A provider with a bad hour loses some and leaves others silent, so both kinds count.
    state.targets = state.targets.map((row) => ({ ...row, expiresAtMs: now + 1_800_000 }));
    yield* service.list(owner, { threadId });
    state.targets = [];
    yield* service.list(owner, { threadId });
    assert.deepEqual((yield* status).ended, { reason: "gone", again: true });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["a person writes", "20 minutes"],
  ["the hour is over", "59 minutes"],
] as const)("waits after the second lost sandbox in a row until %s", ([until, waits]) =>
  Effect.gen(function* () {
    const { service, ports, store, state, status, find, goOn } = yield* silenced;
    yield* find({ connection: "lost", silentSinceMs: now });
    yield* goOn;
    const silence = Effect.fnUntraced(function* (what: Partial<ComputeSandboxTarget>) {
      state.targets = state.targets.map((row) =>
        row.name === "next" ? { ...row, channelReady: false, sample: null, ...what } : row,
      );
      yield* service.list(owner, { threadId });
      yield* reconcile(ports);
    });
    yield* silence({ connection: "unreachable" });
    assert.deepInclude(yield* status, { continuesIfSilent: true, againIfSilent: true });
    const later = now + 60 * 60_000;
    yield* silence({ connection: "lost", silentSinceMs: later });
    assert.deepEqual((yield* status).ended, { reason: "gone", silentSinceMs: later });
    yield* silence({ connection: "lost", silentSinceMs: later - 1 });
    assert.deepInclude(yield* status, {
      ended: { reason: "gone", silentSinceMs: later - 1, again: true },
      continues: true,
    });

    state.createdName = "third";
    yield* silence({ connection: "lost", silentSinceMs: now });
    // One that has ended since was still lost.
    if (until === "the hour is over") {
      state.targets = [];
      yield* service.list(owner, { threadId });
    }
    const pick = Effect.fnUntraced(function* (pickedAdapterId: ComputeAdapterId) {
      const { version, value } = (yield* store.bindings.get(threadId))!;
      yield* store.bindings.replace({ ...value, pickedAdapterId }, version);
    });
    yield* pick(docker.adapterId);
    const shown: ComputeSandboxStart[] = [];
    let written = false;
    const going = yield* service
      .startSandbox({
        threadId,
        source: null,
        personWaits: Effect.sync(() => written),
        onProgress: (_, sandbox) => Effect.sync(() => void shown.push(sandbox)),
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(waits);
    assert.deepEqual(shown, [{ silentAgain: true }]);
    if (until === "a person writes") {
      yield* pick(boat.adapterId);
      written = true;
    }
    yield* TestClock.adjust("1 minute");
    assert.deepInclude(yield* Fiber.join(going), {
      targetName: "third",
      provider: written ? "boat" : "sbx",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("doesn't count a sandbox as lost when a person moves the thread out of it", () =>
  Effect.gen(function* () {
    const { service, store, state, grant, status } = yield* silenced;
    state.targets = [...state.targets, boat];
    const operations = ["bind", "replace"] as const;
    yield* store.grants.insert(
      grant("boat", { kind: "sandbox", target: ref(boat), operations: [...operations], roots }),
    );
    yield* service.list(owner, { threadId });
    const { revision: bindingRevision, binding } = yield* status;
    const { continued } = yield* service.replace(admin, {
      threadId,
      bindingRevision,
      clientRequestId: "leave",
      target: ref(boat),
      snapshotDigest: binding!.snapshotDigest!,
      acceptRecoveryGap: true,
    });
    assert.property(continued, "silent");
    assert.notProperty(continued, "lost");
  }).pipe(Effect.provide(layer)),
);

it.effect("stays in a silent sandbox that answers again", () =>
  Effect.gen(function* () {
    const { status, binding, next, find, goOn } = yield* silenced;
    const going = yield* Effect.forkChild(goOn);
    yield* TestClock.adjust("4 minutes");
    yield* find("answers");
    yield* TestClock.adjust("10 seconds");
    assert.notProperty(yield* Fiber.join(going), "silent");
    assert.equal((yield* status).binding?.target.targetId, binding.target.targetId);
    assert.isUndefined(yield* next);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { shares: true, next: ["box 2", "box 2", "box 2"] },
  { shares: false, next: ["box 2", "box 3", "box 4"] },
])("has threads leave a silent sandbox together, and share the next one: $shares", (each) =>
  Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.sync(() => void (SHARING.on = true)));
    const { service, ports, start, state, calls } = yield* roomy;
    const { total } = state.createdSample!;
    const large = mapResources((key) => 2 * total[key]);
    state.createdSample = { ...state.createdSample!, total: large, available: large };
    const together = [threadId, thirdId, fourthId];
    const startAll = Effect.forEach(together, start, { concurrency: "unbounded" });
    assert.deepEqual(yield* startAll, ["box 1", "box 1", "box 1"]);
    const find = Effect.fnUntraced(function* (what: Partial<ComputeSandboxTarget>) {
      state.targets = state.targets.map((row) => ({
        ...row,
        channelReady: false,
        sample: null,
        ...what,
      }));
      yield* service.list(owner, { threadId });
      yield* reconcile(ports);
    });
    SHARING.on = each.shares;
    state.sizedAsAsked = !each.shares;
    yield* find({ connection: "unreachable" });
    const going = yield* Effect.forkChild(startAll);
    yield* TestClock.adjust("1 minute");
    const at = yield* Clock.currentTimeMillis;
    state.createdSample = { ...state.createdSample, sampledAtMs: at, receivedAtMs: at };
    yield* find({ connection: "lost", silentSinceMs: now });
    yield* TestClock.adjust("10 seconds");
    assert.sameMembers([...(yield* Fiber.join(going))], each.next);
    assert.equal(calls.filter((call) => call === "create").length, 1 + new Set(each.next).size);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("neither stops a sandbox that was given up nor gives it more time", () =>
  Effect.gen(function* () {
    const made = yield* silenced;
    const { state, binding, old, store, goOn } = made;
    yield* made.find({ connection: "lost", silentSinceMs: now });
    yield* goOn;
    const { expiresAtMs } = (yield* store.targets.get(binding.target.targetId))!.value;
    const lost = state.targets;
    yield* overTime(
      made,
      Effect.fnUntraced(function* (_service, pass) {
        yield* pass(Math.floor((expiresAtMs! - now) / 60_000) - 2);
        assert.equal(yield* old, "running");
        const row = (yield* store.targets.get(binding.target.targetId))!.value;
        assert.equal(row.expiresAtMs, lost[0]!.expiresAtMs);
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("replaces a sandbox that a person made only when they ask for it", () =>
  Effect.gen(function* () {
    const { service, state, store, grant } = yield* bySetting();
    yield* store.grants.insert(
      grant(docker.targetId, {
        kind: "sandbox",
        target: ref(docker),
        operations: ["bind", "capture", "replace"],
        roots,
      }),
    );
    state.targets = [docker];
    yield* service.list(admin, { threadId });
    const { revision: bindingRevision } = yield* service.bind(admin, bind);
    yield* service.capture(admin, { threadId, bindingRevision, clientRequestId: "save" });
    const input = { threadId, bindingRevision, to: "sandbox" as const };
    const ask = service.switchTo(admin, { ...input, clientRequestId: "again" });
    assert.equal((yield* ask.pipe(Effect.flip)).code, "invalid_request");

    const status = service.binding(admin, { threadId });
    state.targets = [{ ...docker, channelReady: false, connection: "unreachable" }];
    yield* service.list(admin, { threadId });
    assert.notProperty(yield* status, "continuesIfSilent");
    state.targets = [];
    yield* service.list(admin, { threadId });
    const ended = yield* status;
    assert.equal(ended.connection, "stopped");
    assert.notProperty(ended, "continues");
    const agent = service.switchTo(owner, { ...input, clientRequestId: "agent" });
    assert.equal((yield* agent.pipe(Effect.flip)).code, "invalid_request");

    yield* ask;
    assert.isTrue((yield* status).continues);
    state.createdName = "next";
    const next = yield* service.startSandbox({
      threadId,
      source: null,
      onProgress: () => Effect.void,
    });
    assert.deepInclude(next, { targetName: "next", restoredAtMs: now });
    assert.notProperty(yield* status, "switching");
  }).pipe(Effect.provide(layer)),
);

const eventually = Effect.fnUntraced(function* <E>(check: Effect.Effect<boolean, E>) {
  for (let second = 0; second < 100; second++) {
    if (yield* check) return;
    yield* TestClock.adjust("1 second");
  }
  assert.fail("it never happened");
});

/** A thread in a Docker sandbox that may move to a new one of either provider. */
const movable = Effect.gen(function* () {
  const made = yield* bySetting();
  const { service, start, state, store } = made;
  yield* service.setBudget(admin, {
    ...nextBudget,
    policy: {
      ...nextBudget.policy,
      capMicros: 10,
      endsAtMs: now + 7_200_000,
      maxTtlSeconds: 3000,
      quota: { cpuMillicores: 8000, memoryBytes: 16 * GIB, diskBytes: 100 * GIB },
      rates: [docker, boat].map(({ adapterId }) => ({ ...budget.policy.rates[0]!, adapterId })),
      createWithoutAsking: [docker.adapterId, boat.adapterId],
    },
  });
  yield* start;
  state.createdName = "next";
  state.stops = true;
  const { binding, revision: bindingRevision } = yield* service.binding(owner, { threadId });
  const statusOf = (id: string) =>
    Effect.map(store.targets.get(ComputeTargetId.make(id)), (row) => row?.value.status);
  return {
    ...made,
    binding: binding!,
    status: service.binding(owner, { threadId }),
    old: statusOf("created"),
    next: statusOf("next"),
    ask: (clientRequestId = "move", withoutFiles?: ComputeLeftOut) =>
      service.move(admin, {
        threadId,
        bindingRevision,
        clientRequestId,
        to: { kind: "new", adapterId: boat.adapterId },
        ...(withoutFiles && { withoutFiles }),
      }),
    takeBack: service.move(admin, {
      threadId,
      bindingRevision,
      clientRequestId: "back",
      to: null,
    }),
    send: (clientRequestId: string) =>
      service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId,
        operation: { kind: "service", cwd: "/src", command: "serve", port: 3000 },
      }),
  };
});

it.effect("moves a thread after its turn, with what it did meanwhile, and stops the old one", () =>
  Effect.gen(function* () {
    const { service, state, store, binding, status, old, next, ask, send } = yield* movable;
    const context = (yield* service.session(owner, { threadId }))!;
    const attempt = { id: RunAttemptId.make("first"), runId: RunId.make("first") };
    yield* admitRun(store, { ...admission, attempt, binding, context, startedAtMs: now });
    const running = { ...attempt, status: "running" as const, completedAt: null };
    yield* recordAttempt(store, running, yield* DateTime.now);
    yield* TestClock.adjust("1 second");
    yield* send("server");
    yield* ask();
    yield* TestClock.adjust("10 seconds");
    assert.deepInclude((yield* status).move, { stage: "waiting" });
    assert.isUndefined(yield* next);

    const restoring = yield* Deferred.make<void>();
    const restored = yield* Deferred.make<void>();
    state.whileRestoring = Deferred.succeed(restoring, undefined).pipe(
      Effect.andThen(Deferred.await(restored)),
    );
    let saves = 0;
    // The first save is before the new sandbox is made, while a command still writes. The second is
    // the last, but for this.
    state.whileSaving = Effect.suspend(() => {
      if (++saves === 1) return Effect.fail(failure("busy", "workspace"));
      return saves === 2
        ? send("during the last save").pipe(
            Effect.orDie,
            // From then on the thread itself may only read.
            Effect.andThen(Effect.sync(() => (state.runtimeMode = "approval-required"))),
          )
        : Effect.void;
    });
    const over = { ...attempt, status: "completed" as const, completedAt: null };
    yield* recordAttempt(store, over, yield* DateTime.now);
    yield* eventually(Deferred.isDone(restoring));
    assert.equal(saves, 4);
    assert.equal(yield* next, "running");
    const message = yield* Effect.forkChild(service.settled(threadId));
    yield* TestClock.adjust("5 seconds");
    assert.isUndefined(message.pollUnsafe());
    assert.equal(yield* old, "running");
    yield* Deferred.succeed(restored, undefined);
    yield* eventually(Effect.map(old, (state) => state === "stopping"));
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(message);

    const moved = yield* status;
    assert.deepInclude(moved.binding, { state: "bound", provider: "boat" });
    assert.notProperty(moved, "move");
    const news = newsText((yield* service.session(owner, { threadId }))!);
    assert.include(news, "moved this thread to another sandbox: next (boat");
    assert.lengthOf(news.match(/- service/g) ?? [], 2);
    // A person's stop saves it first, also in that mode.
    const { target } = moved.binding!;
    saves = 0;
    yield* service.stopSandbox(admin, { clientRequestId: "stop", target });
    assert.equal(yield* next, "stopping");
    assert.equal(saves, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("moves a thread without ending what its fork runs in the same folder", () =>
  Effect.gen(function* () {
    const { store, status, binding, old, ask, send } = yield* movable;
    const forkId = ThreadId.make("fork");
    const fork = { ...binding, threadId: forkId };
    yield* store.bindings.insert({ threadId: forkId, revision: binding.revision, binding: fork });
    yield* send("server");
    const [own] = yield* store.jobs.forThread(threadId);
    const jobId = ComputeJobId.make("fork's server");
    const operationId = ComputeOperationId.make(jobId);
    yield* store.jobs.insert({ ...own!.value, jobId, operationId, threadId: forkId });

    yield* ask();
    yield* eventually(Effect.map(status, ({ binding }) => binding?.provider === "boat"));
    assert.equal((yield* store.jobs.get(own!.value.jobId))?.value.state, "failed");
    assert.equal((yield* store.jobs.get(jobId))?.value.state, "running");
    assert.equal(yield* old, "running");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["moved", "switched to the machine", "returned"] as const)(
  "deletes what a thread leaves in a sandbox that another one keeps, unless it returned: %s",
  (how) =>
    Effect.gen(function* () {
      const made = yield* movable;
      const { store, status, binding, old, requests } = made;
      const workspaceId = ComputeWorkspaceId.make("another's");
      const others = { ...binding, threadId: thirdId, workspaceId, roots: [threadRoot(thirdId)] };
      yield* store.bindings.insert({ threadId: thirdId, revision: 1, binding: others });
      yield* overTime(
        made,
        Effect.fnUntraced(function* (service, pass) {
          if (how === "moved")
            yield* service.move(admin, {
              threadId,
              bindingRevision: binding.revision,
              clientRequestId: "move",
              to: { kind: "new", adapterId: boat.adapterId },
            });
          else if (how === "returned") {
            made.state.arrival = { kind: "arrived", branch: null, commits: false, uncommitted: 0 };
            const { kind } = yield* service.returnToMachine(
              admin,
              {
                threadId,
                bindingRevision: binding.revision,
                clientRequestId: "return",
                changes: false,
              },
              { own: "/own", use: () => Effect.void, create: () => Effect.die("has a worktree") },
            );
            assert.equal(kind, "returned");
          } else {
            yield* switchTo({ ...made, service }, "machine", "there");
            assert.isNotNull(yield* service.applySwitch(threadId));
          }
          const emptied = () =>
            requests.flatMap(({ command, context, target }) =>
              command.kind === "empty" ? [{ target, workspaceId: context.workspaceId }] : [],
            );
          if (how === "switched to the machine") {
            // A person's command there uses the caches that go too.
            const { jobId } = yield* service.startElsewhere(admin, {
              input: {
                threadId,
                clientRequestId: "person",
                place: { kind: "sandbox", target: ref(binding.target) },
                command: "npm test",
              },
              onStep: () => Effect.void,
            });
            yield* pass(2);
            assert.deepEqual(emptied(), []);
            yield* recordStatus(store, jobId, { state: "exited", exit: terminated });
            yield* pass(5);
          }
          yield* pass(2);
          assert.equal((yield* status).binding?.provider, how === "moved" ? "boat" : undefined);
          assert.equal(yield* old, "running");
          const { target, workspaceId } = binding;
          assert.deepEqual(emptied(), how === "returned" ? [] : [{ target, workspaceId }]);
        }),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["no provider", { problem: { reason: "no_answer" } }],
  ["no room for a stash", { problem: { reason: "copy" }, unsaved: "refs" }],
  ["no restore", { problem: { reason: "no_answer" } }],
  ["a lost stash", { problem: { reason: "copy" } }],
] as const)("stays in its sandbox after a move with %s, until asked again", ([what, why]) =>
  Effect.gen(function* () {
    const { state, status, old, next, ask, binding } = yield* movable;
    if (what === "no provider") state.providerRefuses = failure("unavailable", "provider");
    if (what === "no room for a stash") state.refsLeft = 1;
    if (what === "no restore") state.fail = true;
    if (what === "a lost stash") state.refsLost = 1;
    yield* ask();
    yield* eventually(Effect.map(status, ({ move }) => move?.problem !== undefined));
    const stayed = yield* status;
    assert.deepInclude(stayed.move, why);
    assert.deepInclude(stayed.binding, { state: "bound", target: binding.target });
    assert.equal(yield* old, "running");
    if (what === "no restore" || what === "a lost stash")
      yield* eventually(Effect.map(next, (state) => state === "stopping"));
    else assert.isUndefined(yield* next);
  }).pipe(Effect.provide(layer)),
);

/** A switch of `movable`'s thread, asked for by its agent. */
const switchTo = (
  { service, status }: Pick<Effect.Success<typeof movable>, "service" | "status">,
  to: "machine" | "sandbox" | null,
  clientRequestId: string,
) =>
  Effect.flatMap(status, ({ revision: bindingRevision }) =>
    service.switchTo(owner, {
      threadId,
      bindingRevision,
      clientRequestId,
      to,
      ...(to === "machine" && { reason: "Needs Docker" }),
    }),
  );

it.effect("works on the machine from the next turn, and back in a sandbox with both works", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, start, state, store, status, old, ask, binding } = made;
    assert.isNull(yield* service.stranded(threadId));
    state.project = { size: "xlarge" };
    assert.equal((yield* service.stranded(threadId))?.why, "size");
    state.project = { size: "standard" };
    yield* switchTo(made, "machine", "first");
    assert.equal((yield* ask().pipe(Effect.flip)).code, "busy");
    yield* switchTo(made, null, "taken back");
    assert.isNull(yield* service.applySwitch(threadId));
    assert.isNotNull((yield* status).binding);

    yield* switchTo(made, "machine", "second");
    assert.isNotNull((yield* status).binding);
    assert.deepEqual(yield* service.applySwitch(threadId), { machine: "Workshop", asked: true });
    const there = yield* status;
    assert.isNull(there.binding);
    assert.notProperty(there, "switching");
    assert.deepInclude(there.onMachine, { name: "Workshop", reason: "Needs Docker" });
    const digest = there.onMachine!.snapshotDigest!;
    assert.deepEqual(state.brought, ["t3/thread"]);
    yield* eventually(Effect.map(old, (state) => state === "stopping"));
    assert.isNull(yield* service.applySwitch(threadId));

    // Its files are all that is left of the sandbox, however long the thread works here.
    yield* store.snapshots.removeUnused(now + 60 * 24 * 3_600_000);
    assert.isNotNull(yield* store.snapshots.get(digest));

    yield* switchTo(made, "sandbox", "back");
    assert.isTrue(yield* service.returning(threadId));
    state.onMachine = { head: "d".repeat(40), uncommitted: 2, ahead: 1, pack: fingerprint("pack") };
    yield* start;
    const back = yield* status;
    assert.notEqual(back.binding!.target.targetId, binding.target.targetId);
    assert.notProperty(back, "onMachine");
    assert.notProperty(back, "switching");
    assert.deepInclude(back.cameBack, {
      machine: "Workshop",
      branches: ["t3-machine/thread"],
      uncommitted: 2,
      restored: true,
    });
    assert.deepEqual(state.received, [`${threadId}: t3-machine/thread`]);
    assert.notProperty(back.cameBack, "commitsLeft");
    const news = newsText((yield* service.session(owner, { threadId }))!);
    assert.include(news, "The commits made on Workshop are on `t3-machine/thread` here");
  }).pipe(Effect.provide(layer)),
);

it.effect("moves a thread that never had a sandbox into one once its agent asks", () =>
  Effect.gen(function* () {
    const { service } = yield* bySetting();
    const status = service.binding(owner, { threadId });
    const ask = (actor: ComputeActor, clientRequestId: string) =>
      Effect.flatMap(status, ({ revision: bindingRevision }) =>
        service.switchTo(
          actor,
          { threadId, bindingRevision, clientRequestId, to: "sandbox" },
          actor === owner ? { base: { commit: "c".repeat(40) } } : undefined,
        ),
      );
    assert.equal((yield* ask(admin, "a person first").pipe(Effect.flip)).code, "invalid_request");
    assert.isNull(yield* service.startProblem(threadId));

    yield* ask(owner, "asked");
    assert.isTrue(yield* service.returning(threadId));
    // The turn runs here then, and says why. Nothing it could go back to is needed for that.
    assert.isTrue(yield* service.startFailed(threadId, { reason: "no_answer" }));
    yield* service.dropSandbox(threadId);
    assert.isFalse(yield* service.returning(threadId));
    const { problem } = yield* service.returned(threadId);
    assert.match(
      returnProblemText(problem!),
      /didn't answer.*stop now.*Only if you chose the sandbox yourself/,
    );

    // What a person asks for again waits for them, and starts from what the agent had named.
    yield* ask(admin, "again");
    assert.isFalse(yield* service.startFailed(threadId, { reason: "no_answer" }));
    const base = (yield* status).switching?.base;
    assert.deepEqual(base, { commit: "c".repeat(40) });
    yield* service.startSandbox({ threadId, source: base!, onProgress: () => Effect.void });
    const moved = yield* status;
    assert.notProperty(moved, "switching");
    assert.deepInclude(moved.cameBack, {
      machine: "Workshop",
      started: { ...base!, uncommitted: "stayed" },
    });
    const news = newsText((yield* service.session(owner, { threadId }))!);
    assert.include(news, "moved from the user's machine Workshop into a sandbox");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["switches to the machine", "moves", "leaves while its maker comes back"] as const)(
  "stops a sandbox once the last thread is gone that shared it, also one made for another: %s",
  (how) =>
    Effect.gen(function* () {
      const { service, state, store } = yield* roomy;
      const { policy } = (yield* store.budget.get(1))!.value;
      const adapterIds = [docker.adapterId, boat.adapterId];
      const rates = adapterIds.map((adapterId) => ({ ...policy.rates[0]!, adapterId }));
      yield* service.setBudget(admin, {
        clientRequestId: "both",
        expectedRevision: 2,
        policy: { ...policy, revision: 3, rates, createWithoutAsking: adapterIds },
      });
      state.stops = true;
      const start = (id: ThreadId, onProgress: (step: string) => Effect.Effect<void>) =>
        service.startSandbox({ threadId: id, source: { commit: "a".repeat(40) }, onProgress });
      yield* start(threadId, () => Effect.void);
      yield* start(thirdId, () => Effect.void);
      const made = { service, status: service.binding(owner, { threadId }) };
      const { target } = (yield* made.status).binding!;
      const old = Effect.map(store.targets.get(target.targetId), (row) => row?.value.status);
      const third: ComputeActor = { kind: "thread", threadId: thirdId };
      const { binding: shared } = yield* service.binding(third, { threadId: thirdId });
      assert.deepEqual(shared?.target, target);
      yield* switchTo(made, "machine", "there");
      assert.isNotNull(yield* service.applySwitch(threadId));
      assert.equal(yield* old, "running");

      const leaves = {
        threadId: thirdId,
        bindingRevision: shared!.revision,
        clientRequestId: "third",
      };
      if (how === "moves")
        yield* service.move(admin, { ...leaves, to: { kind: "new", adapterId: boat.adapterId } });
      else {
        yield* service.switchTo(third, { ...leaves, to: "machine", reason: "Needs Docker" });
        if (how === "leaves while its maker comes back") {
          const copying = yield* Deferred.make<void>();
          yield* switchTo(made, "sandbox", "back");
          yield* start(threadId, (step) =>
            step === "copy"
              ? Effect.andThen(Deferred.succeed(copying, undefined), Effect.never)
              : Effect.void,
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(copying);
        }
        assert.isNotNull(yield* service.applySwitch(thirdId));
      }
      if (how === "leaves while its maker comes back") {
        yield* TestClock.adjust("1 second");
        assert.equal(yield* old, "running");
      } else yield* eventually(Effect.map(old, (status) => status === "stopping"));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("leaves a sandbox only once its kept files are here, and gives them to no fork", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, state, store, status } = made;
    const files = [{ path: "plan.md", digest: "f".repeat(64), sizeBytes: 1 }];
    const kept: ComputeKept = {
      threadId,
      entries: files.map(({ path, ...file }) => ({
        root: 0,
        path,
        layer: "worktree",
        value: { kind: "file", ...file, executable: false },
        approval: "policy",
      })),
    };
    // What was on its way when a sandbox ended comes with no later save.
    const late = [{ root: 0, path: "../keep/big.bin", reason: "link", kept: "late" }] as const;
    const session = (yield* service.session(owner, { threadId }))!;
    const ended = { atMs: now, savedAtMs: now, leftOut: { count: 1, files: late } };
    const next = newsText({ ...session, continued: ended });
    assert.include(next, "stayed behind:\n- ");
    assert.include(next, "/keep/big.bin: not all of it had reached T3\n");
    assert.notInclude(next, "goes on with it");
    // One that no save can take would be lost.
    state.kept = {
      ...kept,
      leftOut: {
        count: 1,
        files: [{ root: 0, path: "big.bin", reason: "size", sizeBytes: 25 * 1024 ** 2 + 1 }],
      },
    };
    yield* switchTo(made, "machine", "too large");
    assert.isNull(yield* service.applySwitch(threadId));
    assert.equal((yield* status).switching?.problem?.reason, "unsaved");
    const context = yield* service.session(owner, { threadId });
    if (!context) return assert.fail("expected a session");
    const news = newsText(context);
    assert.include(news, "/keep/big.bin (25.1 MB): over 25 MB");
    assert.include(news, "ask whether to go without them, and end your turn");
    assert.notInclude(news, "Don't rename");
    assert.notInclude(newsText(context), "symbolic link");

    let saves = 0;
    state.kept = { ...kept, older: "late" };
    // From the next save on, all of them are here.
    state.whileSaving = Effect.sync(() => {
      if (++saves === 3) state.kept = kept;
    });
    yield* switchTo(made, "machine", "there");
    assert.isNotNull(yield* service.applySwitch(threadId));
    assert.equal(saves, 4);
    const { onMachine } = yield* status;
    const [found, ...others] = yield* service.keptSince(new Map());
    assert.deepEqual(found, { threadId, snapshotDigest: onMachine!.snapshotDigest!, files });
    assert.isEmpty(others);
    assert.isEmpty(yield* service.keptSince(new Map([[threadId, found!.snapshotDigest]])));
    const here = yield* service.keptHere(threadId);
    assert.include(
      returnedText(yield* service.returned(threadId), "/project", null, here),
      `A copy to read is in /kept/${threadId}`,
    );

    // Nor are they lost with a sandbox that doesn't start.
    state.fail = true;
    yield* switchTo(made, "sandbox", "back");
    yield* Effect.exit(made.start);
    const known = Effect.map(service.keptSince(new Map()), ([one]) => one?.snapshotDigest);
    assert.equal(yield* known, found!.snapshotDigest);
    // Nor before a save of the new one has them.
    state.fail = false;
    state.createdName = "third";
    yield* made.start;
    assert.equal(yield* known, found!.snapshotDigest);
    const bound = (yield* status).binding!;
    const save = { threadId, bindingRevision: bound.revision, clientRequestId: "own" };
    state.file = "new.txt";
    yield* service.capture(owner, save);
    assert.notEqual(yield* known, found!.snapshotDigest);

    const forked = { ...made.binding, threadId: otherId, snapshotDigest: found!.snapshotDigest };
    yield* store.bindings.insert({ threadId: otherId, revision: 1, binding: forked });
    assert.lengthOf(yield* service.keptSince(new Map()), 1);
    assert.isNull(yield* service.keptHere(otherId));
  }).pipe(Effect.provide(layer)),
);

it.effect("has the project saved when a sandbox falls silent before its kept files are here", () =>
  Effect.gen(function* () {
    const { service, state, store, binding, status } = yield* movable;
    state.file = "work.md";
    state.kept = { threadId, entries: [], older: "late" };
    // Everything else is here, and the folder's files never come.
    state.whileSaving = Effect.flatMap(KeptPatience, (patience) => Effect.sleep(patience));
    const { target } = binding;
    const left = yield* saveAll(store, service.capture, target, "reclaim:1").pipe(
      Effect.forkScoped,
    );
    yield* TestClock.adjust("5 seconds");
    const { snapshotDigest } = (yield* status).binding!;
    const snapshot = (yield* store.snapshots.get(snapshotDigest!))?.value;
    assert.isTrue(snapshot?.entries.some(({ path }) => path === "work.md"));

    const row = yield* store.targets.get(target.targetId);
    yield* store.targets.replace({ ...row!.value, channelReady: false }, row!.version);
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(
      (yield* Fiber.join(left)).map((one) => one.threadId),
      [threadId],
    );
    assert.equal((yield* status).binding?.snapshotDigest, snapshotDigest);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("works on the machine from its second turn when the first had nothing to bring", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, state, status } = made;
    state.committed = false;
    yield* switchTo(made, "machine", "there");
    assert.isNotNull(yield* service.applySwitch(threadId));
    assert.isEmpty(state.brought);
    const { onMachine } = yield* status;
    assert.notProperty(onMachine, "commitsLeft");
    assert.notProperty(onMachine, "uncommitted");
    const news = returnedText(yield* service.returned(threadId), "/project", null);
    // Whatever the project's folder has checked out by then.
    assert.include(news, `baseRef \`${"a".repeat(40)}\` and startFromOrigin false`);
    assert.notProperty(yield* service.returned(threadId), "oneWay");
    yield* TestClock.adjust("2 hours");
    assert.equal((yield* service.returned(threadId)).oneWay, "limits_ended");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["machine", "sandbox"] as const)(
  "stays where it is while a thread it started works in the same files, on the way to a %s",
  (to) =>
    Effect.gen(function* () {
      const made = yield* movable;
      const { service, state, status } = made;
      if (to === "sandbox") {
        yield* switchTo(made, "machine", "there");
        yield* service.applySwitch(threadId);
      }
      const goes = to === "machine" ? service.applySwitch(threadId) : service.returning(threadId);
      const problem = Effect.map(status, ({ switching }) => switching?.problem);

      // One that starts after it was asked for counts too.
      yield* switchTo(made, to, "asked");
      assert.isUndefined(yield* problem);
      state.children = ["Parser tests"];
      assert.isNotOk(yield* goes);
      assert.deepInclude(yield* problem, { reason: "children", children: ["Parser tests"] });
      const news =
        to === "machine"
          ? newsText((yield* service.session(owner, { threadId }))!)
          : returnProblemText((yield* service.returned(threadId)).problem!);
      assert.include(news, '"Parser tests"');

      yield* switchTo(made, to, "again");
      assert.deepInclude(yield* problem, { reason: "children" });
      assert.isNotOk(yield* goes);

      const { revision: bindingRevision } = yield* status;
      const anyway = { threadId, bindingRevision, clientRequestId: "anyway", to };
      yield* service.switchTo(admin, { ...anyway, withChildren: true });
      assert.isOk(yield* goes);
    }).pipe(Effect.provide(layer)),
);

it.effect("switches while a command writes, and keeps its save when no sandbox takes it back", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, start, state, store, status, send } = made;
    yield* send("server");
    state.stops = false;
    yield* switchTo(made, "machine", "a command stays");
    const held = yield* Effect.forkChild(service.applySwitch(threadId));
    // A retry begins to wait only once the save before it is done.
    yield* eventually(Effect.sync(() => held.pollUnsafe() !== undefined));
    assert.isNull(yield* Fiber.join(held));
    assert.isTrue((yield* status).switching?.problem?.jobsEnded);

    state.stops = true;
    let saves = 0;
    state.whileSaving = Effect.suspend(() =>
      ++saves === 1 ? Effect.fail(failure("busy", "workspace")) : Effect.void,
    );
    yield* switchTo(made, "machine", "there");
    assert.isNotNull(yield* service.applySwitch(threadId));
    assert.isEmpty(yield* store.jobs.forThread(threadId));
    const { onMachine } = yield* status;

    yield* switchTo(made, "sandbox", "back");
    state.whileRestoring = Effect.fail(failure("unavailable", "workspace"));
    yield* start.pipe(Effect.flip);
    yield* service.dropSandbox(threadId);
    const stayed = yield* status;
    assert.isNull(stayed.binding);
    assert.notProperty(stayed, "switching");
    assert.deepEqual(stayed.onMachine, onMachine);

    // A restart can come before the commits do, so until then they count as missing.
    yield* switchTo(made, "sandbox", "again");
    state.whileRestoring = Effect.void;
    state.createdName = "third";
    state.refsLost = 1;
    state.onMachine = { head: "d".repeat(40), uncommitted: 0, ahead: null, pack: null };
    yield* start;
    assert.deepInclude((yield* status).cameBack, { commitsLeft: true, refsLeft: 1 });
    yield* store.transaction(
      applySettlement(store, { threadId, sequence: 1, settledAtMs: now }, true),
    );
    assert.notProperty(yield* status, "onMachine");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["unsaved", "no_answer", "denied"] as const)(
  "stays in its sandbox, and says so, where a switch ends with %s",
  (reason) =>
    Effect.gen(function* () {
      const made = yield* movable;
      const { service, state, status, old, binding } = made;
      yield* switchTo(made, "machine", "first");
      if (reason === "unsaved")
        state.whileSaving = Effect.fail(failure("unsupported_surface", "merge"));
      if (reason === "no_answer")
        state.whileSaving = Effect.fail(failure("unavailable", "channel"));
      if (reason === "denied") state.runtimeMode = "auto-accept-edits";
      assert.isNull(yield* service.applySwitch(threadId));
      const stayed = yield* status;
      assert.deepEqual(stayed.binding?.target, binding.target);
      assert.equal(stayed.switching?.problem?.reason, reason);
      assert.equal(yield* old, "running");
      assert.include(
        newsText((yield* service.session(owner, { threadId }))!),
        "This thread did not switch to the machine",
      );
      // Under its old id too: an agent that repeats its call asks anew.
      const again = switchTo(made, "machine", "first");
      if (reason === "denied") return assert.equal((yield* again.pipe(Effect.flip)).code, "denied");
      state.whileSaving = Effect.void;
      yield* TestClock.adjust("1 second");
      const asked = (yield* again).switching!;
      assert.notEqual(switchRequestId(asked), switchRequestId(stayed.switching!));
      assert.isNotNull(yield* service.applySwitch(threadId));
      assert.isNull((yield* status).binding);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["machine", "sandbox"] as const)(
  "tells an agent once that a person took back its switch to a %s",
  (to) =>
    Effect.gen(function* () {
      const made = yield* movable;
      const { service, status, store, binding } = made;
      if (to === "sandbox") {
        yield* switchTo(made, "machine", "there");
        yield* service.applySwitch(threadId);
      }
      yield* switchTo(made, to, "asked");
      const { revision: bindingRevision } = yield* status;
      const taken = { threadId, bindingRevision, clientRequestId: "no", to: null };
      yield* service.switchTo(admin, taken);
      assert.isNull(yield* service.applySwitch(threadId));
      assert.isFalse(yield* service.returning(threadId));
      if (to === "sandbox") {
        const { takenBack } = yield* service.returned(threadId);
        assert.include(takenBackText(takenBack), "The user took back the move to a sandbox");
        return;
      }
      const news = Effect.map(service.session(owner, { threadId }), (now) => newsText(now!));
      assert.include(yield* news, "The user took back the switch to the machine");
      yield* TestClock.adjust("1 second");
      yield* store.runs.insert({
        ...runOf(threadId),
        attemptId: RunAttemptId.make("told"),
        startedAtMs: yield* Clock.currentTimeMillis,
        outcome: "running",
        target: binding.target,
      });
      assert.notInclude(yield* news, "took back");
    }).pipe(Effect.provide(layer)),
);

it.effect("tells a thread that may not switch to ask for a machine", () =>
  Effect.gen(function* () {
    const { service, state } = yield* fixture([docker]);
    yield* service.bind(owner, bind);
    state.machines = [{ environmentId, name: "Workshop", access: null }];
    const text = Effect.map(service.session(owner, { threadId }), (now) =>
      computeInstructions(now!),
    );
    assert.include(yield* text, "call switch_to_machine");
    state.maySwitch = false;
    assert.include(yield* text, "call request_machine_access");
    assert.notInclude(yield* text, "switch_to_machine");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a sandbox the user made, which its thread leaves only with all committed", () =>
  Effect.gen(function* () {
    const { service, state, store, calls } = yield* fixture([docker]);
    yield* service.bind(owner, bind);
    const status = service.binding(owner, { threadId });
    const leave = Effect.fnUntraced(function* (clientRequestId: string) {
      const { revision: bindingRevision } = yield* status;
      const asked = { threadId, bindingRevision, clientRequestId, reason: "Needs Docker" };
      yield* service.switchTo(owner, { ...asked, to: "machine" });
      return yield* service.applySwitch(threadId);
    });
    state.uncommitted = 2;
    const why = "not_allowed";
    const left = { why, uncommitted: 2, commitsLeft: false };
    assert.deepEqual(yield* service.stranded(threadId), left);
    assert.equal(yield* service.startProblem(threadId), why);
    assert.isNull(yield* leave("early"));
    assert.equal((yield* status).switching?.problem?.reason, "one_way");

    // The user's own files that came along are on their machine, until the agent changes them.
    state.file = "notes.md";
    const { revision: bindingRevision, binding } = yield* status;
    const save = { threadId, bindingRevision, clientRequestId: "start" };
    const began = yield* service.capture(owner, save);
    if (began.kind !== "captured") return assert.fail("expected a save");
    const workspace = (yield* store.workspaces.get(binding!.workspaceId))!;
    yield* store.workspaces.replace(
      { ...workspace.value, parentSnapshot: began.snapshot.digest, changesFrom: "machine" },
      workspace.version,
    );
    assert.deepEqual(yield* service.stranded(threadId), { ...left, uncommitted: 0 });
    state.uncommitted = 3;
    assert.deepEqual(yield* service.stranded(threadId), { ...left, uncommitted: 1 });
    state.whileSaving = Effect.fail(failure("busy", "workspace"));
    assert.deepEqual(yield* service.stranded(threadId), { ...left, uncommitted: 3 });
    state.whileSaving = Effect.void;

    state.uncommitted = 2;
    state.whileBringing = Effect.fail(failure("busy", "workspace"));
    assert.isNull(yield* leave("not brought"));
    assert.equal((yield* status).switching?.problem?.reason, "one_way");

    state.whileBringing = Effect.void;
    assert.isNotNull(yield* leave("committed"));
    assert.isNull((yield* status).binding);
    const { oneWay, switched } = yield* service.returned(threadId);
    assert.equal(oneWay, why);
    assert.notProperty(switched, "uncommitted");
    yield* TestClock.adjust("10 seconds");
    assert.notInclude(calls, "stop");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["saved", "never saved"] as const)(
  "says what went with a sandbox that had ended before the switch, %s",
  (files) =>
    Effect.gen(function* () {
      const made = yield* movable;
      const { service, state, store, binding } = made;
      if (files === "saved") {
        state.leftOut = [{ root: 0, path: "model.bin", reason: "size", sizeBytes: 48e6 }];
        const save = { threadId, bindingRevision: binding.revision, clientRequestId: "save" };
        yield* service.capture(owner, save);
      }
      yield* TestClock.adjust("1 second");
      yield* store.runs.insert({
        ...runOf(threadId),
        attemptId: RunAttemptId.make("later"),
        startedAtMs: now,
        endedAtMs: yield* Clock.currentTimeMillis,
        outcome: "succeeded",
        target: binding.target,
      });
      state.targets = [];
      yield* service.list(owner, { threadId });
      yield* switchTo(made, "machine", "there");
      assert.isNotNull(yield* service.applySwitch(threadId));
      const news = returnedText(yield* service.returned(threadId), "/project", null);
      if (files === "never saved") return assert.include(news, "nothing in it was ever saved");
      assert.include(news, "Later changes are gone");
      assert.include(news, "model.bin");
    }).pipe(Effect.provide(layer)),
);

it.effect("takes a move back while it waits, and goes on with one after a restart", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, state, status, store, ports, next, ask, takeBack, binding: first } = made;
    state.inTurn = true;
    const { move } = yield* ask();
    yield* takeBack;
    state.inTurn = false;
    yield* TestClock.adjust("5 seconds");
    assert.notProperty(yield* status, "move");
    assert.isUndefined(yield* next);

    // What moves cut off by a restart had already made.
    for (const [index, { adapterId }] of [boat, docker].entries()) {
      state.createdName = ["next", "elsewhere"][index]!;
      yield* service.create(owner, {
        threadId,
        clientRequestId: `start:${index + 1}`,
        adapterId,
        product: "small",
        resources: { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB },
        ttlSeconds: 600,
        maxCostMicros: 1,
      });
    }
    state.createdName = "a second one";
    const { value, version } = (yield* store.bindings.get(threadId))!;
    yield* store.bindings.replace({ ...value, move: move! }, version);
    // The new server has no line to the sandbox yet.
    state.whileSaving = liveTarget(store, first.target).pipe(publicResult, Effect.asVoid);
    yield* eventually(Effect.map(status, ({ binding }) => binding?.provider === "boat")).pipe(
      Effect.provide(controllerLayer(Effect.succeed(ports))),
    );
    assert.equal((yield* status).binding?.target.targetId, "next");
  }).pipe(Effect.provide(layer)),
);

it.effect("moves to a sandbox as its project wants it now, not to one made before", () =>
  Effect.gen(function* () {
    const { service, state, status, store, ask } = yield* movable;
    yield* service.create(owner, {
      threadId,
      clientRequestId: "start:1",
      adapterId: boat.adapterId,
      product: "small",
      resources: { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB },
      ttlSeconds: 600,
      maxCostMicros: 1,
    });
    const { value, version } = (yield* store.budget.get(1))!;
    const larger = { ...value.policy.rates[0]!, adapterId: boat.adapterId, product: "default" };
    const quota = { cpuMillicores: 16_000, memoryBytes: 32 * GIB, diskBytes: 200 * GIB };
    const policy = { ...value.policy, quota, rates: [...value.policy.rates, larger] };
    yield* store.budget.replace({ ...value, policy }, version);
    state.createdName = "larger";
    state.project = { size: "medium" };
    yield* ask();
    yield* eventually(Effect.map(status, ({ binding }) => binding?.provider === "boat"));
    const { target } = (yield* status).binding!;
    assert.equal(target.targetId, "larger");
  }).pipe(Effect.provide(layer)),
);

/** The background work of a controller, with a provider that keeps reporting its sandboxes. */
const overTime = Effect.fnUntraced(function* <E>(
  { ports, state }: Pick<Effect.Success<typeof movable>, "ports" | "state">,
  test: (
    service: ComputeService["Service"],
    pass: (minutes: number) => Effect.Effect<void>,
  ) => Effect.Effect<void, E>,
) {
  const pass = Effect.fnUntraced(function* (minutes: number) {
    for (let step = 0; step < minutes * 6; step++) {
      const time = yield* Clock.currentTimeMillis;
      const seen = { ...sample, sampledAtMs: time, receivedAtMs: time };
      state.targets = state.targets.map(answeringAt(time, seen));
      yield* TestClock.adjust("10 seconds");
    }
  });
  yield* Effect.flatMap(ComputeService, (service) => test(service, pass)).pipe(
    Effect.provide(controllerLayer(Effect.succeed(ports))),
  );
});

it.effect("keeps the sandbox made for a move while a turn holds the move up", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { state, status, old, next, calls, binding } = made;
    yield* overTime(
      made,
      Effect.fnUntraced(function* (service, pass) {
        state.whileCreating = Effect.sync(() => {
          state.inTurn = true;
        });
        const creates = () => calls.filter((call) => call === "create").length;
        const before = creates();
        yield* service.move(admin, {
          threadId,
          bindingRevision: binding.revision,
          clientRequestId: "move",
          to: { kind: "new", adapterId: boat.adapterId },
        });
        yield* pass(8);
        assert.deepInclude((yield* status).move, { stage: "waiting" });
        assert.equal(yield* next, "running");
        state.inTurn = false;
        yield* pass(1);
        assert.equal((yield* status).binding?.provider, "boat");
        assert.equal(yield* old, "stopping");
        assert.equal(creates(), before + 1);
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("makes room for a new thread by stopping one that has been quiet for a while", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { store, status, old, next } = made;
    const row = (yield* store.budget.get(1))!;
    const quota = { cpuMillicores: 2500, memoryBytes: 5 * GIB, diskBytes: 20 * GIB };
    yield* store.budget.replace(
      { ...row.value, policy: { ...row.value.policy, quota } },
      row.version,
    );
    yield* overTime(
      made,
      Effect.fnUntraced(function* (service, pass) {
        const start = service.startSandbox({
          threadId: thirdId,
          source: { commit: "a".repeat(40) },
          onProgress: () => Effect.void,
        });
        yield* pass(4);
        assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "no_room");
        assert.equal(yield* old, "running");
        yield* pass(2);
        // The money for a new one is missing as well, so no other thread loses its own.
        const { value, version } = (yield* store.budget.get(1))!;
        const policy = { ...value.policy, capMicros: value.reservedMicros + value.committedMicros };
        yield* store.budget.replace({ ...value, policy }, version);
        assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "spending_cap");
        assert.equal(yield* old, "running");
        yield* store.budget.replace(value, version + 1);
        for (const { adapterId } of [docker, boat]) made.added.kept.add(adapterId);
        made.state.persons = false;
        assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "no_room");
        assert.equal(yield* old, "running");
        // The other thread would get no new one.
        made.state.persons = thirdId;
        assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "no_room");
        assert.equal(yield* old, "running");
        made.state.persons = true;
        const { silent } = made.added;
        for (const { adapterId } of [docker, boat])
          silent.set(adapterId, failure("unavailable", "signed_out"));
        assert.equal((yield* start.pipe(Effect.flip)).start.problem?.reason, "no_room");
        assert.equal(yield* old, "running");
        // Only asking for a start tells whether there is one.
        silent.set(boat.adapterId, failure("unavailable", "provider"));
        assert.equal((yield* start).targetName, "next");
        assert.equal(yield* old, "stopping");
        assert.equal(yield* next, "running");
        assert.isNumber((yield* status).savedAtMs);
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a thread at the provider picked for it, or not at all", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, store, calls } = made;
    const start = service.startSandbox({
      threadId: thirdId,
      source: { commit: "a".repeat(40) },
      only: boat.adapterId,
      onProgress: () => Effect.void,
    });
    const row = (yield* store.budget.get(1))!;
    const policy = { ...row.value.policy, createWithoutAsking: [docker.adapterId] };
    yield* store.budget.replace({ ...row.value, policy }, row.version);
    const before = calls.length;
    yield* Effect.flip(start);
    assert.notInclude(calls.slice(before), "create");
    yield* store.budget.replace(row.value, row.version + 1);
    assert.equal((yield* start).provider, "boat");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a thread at its picked provider until a person picks another", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* bySetting();
    const { value: first, version: firstVersion } = (yield* store.budget.get(1))!;
    const rates = [docker, boat].map(({ adapterId }) => ({
      ...budget.policy.rates[0]!,
      adapterId,
    }));
    yield* store.budget.replace({ ...first, policy: { ...first.policy, rates } }, firstVersion);
    const allow = Effect.fnUntraced(function* (...createWithoutAsking: ComputeAdapterId[]) {
      const { value, version } = (yield* store.budget.get(1))!;
      yield* store.budget.replace(
        { ...value, policy: { ...value.policy, createWithoutAsking } },
        version,
      );
    });
    yield* allow(boat.adapterId, docker.adapterId);
    const start = (only?: ComputeAdapterId) =>
      service.startSandbox({
        threadId,
        source: { commit: "a".repeat(40), branch: "main" },
        ...(only && { only }),
        onProgress: () => Effect.void,
      });
    assert.equal((yield* start(docker.adapterId)).provider, docker.provider);
    const status = service.binding(owner, { threadId });
    state.targets = [];
    state.createdName = "next";
    yield* service.list(owner, { threadId });
    assert.deepInclude(yield* status, { connection: "stopped", continues: true });
    assert.equal((yield* status).next?.adapterId, docker.adapterId);
    // Also while the picked one works, a person can change to another and back.
    for (const [here, there] of [
      [docker, boat],
      [boat, docker],
    ] as const) {
      const { revision, next, otherChoices } = yield* status;
      assert.equal(next?.adapterId, here.adapterId);
      assert.deepEqual(
        otherChoices?.map(({ adapterId }) => adapterId),
        [there.adapterId],
      );
      yield* service.move(admin, {
        threadId,
        bindingRevision: revision,
        clientRequestId: `to ${there.provider}`,
        to: { kind: "new", adapterId: there.adapterId },
      });
    }

    yield* allow(boat.adapterId);
    const stuck = yield* status;
    assert.isUndefined(stuck.continues);
    assert.deepInclude(stuck.cannotContinue, { reason: "provider_asks" });
    assert.deepEqual(
      stuck.otherChoices?.map(({ adapterId }) => adapterId),
      [boat.adapterId],
    );
    const failed = yield* start().pipe(Effect.flip);
    assert.deepEqual(failed.start.otherChoices, stuck.otherChoices);
    assert.lengthOf(state.targets, 0);

    const picked = yield* service.move(admin, {
      threadId,
      bindingRevision: stuck.revision,
      clientRequestId: "elsewhere",
      to: { kind: "new", adapterId: boat.adapterId },
    });
    assert.equal(picked.pickedAdapterId, boat.adapterId);
    assert.equal((yield* status).next?.adapterId, boat.adapterId);
    assert.equal((yield* start()).provider, "boat");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "takes a person's own create or move as the thread's new pick, even if it ends first",
  () =>
    Effect.gen(function* () {
      const { service, state, status, ask, takeBack } = yield* movable;
      const picked = Effect.map(status, ({ pickedAdapterId }) => pickedAdapterId);
      const createAt = (actor: ComputeActor, { adapterId }: ComputeSandboxTarget) =>
        service.create(actor, {
          threadId,
          clientRequestId: `at ${adapterId}`,
          adapterId,
          product: "small",
          resources: { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB },
          ttlSeconds: 600,
          maxCostMicros: 1,
        });
      state.inTurn = true;
      yield* ask();
      assert.equal(yield* picked, boat.adapterId);
      yield* takeBack;
      assert.isUndefined(yield* picked);

      yield* createAt(admin, docker);
      assert.equal(yield* picked, docker.adapterId);
      assert.equal((yield* createAt(owner, boat).pipe(Effect.flip)).code, "denied");

      yield* ask("again");
      state.targets = [];
      yield* service.list(owner, { threadId });
      yield* TestClock.adjust("5 seconds");
      const ended = yield* status;
      assert.notProperty(ended, "move");
      assert.equal(ended.next?.adapterId, boat.adapterId);
    }).pipe(Effect.provide(layer)),
);

it.effect("adds a second account of a provider, and never tells or keeps its key", () =>
  Effect.gen(function* () {
    const { ports, store, added } = yield* fixture([]);
    // Runs after a save's own checks, before it writes.
    const late: Effect.Effect<void>[] = [];
    let verified = 0;
    const service = makeController({
      ...ports,
      verifyClient: () =>
        Effect.suspend(() => (late.length && ++verified === 2 ? late.pop()! : Effect.void)),
    });
    const save = {
      expectedRevision: 0,
      provider: "boat",
      name: "Work",
      enabled: true,
      sizes: [{ product: "small" }],
      createWithoutAsking: true,
    };
    const key = "boat_secret";
    const add = (clientRequestId: string, key: string) =>
      service.saveProvider(admin, {
        ...save,
        clientRequestId,
        account: { by: "key", key },
        limits: { ...budget.policy, capMicros: 100 },
      });
    assert.equal((yield* add("bad", "wrong").pipe(Effect.flip)).reason, "signed_out");
    assert.lengthOf(yield* store.adapters.all(), 2);
    const saved = yield* add("add", key);
    assert.deepEqual(yield* add("add", key), saved);
    const work = saved.providers.find((entry) => entry.name === "Work")!;
    assert.deepInclude(work, { provider: "boat", enabled: true, state: "ready", running: 0 });
    assert.deepInclude(work.setup, {
      account: { by: "key", name: key },
      sizes: [{ product: "small", hourlyMicros: 60 }],
      createWithoutAsking: true,
      usedMicros: 0,
    });
    assert.notEqual(work.adapterId, boat.adapterId);
    assert.deepInclude(yield* add("twice", key).pipe(Effect.flip), {
      reason: "account",
      adapterId: work.adapterId,
    });
    const machine = { ...save, clientRequestId: "machine", name: "Mine" };
    assert.deepInclude(yield* service.saveProvider(admin, machine).pipe(Effect.flip), {
      reason: "account",
      adapterId: boat.adapterId,
    });
    const unpriced = { ...save, clientRequestId: "unpriced", sizes: [{ product: "large" }] };
    assert.equal((yield* service.saveProvider(admin, unpriced).pipe(Effect.flip)).reason, "rate");
    const double = { ...save, clientRequestId: "double", sizes: [...save.sizes, ...save.sizes] };
    assert.equal(
      (yield* service.saveProvider(admin, double).pipe(Effect.flip)).code,
      "invalid_request",
    );

    const read = (actor: ComputeActor) =>
      service.subscribeProviders(actor).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
    const seen = yield* read({ ...admin, scopes: ["orchestration:read"] });
    assert.notProperty(seen, "setup");
    for (const entry of seen.providers) assert.notProperty(entry, "setup");
    added.used.set(key, now + 60_000);
    assert.deepInclude(
      (yield* read(admin)).providers.find((entry) => entry.name === "Work"),
      { state: "no_starts", startsAgainAtMs: now + 60_000 },
    );
    added.used.clear();

    // Here the account's name is its key, so only the name may hold it.
    const { value } = (yield* store.adapters.get(work.adapterId))!;
    assert.deepEqual(value.account, { by: "key", name: key });
    const sql = yield* SqlClient.SqlClient;
    const receipts = yield* sql`SELECT * FROM compute_operations`;
    assert.lengthOf(receipts, 1);
    assert.notInclude(JSON.stringify(receipts), key);
    assert.deepEqual([...added.accounts], [[work.adapterId, key]]);

    const isLate = Effect.fnUntraced(function* <A, E>(
      change: Effect.Effect<A, E>,
      input: ComputeSaveProviderInput,
    ) {
      verified = 0;
      late.push(change.pipe(Effect.orDie, Effect.asVoid));
      return yield* service.saveProvider(admin, input).pipe(Effect.flip);
    });
    const third = { ...save, name: "Third", account: { by: "key" as const, key: "boat_third" } };
    const other = service.saveProvider(admin, { ...third, clientRequestId: "third" });
    assert.equal(
      (yield* isLate(other, { ...third, clientRequestId: "also third" })).reason,
      "account",
    );
    const { adapterId } = work;
    const running = store.targets.insert({ ...target("late", "boat"), adapterId });
    const change = {
      ...third,
      adapterId,
      expectedRevision: 1,
      clientRequestId: "change",
      account: { by: "key" as const, key: "boat_fourth" },
    };
    assert.equal((yield* isLate(running, change)).reason, "running");
    assert.equal(added.accounts.get(adapterId), key);

    const row = (yield* store.adapters.get(docker.adapterId))!;
    yield* store.adapters.replace({ ...row.value, removed: true, enabled: false }, row.version);
    const local = { ...save, provider: "sbx" };
    const first = service.saveProvider(admin, { ...local, clientRequestId: "first" });
    assert.deepInclude(yield* isLate(first, { ...local, clientRequestId: "second" }), {
      reason: "account",
      adapterId: docker.adapterId,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("sets up Docker Sandboxes for administrators only", () =>
  Effect.gen(function* () {
    const { service, store } = yield* fixture([]);
    const { adapterId } = docker;
    const save = {
      adapterId,
      expectedRevision: (yield* store.adapters.get(adapterId))!.value.revision,
      provider: "sbx",
      name: "Mine",
      enabled: true,
      sizes: [{ product: "small" }],
      createWithoutAsking: true,
      limits: { ...budget.policy, capMicros: 100 },
    };
    const input = { clientRequestId: "set up", save };
    const operator: ComputeActor = { ...admin, scopes: AuthStandardClientScopes };
    for (const actor of [owner, operator]) {
      assert.equal((yield* Effect.flip(service.setUpProvider(actor, input))).code, "denied");
      assert.equal((yield* Effect.flip(service.cancelSetUp(actor))).code, "denied");
    }
    const nothingAsked = service.setUpProvider(admin, { clientRequestId: "go on" });
    assert.equal((yield* Effect.flip(nothingAsked)).code, "not_found");
    const { providers } = yield* service.setUpProvider(admin, input);
    assert.equal(providers.find((entry) => entry.adapterId === adapterId)?.name, "Mine");
  }).pipe(Effect.provide(layer)),
);

it.effect("uses providers in the user's order, each within its own spending limit", () =>
  Effect.gen(function* () {
    const { service, start, store, state, added } = yield* bySetting();
    const save = (provider: ComputeProvider, change: Partial<ComputeSaveProviderInput> = {}) =>
      Effect.gen(function* () {
        const { adapterId } = adapter(provider);
        const { revision } = (yield* store.adapters.get(adapterId))!.value;
        return yield* service.saveProvider(admin, {
          clientRequestId: `${provider} ${revision}`,
          adapterId,
          expectedRevision: revision,
          provider,
          name: provider,
          enabled: true,
          sizes: [{ product: "small" }],
          createWithoutAsking: true,
          ...change,
        });
      });
    const first = Effect.map(service.advise(owner, { threadId }), (advice) =>
      advice.new && "provider" in advice.new ? advice.new.provider : advice.new?.problem,
    );
    yield* save("sbx");
    yield* save("boat");
    assert.equal(yield* first, "sbx");
    const order = (clientRequestId: string, strategy: ComputeStrategy) =>
      service.orderProviders(admin, { clientRequestId, strategy, adapterIds: [boat.adapterId] });
    const ordered = yield* order("order", "order");
    assert.deepEqual(
      ordered.providers.map((entry) => entry.provider),
      ["boat", "sbx"],
    );
    assert.equal(yield* first, "boat");
    yield* order("cheapest", "cheapest");
    assert.equal(yield* first, "sbx");
    added.room.set(boat.adapterId, 2).set(docker.adapterId, 1);
    yield* order("room", "room");
    assert.equal(yield* first, "boat");
    yield* order("idle", "idle");
    assert.equal(yield* first, "boat");
    added.idle.add(docker.environmentId);
    assert.equal(yield* first, "sbx");
    yield* order("order again", "order");

    yield* save("boat", { capMicros: 1 });
    const { value } = (yield* store.budget.get(1))!;
    yield* service.setBudget(admin, {
      clientRequestId: "limits",
      expectedRevision: value.policy.revision,
      policy: { ...value.policy, revision: value.policy.revision + 1, capMicros: 1000 },
    });
    assert.equal(yield* first, "sbx");
    assert.equal(
      (yield* service
        .create(owner, {
          ...create,
          adapterId: boat.adapterId,
          ttlSeconds: 300,
          maxCostMicros: 100,
        })
        .pipe(Effect.flip)).reason,
      "cap",
    );
    yield* save("boat", { capMicros: 500 });
    state.hourlyMicros = 60;
    assert.equal((yield* start).provider, "boat");
    const after = (yield* store.budget.get(1))!.value;
    assert.isAbove(after.reservedMicros, 0);
    assert.deepEqual(after.providers, [
      { adapterId: boat.adapterId, usedMicros: after.reservedMicros, capMicros: 500 },
      { adapterId: docker.adapterId, usedMicros: 0 },
    ]);

    const raise = (expectedRevision: number) =>
      save("boat", {
        capMicros: 2000,
        total: { expectedRevision, capMicros: 3000, endsAtMs: after.policy.endsAtMs + 1 },
      });
    assert.deepInclude(yield* raise(after.policy.revision - 1).pipe(Effect.flip), {
      code: "request_conflict",
    });
    assert.deepEqual((yield* store.budget.get(1))!.value, after);
    yield* raise(after.policy.revision);
    const raised = (yield* store.budget.get(1))!.value;
    assert.equal(raised.committedMicros, after.committedMicros);
    assert.deepInclude(raised.policy, {
      capMicros: 3000,
      startsAtMs: after.policy.startsAtMs,
      endsAtMs: after.policy.endsAtMs + 1,
    });
    assert.equal(raised.providers?.[0]?.capMicros, 2000);

    const month = (change: Partial<ComputeSaveProviderInput>) =>
      Effect.map(
        save("boat", { capMicros: 2000, ...change }),
        ({ providers }) => providers[0]?.setup?.monthlyFromMs,
      );
    assert.equal(yield* month({ monthlyFromMs: now }), now);
    // An app that doesn't know the choice leaves it as it is.
    assert.equal(yield* month({ name: "Renamed" }), now);
    assert.isUndefined(yield* month({ monthlyFromMs: null }));
  }).pipe(Effect.provide(layer)),
);

it.effect("lets what runs go on at a provider that is off, and stops it before removal", () =>
  Effect.gen(function* () {
    const { service, start, store, state, calls } = yield* bySetting();
    yield* start;
    const made = (yield* store.targets.get(ComputeTargetId.make("created")))!.value;
    const { adapterId } = made;
    const save = (enabled: boolean, change: Partial<ComputeSaveProviderInput> = {}) =>
      Effect.gen(function* () {
        const { revision } = (yield* store.adapters.get(adapterId))!.value;
        return yield* service.saveProvider(admin, {
          clientRequestId: `save ${revision}`,
          adapterId,
          expectedRevision: revision,
          provider: made.provider,
          name: "Docker",
          enabled,
          sizes: [{ product: "small" }],
          createWithoutAsking: true,
          ...change,
        });
      });
    const [off] = (yield* save(false)).providers;
    assert.deepInclude(off, { name: "Docker", enabled: false, running: 1 });
    yield* service.dispatch(owner, {
      threadId,
      bindingRevision: (yield* store.bindings.get(threadId))!.value.revision,
      clientRequestId: "read",
      operation: { kind: "read", path: "file" },
    });
    assert.isNull(yield* service.startPlace());
    assert.equal(
      (yield* service
        .create(owner, { ...create, adapterId, clientRequestId: "more" })
        .pipe(Effect.flip)).code,
      "denied",
    );
    let { revision } = off!.setup!;
    const remove = (clientRequestId: string, stopRunning: boolean) =>
      service.removeProvider(admin, {
        clientRequestId,
        adapterId,
        expectedRevision: revision,
        stopRunning,
      });
    assert.equal((yield* remove("no", false).pipe(Effect.flip)).reason, "running");
    assert.notInclude(calls, "stop");
    const isOn = Effect.map(store.adapters.get(adapterId), (row) => row!.value);
    const before = yield* save(true).pipe(Effect.andThen(isOn));
    revision = before.revision;
    // One that a linked machine made here, which this server only knows from its request.
    const linked = {
      ...made,
      targetId: ComputeTargetId.make("linked"),
      name: "Theirs",
      resourceId: "linked",
    };
    yield* store.operations.insert({
      ...(yield* newReceipt(fingerprint(["peer"]), "create", { clientRequestId: "linked" })),
      state: "succeeded",
      createdTarget: linked,
      lentTo: { machine: "Laptop", adapterId, validUntilMs: linked.expiresAtMs! },
    });
    state.targets.push(linked);
    assert.deepInclude(yield* remove("theirs", true).pipe(Effect.flip), {
      reason: "running",
      linked: [{ machine: "Laptop", name: "Theirs" }],
    });
    state.targets = state.targets.filter((row) => row !== linked);
    state.whileSaving = Effect.fail(failure("unavailable", "channel"));
    yield* TestClock.adjust("1 second");
    const asked = yield* remove("cancelled", true).pipe(Effect.flip);
    assert.equal(asked.reason, "unsaved");
    assert.notInclude(calls, "stop");
    assert.deepEqual(yield* isOn, before);
    state.whileSaving = Effect.void;
    state.providerRefuses = failure("denied", "provider");
    assert.equal((yield* remove("refused", true).pipe(Effect.flip)).code, "denied");
    assert.deepEqual(yield* isOn, before);
    state.providerRefuses = null;

    const removal = yield* Effect.forkChild(remove("yes", true));
    // This one never says that it has stopped.
    while (!removal.pollUnsafe()) yield* TestClock.adjust("5 seconds");
    const left = yield* Fiber.join(removal);
    assert.include(calls, "stop");
    assert.notInclude(
      left.providers.map((entry) => entry.adapterId),
      adapterId,
    );
    assert.deepEqual(yield* remove("yes", true), left);
    const { policy } = (yield* store.budget.get(1))!.value;
    assert.isFalse(policy.createWithoutAsking?.includes(adapterId));
    assert.isFalse(policy.rates.some((rate) => rate.adapterId === adapterId));
    assert.deepInclude((yield* store.adapters.get(adapterId))!.value, {
      name: "Docker",
      removed: true,
      enabled: false,
    });
    state.targets = [];
    const again = yield* service.saveProvider(admin, {
      clientRequestId: "again",
      expectedRevision: 0,
      provider: made.provider,
      name: "Docker again",
      enabled: true,
      sizes: [{ product: "small" }],
      createWithoutAsking: true,
    });
    const entry = again.providers.find((one) => one.adapterId === adapterId)!;
    // It ended with its time, which a provider that no longer answers never says.
    yield* store.targets.insert({ ...docker, expiresAtMs: yield* Clock.currentTimeMillis });
    state.unlisted = true;
    revision = entry.setup!.revision;
    yield* remove("unanswered", false);
  }).pipe(Effect.provide(layer)),
);

it.effect("empties a provider once its threads are quiet and can go on at another one", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { store, status, old } = made;
    yield* overTime(
      made,
      Effect.fnUntraced(function* (service, pass) {
        const drain = (draining: boolean, expectedRevision: number) =>
          service.configureAdapter(admin, {
            clientRequestId: `drain ${expectedRevision}`,
            expectedRevision,
            environmentId,
            provider: "sbx",
            instanceId: ComputeProviderInstanceId.make("sbx"),
            enabled: true,
            draining,
          });
        const useOnly = Effect.fnUntraced(function* (...adapters: ComputeSandboxTarget[]) {
          const row = (yield* store.budget.get(1))!;
          const createWithoutAsking = adapters.map(({ adapterId }) => adapterId);
          const policy = { ...row.value.policy, createWithoutAsking };
          yield* store.budget.replace({ ...row.value, policy }, row.version);
        });
        yield* pass(3);
        yield* useOnly(docker);
        const { revision } = yield* drain(true, 1);
        yield* pass(3);
        assert.equal(yield* old, "running");
        const emptying = { reason: "emptying" } as const;
        assert.deepEqual(yield* service.startPlace(), { default: "sandbox", problem: emptying });
        yield* useOnly(docker, boat);
        const place = yield* service.startPlace();
        assert.deepInclude(place?.choices?.[0], {
          adapterId: boat.adapterId,
          provider: "boat",
          maxCostMicros: 1,
          ttlSeconds: 3000,
        });
        assert.notProperty(place, "problem");
        yield* pass(1);
        assert.equal(yield* old, "stopping");
        assert.isTrue((yield* status).continues);
        const next = yield* service
          .startSandbox({ threadId, source: null, onProgress: () => Effect.void })
          .pipe(Effect.forkChild);
        yield* pass(0.5);
        assert.isUndefined(next.pollUnsafe());
        made.state.targets = made.state.targets.map((row) =>
          row.targetId === made.binding.target.targetId ? { ...row, status: "stopped" } : row,
        );
        yield* pass(0.5);
        assert.equal((yield* Fiber.join(next)).provider, "boat");
        assert.notProperty(yield* drain(false, revision), "draining");
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves its earlier sandbox to the fork that works there", () =>
  Effect.gen(function* () {
    const { service, start, state, store, grant } = yield* bySetting();
    yield* start;
    const { revision, binding } = yield* service.binding(owner, { threadId });
    if (!binding) return assert.fail("the thread must be in a sandbox");
    const forkId = ThreadId.make("fork");
    const fork = { ...binding, threadId: forkId };
    yield* store.bindings.insert({ threadId: forkId, revision, binding: fork });
    const saved = yield* service.capture(owner, {
      threadId,
      bindingRevision: revision,
      clientRequestId: "save",
    });
    if (saved.kind !== "captured") return assert.fail("the snapshot must be complete");
    const [first] = state.targets;
    state.targets = [first!, boat];
    const operations = ["bind", "replace"] as const;
    yield* store.grants.insert(
      grant("boat", { kind: "sandbox", target: ref(boat), operations: [...operations], roots }),
    );
    yield* service.list(owner, { threadId });
    const moveTo = (target: typeof binding.target, bindingRevision: number) =>
      service.replace(admin, {
        threadId,
        bindingRevision,
        clientRequestId: `move to ${target.targetId}`,
        target,
        snapshotDigest: saved.snapshot.digest,
        acceptRecoveryGap: true,
      });
    const { revision: moved } = yield* moveTo(ref(boat), revision);
    const back = yield* Effect.flip(moveTo(binding.target, moved));
    assert.deepInclude(back, { code: "busy", reason: "roots" });

    state.targets = [first!];
    yield* service.list(owner, { threadId });
    state.createdName = "next";
    const next = yield* service.startSandbox({
      threadId,
      source: null,
      onProgress: () => Effect.void,
    });
    assert.equal(next.targetName, "next");

    const { revision: atNext } = yield* service.binding(owner, { threadId });
    const leave = { threadId, bindingRevision: atNext, clientRequestId: "leave" };
    const { revision: expectedRevision } = yield* service.unbind(admin, leave);
    const beside = yield* service.bind(owner, {
      ...bind,
      expectedRevision,
      target: binding.target,
    });
    assert.deepEqual(beside.binding?.roots, binding.roots);
  }).pipe(Effect.provide(layer)),
);

it.effect("creates an hourly sandbox whose reservation costs nothing more", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, budget);
    state.hourlyMicros = 1;
    state.skills = { repository: "example.test/skills", commit: "c".repeat(40), selection: ["a"] };
    const created = yield* service.create(owner, create);
    state.targets = [created];
    yield* service.setBudget(admin, nextBudget);
    const spent = Effect.map(store.budget.get(1), (row) => [
      row?.value.reservedMicros,
      row?.value.committedMicros,
    ]);
    assert.deepEqual(yield* spent, [1, 0]);
    // Settling gives back what costs nothing to reserve again. This sandbox goes on costing money.
    yield* store.transaction(applySettlement(store, { threadId, sequence: 1, settledAtMs: now }));
    yield* store.transaction(applySettlement(store, { threadId, sequence: 2, settledAtMs: null }));
    // The cap is used up, and the thread's own sandbox is still there to choose.
    const [listed, ...others] = yield* service.list(owner, { threadId });
    assert.lengthOf(others, 0);
    assert.deepEqual(listed?.available, resources);
    const status = yield* service.bind(owner, { ...bind, target: ref(created) });
    const run = (id: string) =>
      service.dispatch(owner, {
        threadId,
        bindingRevision: status.revision,
        clientRequestId: id,
        operation: { kind: "exec", cwd: ".", command: "serve", detached: true },
      });
    for (const id of ["server", "tests"]) {
      const result = yield* run(id);
      if (result.kind !== "job") return assert.fail("a command must have a tracked job");
      yield* service.cancel(owner, { threadId, jobId: result.job.jobId });
      yield* recordStatus(store, result.job.jobId, { state: "running", handle: "process" });
    }
    // Its subagents work in the same sandbox.
    yield* store.delegations.insert({
      threadId: otherId,
      parentThreadId: threadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [],
      createdAtMs: now,
    });
    const child = yield* service.bind(other, {
      ...bind,
      threadId: otherId,
      target: ref(created),
    });
    const context = yield* service.session(other, { threadId: otherId });
    if (!context) return assert.fail("a bound thread needs a session");
    const attempt = { id: RunAttemptId.make("child"), runId: RunId.make("child") };
    yield* admitRun(store, { ...admission, attempt, binding: context.binding, context });
    yield* service.dispatch(other, {
      threadId: otherId,
      bindingRevision: child.revision,
      clientRequestId: "child",
      operation: { kind: "exec", cwd: ".", command: "check", detached: true },
    });
    // The approved skills came with it. A child reads those it has not turned off.
    const skill = (name: string) =>
      service.dispatch(other, {
        threadId: otherId,
        bindingRevision: child.revision,
        clientRequestId: name,
        operation: { kind: "skill", name, path: "SKILL.md" },
      });
    assert.equal((yield* skill("on")).kind, "content");
    assert.equal((yield* skill("off").pipe(Effect.flip)).reason, "skill_bundle");
    const skills = context.grants.flatMap(({ scope }) =>
      scope.kind === "sandbox" ? [scope.skills] : [],
    );
    assert.deepEqual(skills, [state.skills]);
    const jobs = yield* store.jobs.forTarget(created.targetId);
    assert.lengthOf(jobs, 3);
    for (const { value } of jobs)
      yield* recordStatus(store, value.jobId, { state: "exited", exit: terminated });
    const stop = { threadId, clientRequestId: "stop", target: ref(created) };
    assert.equal((yield* service.stop(owner, stop).pipe(Effect.flip)).code, "busy");
    yield* service.unbind(admin, {
      threadId,
      bindingRevision: status.revision,
      clientRequestId: "return",
    });
    assert.lengthOf(yield* store.holds.forTarget(created.targetId), 1);
    assert.equal((yield* service.stop(owner, stop).pipe(Effect.flip)).code, "busy");
    assert.isTrue(yield* service.working(otherId));
    const occurredAt = yield* DateTime.now;
    yield* recordAttempt(store, { ...attempt, status: "completed", completedAt: null }, occurredAt);
    assert.isFalse(yield* service.working(otherId));
    yield* service.stop(owner, stop);
    assert.lengthOf(yield* store.holds.forTarget(created.targetId), 0);
    assert.deepEqual(yield* spent, [1, 0]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["hourly", "free", "started", "told", "task", "joined", "left"] as const)(
  "stops an unused %s sandbox",
  (price) =>
    Effect.gen(function* () {
      const { ports, state, store, calls, grant } = yield* fixture([]);
      const minute = 60_000;
      const until = now + 240 * minute;
      const previews: Previews = new Map();
      const service = makeController(ports, previews);
      const { policy } = budget;
      const limits = { ...policy, capMicros: 4, endsAtMs: until, maxTtlSeconds: 14_400 };
      yield* service.setBudget(admin, { ...budget, policy: limits });
      const scope = { kind: "create" as const, adapterId: docker.adapterId, products: ["small"] };
      yield* revokeCreate(store);
      yield* store.grants.insert({ ...grant("long", scope), expiresAtMs: until });
      state.hourlyMicros = price === "hourly" ? 1 : null;
      // One that T3 made by itself is given up while idle, also where it costs nothing.
      const byItself = price !== "hourly" && price !== "free";
      const clientRequestId = byItself ? "start:0" : create.clientRequestId;
      const paid = { ...create, clientRequestId, ttlSeconds: 14_400, maxCostMicros: 4 };
      const created = yield* service.create(owner, paid);
      state.targets = [created];
      const { revision } = yield* service.bind(owner, { ...bind, target: ref(created) });
      const thread = { threadId, bindingRevision: revision };
      const started = yield* service.dispatch(owner, {
        ...thread,
        clientRequestId: "service",
        operation: { kind: "service", cwd: ".", command: "serve", port: 3000 },
      });
      if (started.kind !== "job") return assert.fail("a service must have a job");
      yield* recordStatus(store, started.job.jobId, { state: "running", handle: "process" });

      let reachable = true;
      let partly = false;
      let tries = 0;
      const capture: typeof service.capture = (actor, input) => {
        tries++;
        if (!reachable) return Effect.fail(failure("unavailable", "channel"));
        return Effect.map(service.capture(actor, input), (result) =>
          partly && result.kind === "captured"
            ? { ...result, snapshot: { ...result.snapshot, refsLeft: 1 } }
            : result,
        );
      };
      let lost = price === "hourly" ? [threadId] : [];
      const keepAll = () => Effect.sync(() => lost);
      yield* reclaim(ports, previews, new Map(), capture, keepAll).stopUnused.pipe(
        Effect.forkScoped,
      );
      const at = Effect.fnUntraced(function* (minutes: number) {
        for (let time = yield* Clock.currentTimeMillis; time < now + minutes * minute;) {
          const seen = { ...sample, sampledAtMs: time, receivedAtMs: time };
          const cost = { ...docker.cost, validUntilMs: until };
          const live = { lastPingAtMs: time, sample: seen, ...(price !== "hourly" && { cost }) };
          state.targets = state.targets.map((listed) => ({ ...listed, ...live }));
          const row = yield* store.targets.get(created.targetId);
          if (row) yield* store.targets.replace({ ...row.value, ...live }, row.version);
          time += minute / 6;
          yield* TestClock.setTime(time);
        }
        return calls.includes("stop");
      });

      if (price === "task" || price === "joined") {
        yield* store.delegations.insert({
          threadId,
          parentThreadId: otherId,
          runtimeMode: "full-access",
          interactionMode: "default",
          inheritedGrantIds: [],
          createdAtMs: now,
        });
        const run = runOf(threadId, { endedAtMs: now + 10 * minute, outcome: "succeeded" });
        yield* store.runs.insert({ ...run, target: ref(created) });
        assert.isFalse(yield* at(14));
        if (price === "task") return assert.isTrue(yield* at(17));
        if (price === "joined") {
          const { binding } = yield* service.binding(owner, { threadId });
          if (!binding) return assert.fail("the task must have its sandbox");
          const joined = { ...binding, threadId: otherId };
          yield* store.bindings.insert({ threadId: otherId, revision: 1, binding: joined });
        }
        assert.isFalse(yield* at(68));
        assert.isTrue(yield* at(72));
        return;
      }

      if (price === "left") {
        yield* recordStatus(store, started.job.jobId, { state: "exited", exit: terminated });
        assert.isFalse(yield* at(30));
        yield* service.unbind(admin, { ...thread, clientRequestId: "leave" });
        assert.isFalse(yield* at(88));
        assert.isTrue(yield* at(92));
        return;
      }

      // Someone looks at its page. The service alone does not keep it.
      const watching = yield* service
        .tunnel(admin, { threadId, serviceJobId: started.job.jobId, port: 3000 }, Stream.never)
        .pipe(Stream.runDrain, Effect.forkScoped);
      assert.isFalse(yield* at(70));
      yield* Fiber.interrupt(watching);
      // A run too short for any look to see it.
      const run = runOf(threadId, { endedAtMs: now + 80 * minute, outcome: "succeeded" });
      yield* store.runs.insert({ ...run, target: ref(created) });
      assert.isFalse(yield* at(135));
      const [idle] = (yield* service.inventory(admin)).items;
      assert.equal(idle?.idleSinceMs, now + 80 * minute);

      reachable = false;
      assert.equal(tries, 0);
      assert.isFalse(yield* at(142));
      assert.equal(tries, price === "free" ? 0 : 1);
      reachable = true;
      const held = price === "started" || price === "told";
      if (held) {
        // Some of its branches did not fit, so it is not given up.
        partly = true;
        assert.isFalse(yield* at(146));
        assert.equal(tries, 2);
        partly = false;
        const turnEnds = (id: string) =>
          service.capture({ kind: "t3", threadId }, { ...thread, clientRequestId: `turn:${id}` });
        const last = Effect.map(service.binding(owner, { threadId }), (shown) => ({
          digest: shown.binding?.snapshotDigest,
          leftOut: shown.leftOut?.files,
        }));
        state.file = "key.txt";
        yield* turnEnds("wrote");
        const { digest } = yield* last;
        // A file with a saved value never fits. Until a person can know, the save that has it stays.
        const file = { root: 0, path: "key.txt", reason: "name", savedValue: "KEY" } as const;
        state.leftOut = [file];
        assert.isFalse(yield* at(152));
        assert.equal(tries, 3);
        assert.deepEqual(yield* last, { digest, leftOut: [file] });
        if (price === "told") yield* turnEnds("listed it");
        else assert.isFalse(yield* at(206));
        assert.equal((yield* last).digest === digest, price === "started");
      }
      if (price === "hourly") {
        // Files that a job left there can't be saved.
        assert.isFalse(yield* at(146));
        lost = [];
      }
      const ends = { started: 218, told: 158, hourly: 152, free: 146 }[price];
      assert.equal(yield* at(ends), price !== "free");
      if (price === "free") {
        // A fork that still works here keeps it, from its source's agent too.
        const edge = {
          threadId: otherId,
          parentThreadId: threadId,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          inheritedGrantIds: [],
          fork: true,
          createdAtMs: now,
        };
        yield* store.delegations.insert(edge);
        yield* service.bind(other, { ...bind, threadId: otherId, target: ref(created) });
        const early = { threadId, clientRequestId: "early", target: ref(created) };
        assert.equal((yield* service.stop(owner, early).pipe(Effect.flip)).code, "busy");
        let sequence = 0;
        const settle = (id: ThreadId, minutes: number | null) =>
          store.transaction(
            applySettlement(store, {
              threadId: id,
              sequence: ++sequence,
              settledAtMs: minutes === null ? null : now + minutes * minute,
            }),
          );
        yield* settle(threadId, 146);
        assert.isFalse(yield* at(168));
        yield* settle(otherId, 168);
        assert.isFalse(yield* at(187));
        // One of them is taken up again just in time.
        yield* settle(otherId, null);
        assert.isFalse(yield* at(190));
        yield* settle(otherId, 190);
        assert.isFalse(yield* at(209));
        assert.isTrue(yield* at(211));
      }
      const status = yield* service.binding(owner, { threadId });
      assert.equal(status.connection, "stopped");
      assert.equal(status.ended?.reason, price === "free" ? "settled" : "idle");
      assert.isAtLeast(status.ended?.atMs ?? 0, now + 145 * minute);
      // Whoever asks for a sandbox gets no other one without asking again.
      assert.notProperty(status, "continues");
      assert.equal(status.changedSinceSave ?? false, held);
      assert.isNotNull(status.binding?.snapshotDigest);
      assert.lengthOf(yield* store.jobs.forTarget(created.targetId), 0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** Limits that let one sandbox of an hour cost 36,000 micro-dollars, 10 for each second. */
const hourly = {
  ...budget,
  policy: {
    ...budget.policy,
    capMicros: 40_000,
    endsAtMs: now + 7_200_000,
    maxTtlSeconds: 3600,
    rates: [{ adapterId: docker.adapterId, product: "small", hourlyMicros: 36_000 }],
  },
};
const anHour = { ...create, ttlSeconds: 3600, maxCostMicros: 36_000 };

it.effect.each(["stopped", "missing", "no answer", "restarted", "never listed"] as const)(
  "counts only the time that a sandbox ran, once the provider shows its end: %s",
  (how) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      yield* service.setBudget(admin, hourly);
      state.hourlyMicros = 36_000;
      const created = yield* service.create(owner, anHour);
      const spent = Effect.map(store.budget.get(1), (row) => [
        row?.value.reservedMicros,
        row?.value.committedMicros,
        row?.value.providers?.find((one) => one.adapterId === docker.adapterId)?.usedMicros,
      ]);
      const whole = [36_000, 0, 36_000];
      assert.deepEqual(yield* spent, whole);

      yield* TestClock.setTime(now + 200_000);
      if (how === "no answer") state.providerRefuses = failure("unavailable", "provider");
      const stop = { threadId, clientRequestId: "stop", target: ref(created) };
      yield* service.stop(owner, stop).pipe(Effect.exit);
      state.providerRefuses = null;
      // Neither the provider's answer, nor a listing that fails or still shows it, is proof.
      assert.deepEqual(yield* spent, whole);
      yield* reconcile(ports);
      assert.deepEqual(yield* spent, whole);
      for (const status of ["unknown", "failed"] as const) {
        state.targets = [{ ...created, status }];
        yield* reconcile(ports);
        assert.deepEqual(yield* spent, whole);
      }
      state.unlisted = true;
      yield* reconcile(ports);
      assert.deepEqual(yield* spent, whole);
      const second = { ...anHour, clientRequestId: "second" };
      assert.equal((yield* service.create(owner, second).pipe(Effect.flip)).reason, "cap");
      if (how === "restarted") yield* recoverPreparations(store);
      if (how === "missing" || how === "never listed") {
        // Another account's listing succeeds and shows none of these, although they may run.
        if (how === "missing") Object.assign(state, { unlisted: false, targets: [] });
        yield* TestClock.setTime(now + 3_599_999);
        yield* reconcile(ports);
        assert.deepEqual(yield* spent, whole);
        yield* TestClock.setTime(now + 3_600_000);
        yield* reconcile(ports);
        assert.deepEqual(yield* spent, [0, 36_000, 36_000]);
        return;
      }

      yield* TestClock.setTime(now + 300_001);
      state.unlisted = false;
      state.targets = [{ ...created, status: "stopped" }];
      yield* reconcile(ports);
      // 301 seconds: one that has begun counts as a whole one.
      assert.deepEqual(yield* spent, [0, 3010, 3010]);
      yield* TestClock.setTime(now + 900_000);
      yield* reconcile(ports);
      assert.deepEqual(yield* spent, [0, 3010, 3010]);
      state.createdName = "second";
      yield* service.create(owner, second);
      assert.deepEqual(yield* spent, [36_000, 3010, 39_010]);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([60_000, 40_000])(
  "counts a sandbox that runs past its time until it has stopped, up to a total of %i",
  (capMicros) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      yield* service.setBudget(admin, { ...hourly, policy: { ...hourly.policy, capMicros } });
      state.hourlyMicros = 36_000;
      const created = yield* service.create(owner, anHour);
      const at = (seconds: number) =>
        Effect.gen(function* () {
          const atMs = now + seconds * 1000;
          yield* TestClock.setTime(atMs);
          yield* reconcile(ports);
          const { value } = (yield* store.budget.get(1))!;
          const { sandboxes } = yield* quotaUse(store, atMs);
          return [value.reservedMicros, value.committedMicros, sandboxes];
        });
      const upTo = (micros: number) => Math.min(capMicros, micros);
      assert.deepEqual(yield* at(3599), [36_000, 0, 1]);
      // A minute more than a listing shows, so that nothing takes that money until the next one.
      state.targets = [{ ...created, status: "unknown" }];
      assert.deepEqual(yield* at(3600), [36_600, 0, 1]);
      state.targets = [created];
      assert.deepEqual(yield* at(4200), [upTo(42_600), 0, 1]);
      state.unlisted = true;
      assert.deepEqual(yield* at(5099), [upTo(42_600), 0, 1]);
      // Nobody has heard of it for 15 minutes, so only its money waits for what became of it.
      assert.deepEqual(yield* at(5100), [upTo(42_600), 0, 0]);
      state.unlisted = false;
      assert.deepEqual(yield* at(5101), [upTo(51_610), 0, 1]);
      state.targets = [{ ...created, status: "stopped" }];
      assert.deepEqual(yield* at(5130), [0, upTo(51_300), 0]);
    }).pipe(Effect.provide(layer)),
);

it.effect("can stop a sandbox again whose stop came to nothing", () =>
  Effect.gen(function* () {
    const { ports, service, calls, store } = yield* fixture([]);
    yield* service.setBudget(admin, hourly);
    const created = yield* service.create(owner, { ...anHour, maxCostMicros: 36_000 });
    const status = reconcile(ports).pipe(
      Effect.andThen(store.targets.get(created.targetId)),
      Effect.map((row) => row?.value.status),
    );
    const stop = { threadId, clientRequestId: "stop", target: ref(created) };
    yield* service.stop(owner, stop);
    yield* TestClock.setTime(now + 299_999);
    assert.equal(yield* status, "stopping");
    yield* TestClock.setTime(now + 300_000);
    assert.equal(yield* status, "running");
    yield* service.stopSandbox(admin, { target: ref(created), clientRequestId: "again" });
    assert.lengthOf(
      calls.filter((call) => call === "stop"),
      2,
    );
    assert.equal(yield* status, "stopping");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["this machine", "a linked one"] as const)(
  "looks until a sandbox has stopped before its provider is removed: %s",
  (where) =>
    Effect.gen(function* () {
      const { service, state, store } = yield* fixture([]);
      yield* service.setBudget(admin, hourly);
      state.hourlyMicros = 36_000;
      const made = yield* service.create(owner, anHour);
      const environmentId =
        where === "this machine" ? made.environmentId : EnvironmentId.make("linked");
      const adapter = (yield* store.adapters.get(made.adapterId))!;
      yield* store.adapters.replace({ ...adapter.value, environmentId }, adapter.version);
      const row = (yield* store.targets.get(made.targetId))!;
      yield* store.targets.replace({ ...row.value, environmentId }, row.version);
      state.targets = [{ ...made, environmentId }];
      yield* TestClock.setTime(now + 100_000);
      const removal = yield* Effect.forkChild(
        service.removeProvider(admin, {
          clientRequestId: "remove",
          adapterId: made.adapterId,
          expectedRevision: adapter.value.revision,
          stopRunning: true,
          withoutSaving: [threadId],
        }),
      );
      yield* TestClock.adjust("5 seconds");
      state.targets = [{ ...made, environmentId, status: "stopped" }];
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(removal);
      const { value } = (yield* store.budget.get(1))!;
      assert.deepEqual([value.reservedMicros, value.committedMicros], [0, 1100]);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["still runs", "can't be asked"] as const)(
  "keeps a provider until its sandbox past its time is gone or a person says so: %s",
  (how) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      yield* service.setBudget(admin, {
        ...hourly,
        policy: { ...hourly.policy, capMicros: 100_000 },
      });
      state.hourlyMicros = 36_000;
      const first = yield* service.create(owner, anHour);
      const { adapterId } = first;
      state.createdName = "second";
      const second = yield* service.create(owner, { ...anHour, clientRequestId: "second" });
      yield* TestClock.setTime(now + 3_700_000);
      yield* reconcile(ports);
      yield* TestClock.adjust("1 second");
      if (how === "can't be asked") {
        state.unlisted = true;
        state.providerRefuses = failure("denied", "provider");
      }
      const { revision } = (yield* store.adapters.get(adapterId))!.value;
      const remove = Effect.fnUntraced(function* (overdueGone: ReadonlyArray<ComputeTargetId>) {
        const removal = yield* service
          .removeProvider(admin, {
            clientRequestId: `after ${overdueGone.length}`,
            adapterId,
            expectedRevision: revision,
            stopRunning: true,
            overdueGone,
          })
          .pipe(Effect.forkChild);
        while (!removal.pollUnsafe()) yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(removal);
      });
      const removed = Effect.map(store.adapters.get(adapterId), (row) => row!.value.removed);
      const agreed: ComputeTargetId[] = [];
      const listed = how === "still runs" && { listed: true as const };
      for (const asked of listed ? [[first], [second]] : [[first, second]]) {
        const { overdue } = yield* remove(agreed).pipe(Effect.flip);
        assert.deepEqual(
          overdue,
          asked.map(({ targetId, name }) => ({ targetId, name, ...listed })),
        );
        assert.isUndefined(yield* removed);
        agreed.push(...asked.map(({ targetId }) => targetId));
      }
      yield* remove(agreed);
      assert.isTrue(yield* removed);
      yield* reconcile(ports);
      assert.lengthOf(yield* store.operations.unsettled(), 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("leaves a sandbox alone that was counted in full before", () =>
  Effect.gen(function* () {
    const { ports, service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, hourly);
    state.hourlyMicros = 36_000;
    const created = yield* service.create(owner, anHour);
    const [receipt] = yield* store.operations.unsettled();
    if (!receipt) return assert.fail("a create must be settled later");
    const { unsettled: _, ...earlier } = receipt.value;
    yield* store.operations.replace(earlier, receipt.version);
    const row = (yield* store.budget.get(1))!;
    const counted = { ...row.value, reservedMicros: 0, committedMicros: 36_000 };
    yield* store.budget.replace(counted, row.version);
    yield* TestClock.setTime(now + 300_000);
    state.targets = [{ ...created, status: "stopped" }];
    yield* reconcile(ports);
    assert.deepEqual((yield* store.budget.get(1))?.value, counted);
  }).pipe(Effect.provide(layer)),
);

const inMonths = (months: number) =>
  DateTime.toEpochMillis(DateTime.add(DateTime.makeUnsafe(now), { months }));
/** One such sandbox fits at a time, and the spending starts again every month from now. */
const monthly = { ...hourly, monthlyFromMs: now };
const spending = (store: ComputeStore.ComputeStore["Service"]) =>
  Effect.map(store.budget.get(1), (row) => [
    row?.value.reservedMicros,
    row?.value.committedMicros,
    row?.value.providers?.find((one) => one.adapterId === docker.adapterId)?.usedMicros,
  ]);

it("finds the month of a moment, also from a day that not every month has", () => {
  const at = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));
  const from = at("2027-01-31T05:00:00Z");
  for (const [moment, start, end] of [
    ["2027-01-31T05:00:00Z", "2027-01-31T05:00:00Z", "2027-02-28T05:00:00Z"],
    ["2027-02-28T04:59:59Z", "2027-01-31T05:00:00Z", "2027-02-28T05:00:00Z"],
    ["2027-02-28T05:00:00Z", "2027-02-28T05:00:00Z", "2027-03-31T05:00:00Z"],
    ["2028-03-01T00:00:00Z", "2028-02-29T05:00:00Z", "2028-03-31T05:00:00Z"],
  ] as const)
    assert.deepEqual(monthAt(from, at(moment)), { startsAtMs: at(start), endsAtMs: at(end) });
});

it.effect.each(["seen", "off", "off for months"] as const)(
  "counts a sandbox that runs into the next month in each for its time there: %s",
  (how) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      yield* service.setBudget(admin, monthly);
      state.hourlyMicros = 36_000;
      const turn = inMonths(1);
      yield* TestClock.setTime(turn - 600_000);
      const created = yield* service.create(owner, anHour);
      assert.deepEqual(yield* spending(store), [36_000, 0, 36_000]);
      if (how === "seen") {
        yield* TestClock.setTime(turn);
        const { budget: seen } = yield* service.inventory(admin);
        assert.deepInclude(seen?.policy, { startsAtMs: turn, endsAtMs: inMonths(2), revision: 1 });
        assert.deepEqual(yield* spending(store), [30_000, 0, 30_000]);
        const second = { ...anHour, clientRequestId: "second" };
        assert.equal((yield* service.create(owner, second).pipe(Effect.flip)).reason, "cap");
      }
      const back = how === "off for months" ? inMonths(3) : turn + 300_000;
      yield* TestClock.setTime(back);
      state.targets = [{ ...created, status: "stopped" }];
      yield* reconcile(ports);
      const here = how === "off for months" ? 0 : 3000;
      assert.deepEqual(yield* spending(store), [0, here, here]);
      assert.equal(
        (yield* store.budget.get(1))?.value.policy.startsAtMs,
        how === "off for months" ? inMonths(3) : turn,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { how: "by itself, that T3 was off for", capMicros: 100_000, byHand: false },
  { how: "by hand, that T3 was off for", capMicros: 100_000, byHand: true },
  { how: "by itself, from a full total", capMicros: 36_000, byHand: false },
  { how: "by hand, from a full total", capMicros: 36_000, byHand: true },
])(
  "keeps nothing reserved for a sandbox that ran past its time into a period begun $how",
  ({ capMicros, byHand }) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      const turn = inMonths(1);
      const from = byHand ? hourly : monthly;
      const policy = { ...from.policy, capMicros, endsAtMs: turn };
      yield* service.setBudget(admin, { ...from, policy });
      state.hourlyMicros = 36_000;
      yield* TestClock.setTime(turn - 4_200_000);
      const created = yield* service.create(owner, anHour);
      if (capMicros === 36_000) {
        yield* TestClock.setTime(turn - 300_000);
        state.targets = [created];
        yield* reconcile(ports);
        assert.deepEqual(yield* spending(store), [36_000, 0, 36_000]);
      }
      yield* TestClock.setTime(turn + 300_000);
      if (byHand)
        yield* service.setBudget(admin, {
          clientRequestId: "next period",
          expectedRevision: 1,
          policy: { ...policy, revision: 2, startsAtMs: turn, endsAtMs: inMonths(2) },
        });
      state.targets = [created];
      yield* reconcile(ports);
      // Five minutes of this period, and the one until the next listing.
      assert.deepEqual(yield* spending(store), [3600, 0, 3600]);
      yield* TestClock.setTime(turn + 330_000);
      state.targets = [{ ...created, status: "stopped" }];
      yield* reconcile(ports);
      assert.deepEqual(yield* spending(store), [0, 3300, 3300]);
    }).pipe(Effect.provide(layer)),
);

it.effect("never passes the cap when two sandboxes start as a month begins", () =>
  Effect.gen(function* () {
    const { ports, service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, monthly);
    state.hourlyMicros = 36_000;
    const spent = yield* service.create(owner, anHour);
    yield* TestClock.setTime(now + 3_600_000);
    state.targets = [{ ...spent, status: "stopped" }];
    yield* reconcile(ports);
    const turn = inMonths(1);
    const start = (id: string) =>
      service.create(owner, { ...anHour, clientRequestId: id }).pipe(Effect.result);
    yield* TestClock.setTime(turn - 1);
    assert.isTrue(Result.isFailure(yield* start("early")));
    assert.deepEqual(yield* spending(store), [0, 36_000, 36_000]);

    yield* TestClock.setTime(turn);
    state.createdName = "next";
    const both = yield* Effect.all([start("one"), start("two")], { concurrency: "unbounded" });
    const refused = both.flatMap((one) => (Result.isFailure(one) ? [one.failure.reason] : []));
    assert.deepEqual(refused, ["cap"]);
    assert.deepEqual(yield* spending(store), [36_000, 0, 36_000]);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a provider's own month without touching what everything has spent", () =>
  Effect.gen(function* () {
    const { ports, service, state, store } = yield* fixture([]);
    const policy = { ...hourly.policy, capMicros: 100_000, endsAtMs: inMonths(5) };
    yield* service.setBudget(admin, { ...hourly, policy });
    const row = (yield* store.budget.get(1))!;
    const own = { adapterId: docker.adapterId, usedMicros: 0, capMicros: 40_000 };
    yield* store.budget.replace(
      { ...row.value, providers: [{ ...own, monthlyFromMs: now }] },
      row.version,
    );
    state.hourlyMicros = 36_000;
    const turn = inMonths(1);
    yield* TestClock.setTime(turn - 600_000);
    const created = yield* service.create(owner, anHour);
    const second = { ...anHour, clientRequestId: "second" };
    assert.equal((yield* service.create(owner, second).pipe(Effect.flip)).reason, "cap");
    yield* TestClock.setTime(turn + 300_000);
    state.targets = [{ ...created, status: "stopped" }];
    yield* reconcile(ports);
    assert.deepEqual(yield* spending(store), [0, 9000, 3000]);
    state.createdName = "second";
    yield* service.create(owner, second);
    assert.deepEqual(yield* spending(store), [36_000, 9000, 39_000]);
  }).pipe(Effect.provide(layer)),
);

it.effect("gives nothing back when a cap is set to every month, moved or ended", () =>
  Effect.gen(function* () {
    const { ports, service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, hourly);
    state.hourlyMicros = 36_000;
    const created = yield* service.create(owner, anHour);
    yield* TestClock.setTime(now + 3_600_000);
    state.targets = [{ ...created, status: "stopped" }];
    yield* reconcile(ports);
    let revision = 1;
    const set = (monthlyFromMs?: number | null) =>
      service.setBudget(admin, {
        clientRequestId: `set ${revision} ${monthlyFromMs}`,
        expectedRevision: revision,
        policy: { ...hourly.policy, revision: revision + 1 },
        ...(monthlyFromMs !== undefined && { monthlyFromMs }),
      });
    const spent = [0, 36_000, 36_000];
    const saved = yield* set(now);
    assert.deepInclude(saved, { monthlyFromMs: now });
    assert.deepInclude(saved.policy, { startsAtMs: now, endsAtMs: inMonths(1) });
    assert.deepEqual(yield* spending(store), spent);
    revision++;
    // Someone who doesn't know the choice leaves it as it is.
    assert.equal((yield* set()).policy.endsAtMs, inMonths(1));
    revision++;
    const day = 86_400_000;
    yield* TestClock.setTime(now + 2 * day);
    // The app's clock may be a little ahead.
    assert.equal((yield* set(now + 2 * day + 180_000)).monthlyFromMs, now + 2 * day);
    assert.deepEqual(yield* spending(store), spent);
    revision++;
    yield* TestClock.setTime(inMonths(1) + day);
    yield* reconcile(ports);
    yield* service.inventory(admin);
    assert.deepEqual(yield* spending(store), spent);
    for (const wrong of [now, inMonths(1) + 2 * day])
      assert.equal((yield* set(wrong).pipe(Effect.flip)).reason, "policy");
    const ended = yield* service.setBudget(admin, {
      clientRequestId: "ended",
      expectedRevision: revision,
      policy: { ...hourly.policy, revision: revision + 1, endsAtMs: inMonths(4) },
      monthlyFromMs: null,
    });
    assert.notProperty(ended, "monthlyFromMs");
    yield* TestClock.setTime(inMonths(3));
    yield* service.inventory(admin);
    assert.deepEqual(yield* spending(store), spent);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["a date", "every month"] as const)(
  "starts a period that is over again with %s, and counts what still runs from its end",
  (kind) =>
    Effect.gen(function* () {
      const { ports, service, state, store } = yield* fixture([]);
      const end = now + 7_200_000;
      yield* service.setBudget(admin, hourly);
      state.hourlyMicros = 36_000;
      const first = yield* service.create(owner, { ...anHour, ttlSeconds: 1000 });
      yield* TestClock.setTime(now + 1_000_000);
      state.targets = [{ ...first, status: "stopped" }];
      yield* reconcile(ports);
      yield* TestClock.setTime(end - 1_800_000);
      state.createdName = "second";
      const second = yield* service.create(owner, {
        ...anHour,
        clientRequestId: "second",
        ttlSeconds: 1800,
      });
      assert.deepEqual(yield* spending(store), [18_000, 10_000, 28_000]);
      // It runs past the end, of which T3 still hears.
      yield* TestClock.setTime(end + 600_000);
      yield* reconcile(ports);
      const saved = yield* service.setBudget(admin, {
        clientRequestId: "next period",
        expectedRevision: 1,
        policy: {
          ...hourly.policy,
          revision: 2,
          capMicros: 7000,
          startsAtMs: end + 600_000,
          endsAtMs: inMonths(2),
        },
        ...(kind === "every month" && { monthlyFromMs: end }),
      });
      assert.equal(saved.countsFromMs, end);
      assert.deepEqual(yield* spending(store), [6600, 0, 6600]);
      yield* TestClock.setTime(end + 620_000);
      state.targets = [{ ...second, status: "stopped" }];
      yield* reconcile(ports);
      assert.deepEqual(yield* spending(store), [0, 6200, 6200]);
    }).pipe(Effect.provide(layer)),
);

it.effect("counts again after the clock was ahead, once the limits are saved", () =>
  Effect.gen(function* () {
    const { ports, service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, monthly);
    state.hourlyMicros = 36_000;
    const created = yield* service.create(owner, anHour);
    const row = (yield* store.budget.get(1))!;
    const start = inMonths(1);
    yield* store.budget.replace(
      {
        ...row.value,
        policy: { ...row.value.policy, startsAtMs: start, endsAtMs: inMonths(2) },
        reservedMicros: 0,
        countsFromMs: start,
        providers: [{ adapterId: docker.adapterId, usedMicros: 0, countsFromMs: start }],
      },
      row.version,
    );
    const saved = yield* service.setBudget(admin, {
      clientRequestId: "repair",
      expectedRevision: 1,
      policy: { ...hourly.policy, revision: 2, startsAtMs: start, endsAtMs: inMonths(2) },
      monthlyFromMs: null,
    });
    assert.equal(saved.policy.startsAtMs, now);
    assert.deepEqual(yield* spending(store), [36_000, 0, 36_000]);
    yield* TestClock.setTime(now + 300_000);
    state.targets = [{ ...created, status: "stopped" }];
    yield* reconcile(ports);
    assert.deepEqual(yield* spending(store), [0, 3000, 3000]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a reservation of its own until its work is over", () =>
  Effect.gen(function* () {
    const until = now + 3_600_000;
    const { service, store } = yield* fixture([
      {
        ...docker,
        cost: { kind: "metered", rateRevision: 1, hourlyMicros: 36_000, validUntilMs: until },
      },
    ]);
    yield* service.setBudget(admin, hourly);
    const spent = Effect.map(store.budget.get(1), (row) => [
      row?.value.reservedMicros,
      row?.value.committedMicros,
    ]);
    const lease = yield* service.lease(owner, {
      threadId,
      target: ref(docker),
      clientRequestId: "dedicated",
      ttlSeconds: 3600,
      maxCostMicros: 36_000,
    });
    const { revision } = yield* service.bind(owner, { ...bind, holdId: lease.holdId });
    const { holdId } = lease;
    const started = yield* service.dispatch(owner, {
      threadId,
      bindingRevision: revision,
      clientRequestId: "start",
      holdId,
      operation: { kind: "exec", cwd: "/src", command: "check", detached: true },
    });
    if (started.kind !== "job") return assert.fail("a command must have a tracked job");
    yield* TestClock.setTime(now + 60_000);
    yield* recordStatus(store, started.job.jobId, { state: "exited", exit: terminated });
    yield* service.inventory(admin);
    // The thread still has the sandbox to itself.
    assert.deepEqual(yield* spent, [36_000, 0]);
    yield* TestClock.setTime(now + 100_000);
    yield* service.release(owner, { threadId, holdId, clientRequestId: "release" });
    yield* service.inventory(admin);
    assert.deepEqual(yield* spent, [0, 1000]);
  }).pipe(Effect.provide(layer)),
);

const paidStarts = Effect.fn("compute.paidStarts")(function* () {
  const made = yield* fixture([]);
  const { service, store, state, added, grant } = made;
  yield* store.grants.insert(
    grant("boat", { kind: "create", adapterId: boat.adapterId, products: ["small"] }),
  );
  yield* service.setBudget(admin, {
    ...hourly,
    policy: {
      ...hourly.policy,
      capMicros: 1_000_000,
      quota: { cpuMillicores: 100_000, memoryBytes: 1000 * GIB, diskBytes: 1000 * GIB },
    },
  });
  added.used.set("machine", now + 60_000);
  added.prices.set("machine", 30_000);
  state.hourlyMicros = 60;
  const save = (change: Partial<ComputeSaveProviderInput>) =>
    Effect.gen(function* () {
      const { revision } = (yield* store.adapters.get(boat.adapterId))!.value;
      const { providers } = yield* service.saveProvider(admin, {
        clientRequestId: `save ${revision}`,
        adapterId: boat.adapterId,
        expectedRevision: revision,
        provider: "boat",
        name: "Boat",
        enabled: true,
        sizes: [{ product: "small" }],
        createWithoutAsking: false,
        capMicros: 100_000,
        ...change,
      });
      return providers.find((one) => one.adapterId === boat.adapterId);
    });
  let count = 0;
  const createFor = (maxStartMicros?: number) =>
    Effect.suspend(() => {
      state.createdName = `made ${++count}`;
      return service.create(owner, {
        ...create,
        clientRequestId: `create ${count}`,
        adapterId: boat.adapterId,
        ttlSeconds: 3600,
        maxCostMicros: 60,
        ...(maxStartMicros && { maxStartMicros }),
      });
    });
  /** What counts at the provider, and what its extra starts cost this month. */
  const spent = Effect.gen(function* () {
    const budget = (yield* store.budget.get(1))!.value;
    const own = budget.providers?.find((one) => one.adapterId === boat.adapterId);
    assert.equal(budget.reservedMicros + budget.committedMicros, own?.usedMicros);
    return [own?.usedMicros, (yield* save({}))?.setup?.extraStarts?.usedMicros];
  });
  return { ...made, save, createFor, spent };
});

it.effect("pays for a start beyond the plan only inside each of its limits", () =>
  Effect.gen(function* () {
    const { save, createFor, spent, added } = yield* paidStarts();
    const refused = (maxStartMicros = 30_000) =>
      Effect.map(Effect.flip(createFor(maxStartMicros)), ({ code, reason, extraStart }) => {
        assert.deepEqual([code, reason], ["busy", "rate"]);
        return extraStart;
      });
    const off = yield* save({});
    assert.deepInclude(off, { state: "no_starts" });
    assert.isNull(off?.setup?.extraStarts?.limits);
    assert.isUndefined(yield* refused());
    const extraStarts = { maxMicros: 50_000, capMicros: 70_000 };
    assert.deepInclude(yield* save({ extraStarts }), { state: "ready" });
    // Whoever asked has not seen that price.
    assert.deepEqual((yield* Effect.flip(createFor())).extraStart, { micros: 30_000 });
    assert.deepEqual(yield* refused(29_999), { micros: 30_000 });
    assert.deepEqual(yield* spent, [0, 0]);

    yield* createFor(30_000);
    assert.deepEqual(yield* spent, [30_060, 30_000]);
    added.prices.set("machine", 50_001);
    assert.deepEqual(yield* refused(100_000), {
      micros: 50_001,
      limit: { kind: "price", usedMicros: 0, limitMicros: 50_000 },
    });
    added.prices.set("machine", 30_000);
    yield* createFor(30_000);
    assert.deepEqual(yield* refused(), {
      micros: 30_000,
      limit: { kind: "month", usedMicros: 60_000, limitMicros: 70_000 },
    });
    // An app that doesn't know the choice leaves it as it is.
    yield* save({ capMicros: 80_000 });
    yield* save({ extraStarts: { ...extraStarts, capMicros: 1_000_000 }, capMicros: 80_000 });
    assert.deepEqual(yield* refused(), {
      micros: 30_000,
      // The hours of the one that is asked for count already.
      limit: { kind: "spending", usedMicros: 60_180, limitMicros: 80_000 },
    });
    assert.deepEqual(yield* spent, [60_120, 60_000]);
    yield* TestClock.setTime(Date.UTC(1970, 1, 1));
    assert.equal((yield* spent)[1], 0);
    assert.isNull((yield* save({ extraStarts: null }))?.setup?.extraStarts?.limits);
  }).pipe(Effect.provide(layer)),
);

it.effect("lets only one of two starts at once have the last of a month's money", () =>
  Effect.gen(function* () {
    const { save, createFor, spent } = yield* paidStarts();
    yield* save({ extraStarts: { maxMicros: 50_000, capMicros: 50_000 } });
    const both = yield* Effect.forEach([1, 2], () => Effect.result(createFor(30_000)), {
      concurrency: 2,
    });
    const failures = both.flatMap((one) => (Result.isFailure(one) ? [one.failure] : []));
    assert.deepEqual(
      failures.map(({ extraStart }) => extraStart?.limit?.kind),
      ["month"],
    );
    assert.deepEqual(yield* spent, [30_060, 30_000]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a paid start unless it was refused or never asked for", () =>
  Effect.gen(function* () {
    const { save, createFor, spent, state, store, ports } = yield* paidStarts();
    yield* save({ extraStarts: { maxMicros: 50_000, capMicros: 500_000 } });
    state.providerRefuses = failure("unavailable", "quota");
    yield* Effect.flip(createFor(30_000));
    assert.deepEqual(yield* spent, [0, 0]);
    state.providerRefuses = null;
    state.unknown = true;
    assert.equal((yield* Effect.flip(createFor(30_000))).code, "outcome_unknown");
    assert.deepEqual(yield* spent, [30_060, 30_000]);
    yield* recoverCreates(ports);
    assert.deepEqual(yield* spent, [30_060, 30_000]);
    // Not listed yet, it can still turn up, and then Boat keeps the price of its start.
    state.unknown = false;
    yield* recoverCreates(ports);
    assert.deepEqual(yield* spent, [30_000, 30_000]);
    state.unknown = true;
    yield* Effect.flip(createFor(30_000));
    assert.deepEqual(yield* spent, [60_060, 60_000]);
    state.recovers = failure("not_found", "storage");
    yield* recoverCreates(ports);
    assert.deepEqual(yield* spent, [30_000, 30_000]);
    Object.assign(state, { unknown: false, recovers: null });

    // One that was made keeps its price, however short it ran.
    const created = yield* createFor(30_000);
    yield* TestClock.setTime(now + 60_000);
    state.targets = [{ ...created, status: "stopped" }];
    yield* reconcile(ports);
    assert.deepEqual(yield* spent, [60_001, 60_000]);
    assert.equal((yield* store.budget.get(1))?.value.reservedMicros, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("uses every included start before one that costs money, and says what that costs", () =>
  Effect.gen(function* () {
    const { service, start, store, state, added } = yield* byBoth();
    added.accounts.set(boat.adapterId, "work");
    added.used.set("work", now + 60_000);
    added.prices.set("work", 30_000);
    const { value, version } = (yield* store.budget.get(1))!;
    yield* store.budget.replace(
      {
        ...value,
        policy: { ...value.policy, capMicros: 1_000_000 },
        providers: [
          {
            adapterId: boat.adapterId,
            usedMicros: 0,
            extraStarts: { maxMicros: 50_000, capMicros: 100_000 },
          },
          { adapterId: docker.adapterId, usedMicros: 0 },
        ],
      },
      version,
    );
    const next = Effect.map(service.advise(owner, { threadId }), (advice) => advice.new);
    assert.deepInclude(yield* next, { provider: "sbx" });
    assert.equal((yield* start).provider, "sbx");
    added.used.set("machine", now + 60_000);
    assert.deepInclude(yield* next, { provider: "boat", startUsd: 0.03, maxStartMicros: 30_000 });
    Object.assign(state, { silent: "sbx", createdName: "paid" });
    const reserved = Effect.map(store.budget.get(1), (row) => row!.value.reservedMicros);
    const third = service.startSandbox({
      threadId: thirdId,
      source: { commit: "a".repeat(40) },
      onProgress: () => Effect.void,
    });
    // Cancelled while it waits for its turn, it pays nothing and makes nothing.
    const waiting = yield* Deferred.make<void>();
    const turn = yield* Deferred.make<void>();
    state.whileWaiting = Effect.andThen(Deferred.succeed(waiting, undefined), Deferred.await(turn));
    const fiber = yield* Effect.forkChild(third);
    yield* Deferred.await(waiting);
    yield* Fiber.interrupt(fiber);
    yield* Deferred.succeed(turn, undefined);
    state.whileWaiting = Effect.void;
    const made = Effect.sync(() => state.targets.filter(({ name }) => name === "paid").length);
    assert.equal((yield* third).provider, "boat");
    assert.equal(yield* made, 1);
    assert.isAtLeast(yield* reserved, 30_000);
    assert.isBelow(yield* reserved, 60_000);
  }).pipe(Effect.provide(layer)),
);

it.effect("takes any size without a paid start first, and pays once for what was asked for", () =>
  Effect.gen(function* () {
    const { service, store, state, added, calls } = yield* byBoth();
    added.accounts.set(boat.adapterId, "work");
    added.used.set("work", now + 60_000);
    added.prices.set("work", 30_000);
    const setQuota = Effect.fnUntraced(function* (cpus: number) {
      const { value, version } = (yield* store.budget.get(1))!;
      const quota = {
        cpuMillicores: cpus * 1000,
        memoryBytes: cpus * 2 * GIB,
        diskBytes: 100 * GIB,
      };
      const rate = { adapterId: boat.adapterId, hourlyMicros: 1 };
      const rates = [
        { ...rate, adapterId: docker.adapterId, product: "small" },
        { ...rate, product: "small" },
        { ...rate, product: "default", hourlyMicros: 2 },
      ];
      const next = {
        ...value,
        policy: { ...value.policy, capMicros: 1_000_000, quota, rates },
        providers: [
          {
            usedMicros: 0,
            ...value.providers?.find((one) => one.adapterId === boat.adapterId),
            adapterId: boat.adapterId,
            extraStarts: { maxMicros: 50_000, capMicros: 100_000 },
          },
          { adapterId: docker.adapterId, usedMicros: 0 },
        ],
      };
      yield* store.budget.replace(next, version);
    });
    const start = (id: ThreadId) =>
      service.startSandbox({
        threadId: id,
        source: { commit: "a".repeat(40) },
        onProgress: () => Effect.void,
      });
    const sizes = Effect.map(store.operations.provisions(now), (rows) =>
      rows.map(({ value }) => (value.quote?.resources.cpuMillicores ?? 0) / 1000),
    );
    const asks = () => calls.splice(0).filter((call) => /create|paid/.test(call));
    // The full size leaves no room for another, so both providers come down to the smaller one.
    yield* setQuota(5);
    assert.equal((yield* start(threadId)).provider, "sbx");
    assert.deepEqual(yield* sizes, [2]);
    assert.deepEqual(asks(), ["create", "create"]);

    // One without an answer keeps its place.
    yield* setQuota(7);
    Object.assign(state, { silent: "sbx", createdName: "paid" });
    const third = yield* start(thirdId);
    assert.equal(third.provider, "boat");
    // Once without paying at each, then once more where it can be paid for.
    assert.deepEqual(asks(), ["create", "create", "create", "paid for small"]);
    assert.equal((yield* store.operations.paidStarts(boat.adapterId, 0)).length, 1);

    yield* setQuota(40);
    const asked = { cpuMillicores: 4000, memoryBytes: 8 * GIB, diskBytes: 10 * GIB };
    const next = Effect.map(
      service.advise(owner, { threadId, resources: asked }),
      (advice) => advice.new,
    );
    assert.deepInclude(yield* next, { provider: "sbx", resources: asked });
    added.used.set("machine", now + 60_000);
    assert.deepInclude(yield* next, {
      provider: "boat",
      product: "default",
      maxStartMicros: 30_000,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  "paid",
  "with a start that cost money",
  "allowed a day",
  "over the cap",
  "refused",
  "without an answer",
  "unreachable",
  "settled",
  "quiet",
] as const)("gives a sandbox in use more time, up to a week and within the limits: %s", (how) =>
  Effect.gen(function* () {
    const { ports, service, start, state, store, calls, requests } = yield* roomy;
    const hour = 3_600_000;
    const longest = how === "allowed a day" ? 24 : 7 * 24;
    const { policy } = nextBudget;
    yield* service.setBudget(admin, {
      ...nextBudget,
      clientRequestId: "ten days",
      expectedRevision: 2,
      policy: {
        ...policy,
        revision: 3,
        // Four hours cost 8, and each one after that 2.
        capMicros: how === "over the cap" ? 9 : 1000,
        endsAtMs: now + 240 * hour,
        maxTtlSeconds: (how === "allowed a day" ? 24 : 240) * 3600,
        quota: { cpuMillicores: 20_000, memoryBytes: 40 * GIB, diskBytes: 100 * GIB },
      },
    });
    const raise = Effect.fnUntraced(function* (change: Partial<ComputeBudget["policy"]>) {
      const { value } = (yield* store.budget.get(1))!;
      const { revision } = value.policy;
      yield* service.setBudget(admin, {
        clientRequestId: `limits ${revision + 1}`,
        expectedRevision: revision,
        policy: { ...value.policy, ...change, revision: revision + 1 },
      });
    });
    state.hourlyMicros = 1;
    yield* start(threadId);
    const { binding, revision: bindingRevision } = yield* service.binding(owner, { threadId });
    const { target } = binding!;
    const beyond = how === "with a start that cost money" ? 100 : 0;
    if (beyond) {
      const [made] = yield* store.operations.ofTarget(target.targetId);
      const { quote } = made!.value;
      const reservedMicros = quote!.reservedMicros + beyond;
      const paid = { ...quote!, reservedMicros, start: { micros: beyond, atMs: now } };
      yield* store.operations.replace({ ...made!.value, quote: paid }, made!.version);
      const row = (yield* store.budget.get(1))!;
      yield* store.budget.replace({ ...row.value, reservedMicros }, row.version);
    }
    const at = Effect.fnUntraced(function* (hours: number) {
      const time = Math.round(now + hours * hour);
      if (how !== "unreachable") yield* answersAt(store, time, target.targetId);
      yield* TestClock.setTime(time);
      const { value } = (yield* store.targets.get(target.targetId))!;
      const { committedMicros, reservedMicros } = (yield* store.budget.get(1))!.value;
      return [(value.expiresAtMs! - now) / hour, reservedMicros - beyond, committedMicros];
    });
    const work = Effect.fnUntraced(function* (clientRequestId: string, endsAfter = longest) {
      const time = yield* Clock.currentTimeMillis;
      const { value, version } = (yield* store.targets.get(target.targetId))!;
      const seen = { ...sample, sampledAtMs: time, receivedAtMs: time };
      const live = { ...value, channelReady: true, lastPingAtMs: time, sample: seen };
      yield* store.targets.replace(live, version);
      yield* service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId,
        operation: { kind: "exec", cwd: ".", command: "build" },
      });
      const { command } = requests.at(-1)!;
      assert.deepInclude(command, { kind: "dispatch", expiresAtMs: now + endsAfter * hour });
    });
    if (how !== "quiet") yield* work("first");
    if (how === "settled") {
      const settled = { threadId, sequence: 1, settledAtMs: now };
      yield* store.transaction(applySettlement(store, settled));
    }
    const refusals: Refusals = new Map();
    const looking = Effect.suspend(
      () =>
        reclaim(
          ports,
          new Map(),
          new Map(),
          () => Effect.fail(failure("unavailable", "channel")),
          () => Effect.succeed([]),
          refusals,
        ).stopUnused,
    ).pipe(Effect.forkScoped);
    yield* looking;
    const told = makeController(ports, undefined, refusals).binding(owner, { threadId });
    const asked = () => calls.filter((call) => call.startsWith("extend"));

    assert.deepEqual(yield* at(1.9), [4, 8, 0]);
    assert.lengthOf(asked(), 0);
    if (how === "refused") state.providerRefuses = failure("unavailable", "quota");
    if (how === "without an answer") state.unknown = true;
    const after = yield* at(2.05);
    // A restart forgets how long nobody has used it.
    if (how === "quiet") yield* looking;
    const { cannotExtend } = yield* told;
    const paid = how === "paid" || how === "allowed a day" || beyond > 0;
    const unused = how === "quiet" || how === "settled" || how === "unreachable";
    if (unused || paid) assert.isUndefined(cannotExtend);
    else assert.equal(cannotExtend?.reason, how === "over the cap" ? "spending_cap" : "other");
    if (unused) {
      assert.deepEqual(after, [4, 8, 0]);
      assert.deepEqual(yield* at(2.5), [4, 8, 0]);
      assert.lengthOf(asked(), 0);
      return;
    }
    if (how === "over the cap") {
      assert.deepEqual(after, [4, 8, 0]);
      // The next look counts, without a wait.
      yield* raise({ capMicros: 1000 });
      assert.deepEqual(yield* at(2.06), [5, 10, 0]);
      assert.notProperty(yield* told, "cannotExtend");
      return;
    }
    if (how === "refused") {
      assert.deepEqual(after, [4, 8, 0]);
      assert.deepEqual(asked(), ["extend 5"]);
      state.providerRefuses = null;
    }
    if (how === "without an answer") {
      assert.deepEqual(after, [4, 10, 0]);
      state.unknown = false;
      // It may have the hour already, so a refusal now gives nothing back.
      state.providerRefuses = failure("unavailable", "quota");
      assert.deepEqual(yield* at(2.2), [4, 10, 0]);
      state.providerRefuses = null;
    }
    assert.deepEqual(yield* at(2.3), [5, 10, 0]);
    assert.lengthOf(asked(), paid ? 1 : how === "refused" ? 2 : 4);
    assert.notProperty(yield* told, "cannotExtend");
    if (!paid) return;
    assert.deepEqual(yield* at(4.5), [7, 14, 0]);
    yield* work("after its first end");
    assert.deepEqual(yield* at(longest - 0.1), [longest, 2 * longest, 0]);
    assert.equal(asked().at(-1), `extend ${longest}`);
    assert.equal(
      (yield* told).cannotExtend?.reason,
      how === "allowed a day" ? "time_limit" : "other",
    );
    if (how !== "allowed a day") return;
    // It was made under the earlier limit.
    yield* raise({ maxTtlSeconds: 30 * 3600 });
    assert.deepEqual(yield* at(24 - 0.05), [26, 52, 0]);
    assert.notProperty(yield* told, "cannotExtend");
    // What starts now can run longer, though no more time is due yet.
    yield* raise({ maxTtlSeconds: 240 * 3600 });
    assert.deepEqual(yield* at(24 - 0.04), [26, 52, 0]);
    yield* work("after more was allowed", 7 * 24);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each(["free", "into the next month"] as const)(
  "gives a sandbox in use more time after its first hours: %s",
  (how) =>
    Effect.gen(function* () {
      const { ports, service, start, store } = yield* roomy;
      const hour = 3_600_000;
      const free = how === "free";
      const { policy } = nextBudget;
      yield* service.setBudget(admin, {
        ...nextBudget,
        clientRequestId: "limits",
        expectedRevision: 2,
        policy: {
          ...policy,
          revision: 3,
          capMicros: free ? 0 : 1000,
          endsAtMs: now + 240 * hour,
          maxTtlSeconds: 240 * 3600,
          quota: { cpuMillicores: 20_000, memoryBytes: 40 * GIB, diskBytes: 100 * GIB },
          rates: policy.rates.map((rate) => ({ ...rate, hourlyMicros: free ? 0 : 2 })),
        },
        ...(!free && { monthlyFromMs: now }),
      });
      // The month turns in its sixth hour.
      const from = free ? now : inMonths(1) - 5 * hour;
      yield* TestClock.setTime(from);
      yield* start(threadId);
      const { binding, revision: bindingRevision } = yield* service.binding(owner, { threadId });
      const { target } = binding!;
      yield* service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId: "build",
        operation: { kind: "exec", cwd: ".", command: "build" },
      });
      yield* reclaim(
        ports,
        new Map(),
        new Map(),
        () => Effect.fail(failure("unavailable", "channel")),
        () => Effect.succeed([]),
      ).stopUnused.pipe(Effect.forkScoped);
      const at = Effect.fnUntraced(function* (hours: number) {
        const time = Math.round(from + hours * hour);
        yield* answersAt(store, time, target.targetId);
        yield* TestClock.setTime(time);
        const { value } = (yield* store.targets.get(target.targetId))!;
        yield* service.inventory(admin);
        const [reserved, committed] = yield* spending(store);
        return [(value.expiresAtMs! - from) / hour, reserved, committed];
      });
      const cost = (micros: number) => (free ? 0 : micros);
      assert.deepEqual(yield* at(2.5), [5, cost(10), 0]);
      assert.deepEqual(yield* at(3.5), [6, cost(12), 0]);
      assert.deepEqual(yield* at(4.5), [7, cost(14), 0]);
      // The new month bears only what is after its start.
      assert.deepEqual(yield* at(5.5), [8, cost(6), 0]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("retains ambiguous create exposure across retries without a second provider call", () =>
  Effect.gen(function* () {
    const { service, ports, calls, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, budget);
    state.unknown = true;
    for (let i = 0; i < 2; i++)
      assert.equal(
        (yield* service.create(owner, create).pipe(Effect.flip)).code,
        "outcome_unknown",
      );
    assert.equal((yield* store.budget.get(1))?.value.reservedMicros, 1);
    assert.equal((yield* store.operations.pending())[0]?.value.state, "unknown");
    assert.lengthOf(yield* store.grants.forThread(threadId), 1);
    // Whatever was created is over by now. Its money may be spent, and it holds nothing more.
    yield* TestClock.setTime(now + 60_000);
    yield* reconcile(ports);
    assert.lengthOf(yield* store.operations.pending(), 0);
    assert.deepInclude((yield* store.budget.get(1))?.value, {
      reservedMicros: 0,
      committedMicros: 1,
    });
    assert.equal((yield* service.create(owner, create).pipe(Effect.flip)).code, "outcome_unknown");
    assert.deepEqual(calls, ["create"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a provider's refusal and gives back what was reserved for it", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([docker]);
    yield* service.setBudget(admin, budget);
    yield* service.list(owner, { threadId });
    state.providerRefuses = failure("unsupported_surface", "storage");
    const stop = { threadId, clientRequestId: "stop", target: ref(docker) };
    for (let i = 0; i < 2; i++) {
      assert.deepInclude(yield* service.create(owner, create).pipe(Effect.flip), {
        ...state.providerRefuses,
      });
      assert.deepInclude(yield* service.stop(admin, stop).pipe(Effect.flip), {
        ...state.providerRefuses,
      });
    }
    assert.equal((yield* store.budget.get(1))?.value.reservedMicros, 0);
    assert.lengthOf(yield* store.operations.pending(), 0);
    assert.equal((yield* store.targets.get(docker.targetId))?.value.status, "running");
    state.providerRefuses = null;
    state.whileCreating = revokeCreate(store);
    yield* service.create(owner, { ...create, clientRequestId: "again" });
    assert.lengthOf(yield* store.grants.forThread(threadId), 2);
    state.providerRefuses = failure("unavailable", "provider");
    const lost = { ...stop, clientRequestId: "lost stop" };
    assert.equal((yield* service.stop(admin, lost).pipe(Effect.flip)).code, "outcome_unknown");
    assert.equal((yield* store.targets.get(docker.targetId))?.value.status, "unknown");
    // The next listing says it still runs, so it can be used, or stopped again.
    yield* service.list(owner, { threadId });
    state.providerRefuses = null;
    yield* service.stop(admin, { ...stop, clientRequestId: "stop again" });
  }).pipe(Effect.provide(layer)),
);

it.effect("pins an override, preserves the default and rejects stale dispatch after unbind", () =>
  Effect.gen(function* () {
    const { service, ports, requests } = yield* fixture([docker, boat]);
    assert.isNull(yield* service.session(owner, { threadId }));
    // A thread that isn't sent yet has no rights to read, and is not in a sandbox.
    const draft = makeController({
      ...ports,
      policy: { ...ports.policy, resolve: () => Effect.fail(failure("not_found", "permission")) },
    });
    const unbound = { threadId, revision: 0, binding: null };
    assert.deepEqual(yield* draft.binding(admin, { threadId }), unbound);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const input = {
      threadId,
      bindingRevision,
      clientRequestId: "read",
      operation: { kind: "read" as const, path: "marker" },
    };
    yield* service.dispatch(owner, { ...input, target: ref(boat) });
    yield* service.dispatch(owner, { ...input, clientRequestId: "second" });
    assert.deepEqual(
      requests.map((r) => r.target.targetId),
      [boat.targetId, docker.targetId],
    );
    assert.equal(
      (yield* service.session(owner, { threadId }))?.binding.target.targetId,
      docker.targetId,
    );
    assert.equal((yield* draft.binding(admin, { threadId }).pipe(Effect.flip)).code, "not_found");
    yield* service.unbind(admin, { threadId, bindingRevision, clientRequestId: "leave" });
    assert.equal((yield* service.dispatch(owner, input).pipe(Effect.flip)).code, "stale_binding");
    assert.lengthOf(requests, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "settles only unused owner holds, drains lost jobs until exit proof and fences late cleanup",
  () =>
    Effect.gen(function* () {
      const { service, store, state, requests } = yield* fixture([docker]);
      const { revision: bindingRevision } = yield* service.bind(owner, bind);
      const active = yield* service.place(owner, request);
      const unused = yield* service.place(owner, { ...request, clientRequestId: "unused" });
      const theirs = yield* service.place(other, { ...request, threadId: otherId });
      state.unknown = true;
      const command = {
        threadId,
        bindingRevision,
        clientRequestId: "run",
        holdId: active.holdId,
        operation: { kind: "exec" as const, command: "sensitive-argument", cwd: "/src" },
      };
      assert.equal(
        (yield* service.dispatch(owner, command).pipe(Effect.flip)).code,
        "outcome_unknown",
      );
      assert.equal(
        (yield* service.dispatch(owner, command).pipe(Effect.flip)).code,
        "outcome_unknown",
      );
      assert.lengthOf(requests, 1);
      const job = (yield* store.jobs.active())[0]!.value;
      assert.equal(job.state, "unknown");
      assert.notInclude(
        JSON.stringify((yield* store.operations.get(job.operationId))?.value),
        "sensitive-argument",
      );
      const settle = (sequence: number, settledAtMs: number | null) =>
        store.transaction(applySettlement(store, { threadId, sequence, settledAtMs }));
      yield* settle(4, now);
      yield* settle(4, now);
      assert.equal((yield* store.holds.get(active.holdId))?.value.state, "draining");
      assert.equal((yield* store.holds.get(unused.holdId))?.value.state, "released");
      assert.equal((yield* store.holds.get(theirs.holdId))?.value.state, "held");
      const [item] = (yield* service.inventory(admin)).items;
      assert.equal(item?.distinctThreads, 2);
      assert.sameMembers([...item!.threadIds], [threadId, otherId]);
      yield* settle(5, null);
      const fresh = yield* service.place(owner, { ...request, clientRequestId: "new" });
      yield* settle(4, now);
      assert.equal((yield* store.holds.get(fresh.holdId))?.value.state, "held");
      const exit = {
        kind: "exited" as const,
        confirmedAtMs: now + 2000,
        exitCode: 0,
        signal: null,
      };
      yield* recordStatus(store, job.jobId, { state: "exited", exit });
      yield* recordStatus(store, job.jobId, { state: "unknown" });
      assert.equal((yield* store.holds.get(active.holdId))?.value.state, "released");
      assert.lengthOf(yield* store.jobs.active(), 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["channel", "sandbox"] as const)(
  "lets a thread return after its %s is gone, with work still open there",
  (lost) =>
    Effect.gen(function* () {
      const { service, ports, store, state } = yield* fixture([docker]);
      const { revision: bindingRevision } = yield* service.bind(owner, bind);
      const send = (clientRequestId: string, operation: ComputeOperation) =>
        service.dispatch(owner, { threadId, bindingRevision, clientRequestId, operation });
      const serve = { kind: "exec" as const, cwd: "/src", command: "serve", detached: true };
      yield* send("job", serve);
      const write = { kind: "patch" as const, cwd: "/src", patch: "a change" };
      state.unknown = true;
      assert.equal((yield* send("lost", write).pipe(Effect.flip)).code, "outcome_unknown");
      state.unknown = false;
      const leave = (clientRequestId: string) =>
        service.unbind(admin, { threadId, bindingRevision, clientRequestId });
      const stop = { threadId, clientRequestId: "stop", target: ref(docker) };
      assert.equal((yield* leave("running").pipe(Effect.flip)).reason, "job");
      yield* service.place(owner, request);

      if (lost === "sandbox") {
        state.targets = [{ ...docker, status: "stopped", channelReady: false }];
        for (let i = 0; i < 2; i++) yield* reconcile(ports);
        assert.lengthOf(yield* store.jobs.active(), 0);
        assert.lengthOf(yield* store.holds.active(), 0);
        assert.lengthOf(yield* store.operations.pending(), 0);
      }
      state.fail = true;
      assert.isNull((yield* leave("leave")).binding);
      if (lost === "channel") {
        assert.lengthOf(yield* store.jobs.active(), 1);
        yield* service.stop(owner, stop);
        assert.lengthOf(yield* store.jobs.active(), 0);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("connects again after a start or a dropped line, and says when the sandbox is lost", () =>
  Effect.gen(function* () {
    const { service, ports, store, state, started } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const send = (clientRequestId: string, detached = true) =>
      service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId,
        operation: { kind: "exec", cwd: "/src", command: "serve", detached },
      });
    const connection = service
      .binding(owner, { threadId })
      .pipe(Effect.map((status) => status.connection));
    const session = service.session(owner, { threadId });
    const run = Effect.fnUntraced(function* (id: string, status: "running" | "failed" = "running") {
      const context = yield* session;
      if (!context) return assert.fail("a bound thread needs a session");
      const attempt = { id: RunAttemptId.make(id), runId: RunId.make(id) };
      const startedAtMs = yield* Clock.currentTimeMillis;
      const { binding } = context;
      yield* admitRun(store, { ...admission, attempt, binding, context, startedAtMs });
      yield* recordAttempt(store, { ...attempt, status, completedAt: null }, yield* DateTime.now);
      return context.endedJobs?.map(({ kind }) => kind);
    });
    assert.isUndefined(yield* run("first"));
    yield* send("before the start");
    assert.equal(yield* connection, "ready");

    // T3 starts again, and the new worker knows none of the earlier jobs.
    started.clear();
    state.targets = [{ ...docker, channelReady: false, connection: "connecting" }];
    yield* store.transaction(recoverPreparations(store));
    assert.equal(yield* connection, "connecting");
    assert.isTrue(yield* reconcile(ports));
    // Only its own provider is asked, so another one that does not answer holds nothing up.
    state.hanging = "boat";
    const waiting = yield* Effect.forkChild(Effect.all([session, send("while connecting")]));
    yield* TestClock.adjust("5 seconds");
    assert.isUndefined(waiting.pollUnsafe());
    state.targets = [{ ...docker, connection: "ready" }];
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(waiting);
    state.hanging = null;
    assert.equal(yield* connection, "ready");
    assert.isFalse(yield* reconcile(ports));
    // The new worker doesn't know the first job, and the earlier one had confirmed that it ran.
    assert.lengthOf(yield* store.jobs.active(), 1);
    yield* TestClock.adjust("1 minute");
    // The next turn that reaches the agent tells once of the job that the restart ended.
    assert.deepEqual(yield* run("never started", "failed"), ["exec"]);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(yield* run("second"), ["exec"]);
    yield* TestClock.adjust("1 second");
    assert.isUndefined(yield* run("third"));
    assert.lengthOf(yield* store.jobs.active(), 1);

    // The agent got the result of a command that failed while its turn still ran.
    yield* TestClock.adjust("1 second");
    const waitedFor = yield* send("fails in the turn", false);
    if (waitedFor.kind !== "job") return assert.fail("a command must have a tracked job");
    const { jobId } = waitedFor.job;
    started.delete(jobId);
    assert.equal((yield* service.job(owner, { threadId, jobId })).state, "failed");
    yield* TestClock.adjust("1 second");
    const third = {
      id: RunAttemptId.make("third"),
      status: "completed",
      completedAt: null,
    } as const;
    yield* recordAttempt(store, third, yield* DateTime.now);
    assert.isUndefined(yield* run("fourth"));
    assert.lengthOf(yield* store.jobs.active(), 1);

    state.unlisted = true;
    assert.isTrue(yield* reconcile(ports));
    assert.equal(yield* connection, "connecting");
    const late = yield* Effect.forkChild(Effect.flip(session));
    yield* TestClock.adjust("40 seconds");
    assert.equal((yield* Fiber.join(late)).reason, "channel");
    assert.equal(yield* connection, "unreachable");
    assert.lengthOf(yield* store.jobs.active(), 1);

    state.unlisted = false;
    state.targets = [{ ...docker, channelReady: false, connection: "lost" }];
    assert.isFalse(yield* reconcile(ports));
    assert.equal(yield* connection, "stopped");
    assert.lengthOf(yield* store.jobs.active(), 0);
    assert.equal((yield* Effect.flip(session)).reason, "generation");
    assert.equal((yield* Effect.flip(send("after"))).reason, "generation");
  }).pipe(Effect.provide(layer)),
);

it.effect("runs a terminal, a service and three commands at once in a 2-CPU sandbox", () =>
  Effect.gen(function* () {
    const gib = 1024 ** 3;
    // Where these tests run as a job themselves, no command may get more disk than that job has.
    const size = { cpuMillicores: 2000, memoryBytes: 8 * gib, diskBytes: gib };
    const machine = yield* realWorker;
    const { store, service } = yield* fixture(
      [
        {
          ...docker,
          sample: { ...sample, total: size, available: { ...size, cpuMillicores: 0 } },
          cost: { ...docker.cost, quota: size } as ComputeSandboxTarget["cost"],
        },
      ],
      machine,
    );
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const cwd = machine.root;
    const start = (operation: ComputeProcessOperation, index: number) =>
      service
        .dispatch(owner, { threadId, bindingRevision, clientRequestId: `job ${index}`, operation })
        .pipe(Effect.map((result) => (result.kind === "job" ? result.job : assert.fail())));
    const [terminal, server, ...commands] = yield* Effect.forEach(
      [
        { kind: "terminal", cwd, columns: 80, rows: 24 },
        { kind: "service", cwd, command: "sleep 60", port: 49_731 },
        // `tail` holds 1.2 GB while `sleep` leaves it unread, long enough for the limit to act.
        { kind: "exec", cwd, command: "head -c 1200m /dev/zero | tail | sleep 4" },
        { kind: "exec", cwd, command: "sleep 2" },
        { kind: "exec", cwd, command: "sleep 2" },
      ] satisfies ComputeProcessOperation[],
      start,
      { concurrency: "unbounded" },
    );
    assert.deepEqual([terminal?.state, server?.state], ["running", "running"]);
    assert.deepEqual(
      commands.map((job) => job.state),
      ["succeeded", "succeeded", "succeeded"],
    );
    assert.lengthOf(yield* store.holds.active(), 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("gives every command in a sandbox the thread's app variables, and shows no key", () =>
  Effect.gen(function* () {
    const machine = yield* realWorker;
    const { store, service, state } = yield* fixture([docker], machine);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const context = yield* service.session(owner, { threadId });
    if (!context) return assert.fail("a bound thread needs a session");
    const run = { threadId, runId: RunId.make("run") };
    yield* admitRun(store, {
      attempt: { id: RunAttemptId.make("attempt"), runId: run.runId },
      binding: context.binding,
      context,
      ...admission,
    });
    const key = `sk-t3c-${"5f".repeat(16)}`;
    state.appVariables = { OPENAI_API_KEY: key, OPENAI_BASE_URL: "https://gateway.example/v1" };
    const result = yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "app-variables",
      operation: {
        kind: "exec",
        command: 'printf "%s %s %s" "${#OPENAI_API_KEY}" "$OPENAI_API_KEY" "$OPENAI_BASE_URL"',
        cwd: machine.root,
      },
    });
    assert.equal(
      result.kind === "job" && result.output?.stdout,
      `${key.length} sk-t3c-[hidden] https://gateway.example/v1`,
    );
    const shown = yield* service.hideSavedValues(threadId, { rows: [`printed ${key}`] });
    assert.deepEqual(shown, { rows: ["printed sk-t3c-[hidden]"] });
    for (const [name, content] of [
      ["text", `printed ${key}`],
      ["bytes", Buffer.concat([Buffer.from([0, 255]), Buffer.from(key)])],
    ] as const) {
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(machine.root, name), content));
      const found = yield* service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId: `read-${name}`,
        operation: { kind: "read", path: NodePath.join(machine.root, name) },
      });
      if (found.kind !== "content") return assert.fail("a read answers with content");
      const read = Buffer.from(found.content, found.encoding).toString("latin1");
      assert.include(read, "sk-t3c-[hidden]");
      assert.notInclude(read, key);
    }
    assert.isUndefined((yield* service.run(owner, run)).attempts[0]?.savedValues);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("gives a saved value to the command that names it, and shows it to no agent", () =>
  Effect.gen(function* () {
    const machine = yield* realWorker;
    const { store, service, state } = yield* fixture([docker], machine);
    const token = "npm_0123456789abcdef";
    state.savedValues = [
      { name: "NPM_TOKEN", value: token, enabled: true },
      { name: "OLD_TOKEN", value: "old_0123456789", enabled: false },
    ];
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const context = yield* service.session(owner, { threadId });
    if (!context) return assert.fail("a bound thread needs a session");
    assert.deepEqual(context.savedValues, ["NPM_TOKEN"]);
    const run = { threadId, runId: RunId.make("run") };
    yield* admitRun(store, {
      attempt: { id: RunAttemptId.make("attempt"), runId: run.runId },
      binding: context.binding,
      context,
      ...admission,
    });
    let calls = 0;
    const send = (operation: ComputeOperation) =>
      service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId: `value-${calls++}`,
        operation,
      });
    const command = 'printf %s "$NPM_TOKEN" | tee token.txt; printf " %s" "${#NPM_TOKEN}"';
    const exec = (...savedValues: string[]) =>
      send({ kind: "exec", command, cwd: machine.root, savedValues });
    const stdout = (result: ComputeDispatchResult) =>
      result.kind === "job" ? result.output?.stdout : undefined;
    assert.equal(stdout(yield* exec()), " 0");
    assert.equal(stdout(yield* exec("NPM_TOKEN")), `*** ${token.length}`);
    const path = NodePath.join(machine.root, "token.txt");
    assert.equal(yield* Effect.promise(() => NodeFSP.readFile(path, "utf8")), token);
    assert.deepInclude(yield* send({ kind: "read", path }), { content: "***" });

    // A look at a running command can cut the value anywhere.
    const running = yield* send({
      kind: "exec",
      command: 'printf %s "$NPM_TOKEN"; sleep 300',
      cwd: machine.root,
      savedValues: ["NPM_TOKEN"],
      detached: true,
    });
    if (running.kind !== "job") return assert.fail("a command needs a tracked job");
    const { jobId } = running.job;
    yield* service
      .jobEvents(owner, { threadId, jobId, after: 0 })
      .pipe(Stream.take(1), Stream.runDrain);
    for (const chars of [9, 8_000])
      assert.equal(
        (yield* service.jobOutput(owner, { threadId, jobId, chars })).output?.stdout,
        "***",
      );
    yield* service.cancel(owner, { threadId, jobId });

    // Pages, a line of a longer value, and values that run into each other.
    const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    state.savedValues = [
      ...state.savedValues,
      { name: "KEY", value: `-----BEGIN KEY-----\n${line}\n-----END KEY-----\n`, enabled: true },
      { name: "ONE", value: "one_4567_shared", enabled: true },
      { name: "TWO", value: "_shared_4567_two", enabled: true },
    ];
    const file = NodePath.join(machine.root, token);
    const content = `-----BEGIN KEY-----\n${line}\n\none_4567_shared_4567_two\nend\n`;
    yield* Effect.promise(() => NodeFSP.writeFile(file, content));
    const page = (offset: number, length: number) =>
      send({ kind: "read", path, offset, length }).pipe(
        Effect.map((result) => (result.kind === "content" ? result.content : null)),
      );
    assert.deepEqual(
      [yield* page(0, 9), yield* page(4, 9), yield* page(9, 40)],
      ["***", "***", "***"],
    );
    assert.deepInclude(yield* send({ kind: "read", path: file }), {
      content: "-----BEGIN KEY-----\n***\n\n***\nend\n",
    });
    const search = { kind: "search", path: machine.root, query: "MIIE" } as const;
    const found = yield* send(search);
    assert.deepEqual(
      found.kind === "matches" && found.matches.map((match) => [match.path, match.text]),
      [[NodePath.join(machine.root, "***"), "***"]],
    );
    assert.deepEqual((yield* service.run(owner, run)).attempts[0]?.savedValues, ["NPM_TOKEN"]);

    const refused = { code: "denied", reason: "saved_value" } as const;
    assert.deepInclude(yield* Effect.flip(exec("OLD_TOKEN")), refused);
    assert.deepInclude(yield* Effect.flip(exec("NPM_TOKEN", "MISSING")), refused);
    state.foreign = true;
    assert.deepInclude(yield* Effect.flip(exec("NPM_TOKEN")), refused);
    assert.deepEqual(yield* service.savedValues(owner, { threadId }), []);
    state.orphaned = true;
    assert.deepInclude(yield* Effect.flip(exec("NPM_TOKEN")), {
      ...refused,
      reason: "origin_gone",
    });
    [state.foreign, state.orphaned, state.narrowed] = [false, false, true];
    assert.deepInclude(yield* Effect.flip(exec("NPM_TOKEN")), {
      ...refused,
      reason: "narrower_task",
    });
    assert.deepEqual(yield* service.savedValues(owner, { threadId }), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads a file to publish only from the thread's folders and with the right to push", () =>
  Effect.gen(function* () {
    const machine = yield* realWorker;
    const { store, service, state } = yield* fixture([docker], machine);
    const token = "npm_0123456789abcdef";
    state.savedValues = [{ name: "NPM_TOKEN", value: token, enabled: true }];
    yield* service.bind(owner, bind);
    // More than one answer of the worker holds.
    const picture = Buffer.alloc(2_000_000, "picture");
    const at = (name: string) => NodePath.join(machine.root, name);
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(at("shot.png"), picture);
      await NodeFSP.writeFile(at("key.png"), `picture ${token}`);
      await NodeFSP.symlink("/etc/hostname", at("link.png"));
      await NodeFSP.mkdir(at(".claude/skills/page"), { recursive: true });
      await NodeFSP.writeFile(at(".claude/skills/page/shot.png"), picture);
      await NodeFSP.symlink(at(".claude/skills/page"), at("page"));
    });
    const read = (path: string, maxBytes = picture.length) =>
      service.readToPublish(owner, { threadId, path, maxBytes });
    const refused = (path: string, maxBytes?: number) =>
      read(path, maxBytes).pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => [code, reason]),
      );
    assert.isTrue(picture.equals(yield* read("shot.png")));
    assert.deepEqual(yield* refused("shot.png", picture.length - 1), ["invalid_request", "quota"]);
    assert.deepEqual(yield* refused("key.png"), ["denied", "saved_value"]);
    assert.deepEqual(yield* refused("link.png"), ["denied", "roots"]);
    assert.deepEqual(yield* refused("../shot.png"), ["denied", "roots"]);
    // Files attached to messages are not the thread's work. What `.claude` holds never comes out.
    assert.deepEqual(yield* refused(sandboxAttachmentPath("shot.png")), ["denied", "roots"]);
    for (const path of [".claude/skills/page/shot.png", "page/shot.png"])
      assert.deepEqual(yield* refused(path), ["denied", "withheld"]);

    const [grant] = (yield* store.grants.forThread(threadId)).filter(
      ({ value }) => value.scope.kind === "sandbox",
    );
    if (grant?.value.scope.kind !== "sandbox") return assert.fail("the thread has a sandbox");
    const { scope } = grant.value;
    const operations = scope.operations.filter((operation) => operation !== "capture");
    yield* store.grants.replace({ ...grant.value, scope: { ...scope, operations } }, grant.version);
    assert.deepEqual(yield* refused("shot.png"), ["denied", "grant"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("limits a job without a reservation to what other threads have not reserved", () =>
  Effect.gen(function* () {
    const { service, requests } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const run = (clientRequestId: string, holdId?: ComputeHoldId) =>
      service.dispatch(owner, {
        threadId,
        bindingRevision,
        clientRequestId,
        ...(holdId ? { holdId } : {}),
        operation: { kind: "exec", command: "true", cwd: "/src" },
      });
    const limits = () => {
      const command = requests.at(-1)?.command;
      return command && "resources" in command ? command.resources : null;
    };
    const theirs = { ...request, threadId: otherId };
    yield* service.place(other, theirs);
    const { holdId } = yield* service.place(owner, request);
    yield* run("shared");
    assert.deepEqual(limits(), {
      cpuMillicores: total.cpuMillicores - resources.cpuMillicores,
      memoryBytes: total.memoryBytes - resources.memoryBytes,
      diskBytes: total.diskBytes - resources.diskBytes,
    });
    yield* run("reserved", holdId);
    assert.deepEqual(limits(), resources);
    yield* service.place(other, {
      ...theirs,
      clientRequestId: "rest of the CPU",
      resources: { ...resources, cpuMillicores: 1000 },
    });
    yield* run("little left");
    assert.equal(limits()?.cpuMillicores, 500);
    assert.lengthOf(requests, 3);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses a job in a sandbox another thread leases or has reserved in full", () =>
  Effect.gen(function* () {
    const { service, requests } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const run = (target: ComputeSandboxTarget) =>
      service
        .dispatch(owner, {
          threadId,
          bindingRevision,
          clientRequestId: target.name,
          target: ref(target),
          operation: { kind: "exec", command: "true", cwd: "/src" },
        })
        .pipe(Effect.flip);
    const theirs = { threadId: otherId, ttlSeconds: 60 };
    yield* service.lease(other, {
      ...theirs,
      clientRequestId: "lease",
      target: ref(boat),
      maxCostMicros: 0,
    });
    yield* service.place(other, { ...theirs, clientRequestId: "all", resources: total });
    assert.deepInclude(yield* run(boat), { code: "denied", reason: "lease" });
    assert.deepInclude(yield* run(docker), { code: "no_capacity", reason: "quota" });
    assert.lengthOf(requests, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the worker's refusal, and calls only a lost answer unknown", () =>
  Effect.gen(function* () {
    const { service, state, store, requests } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const send = (clientRequestId: string, operation: ComputeOperation, holdId?: ComputeHoldId) =>
      service
        .dispatch(owner, {
          threadId,
          bindingRevision,
          clientRequestId,
          operation,
          target: ref(docker),
          ...(holdId ? { holdId } : {}),
        })
        .pipe(Effect.flip);
    const write = { kind: "write" as const, path: "new", content: "", encoding: "utf8" as const };
    const exec = { kind: "exec" as const, command: "true", cwd: "/src/gone" };
    const { holdId } = yield* service.place(owner, request);
    state.refuses = failure("not_found", "workspace");
    for (let i = 0; i < 2; i++) {
      assert.deepInclude(yield* send("write", write), state.refuses);
      assert.deepInclude(yield* send("exec", exec, holdId), state.refuses);
    }
    assert.lengthOf(requests, 2);
    assert.lengthOf(yield* store.jobs.active(), 0);
    assert.equal((yield* store.holds.get(holdId))?.value.state, "released");
    state.refuses = failure("unavailable", "channel");
    assert.equal((yield* send("lost write", write)).code, "outcome_unknown");
    assert.equal((yield* send("lost job", exec)).code, "outcome_unknown");
    assert.lengthOf(yield* store.jobs.active(), 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("seals a failed prepare and publishes only an approved verified recovery", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([docker, boat]);
    state.fail = true;
    // An agent that could not move itself goes on here. A person's choice of sandbox stands.
    assert.equal((yield* service.bind(owner, bind).pipe(Effect.flip)).reason, "workspace");
    assert.isNull((yield* service.binding(owner, { threadId })).binding);
    const chosen = { ...bind, expectedRevision: 1, clientRequestId: "chosen" };
    assert.equal((yield* service.bind(admin, chosen).pipe(Effect.flip)).reason, "workspace");
    assert.equal((yield* service.binding(owner, { threadId })).binding?.state, "blocked");
    assert.equal(
      (yield* service.session(owner, { threadId }).pipe(Effect.flip)).code,
      "stale_binding",
    );
    state.fail = false;
    const status = yield* service.bind(owner, {
      ...bind,
      expectedRevision: 2,
      clientRequestId: "retry",
    });
    const result = yield* service.capture(owner, {
      threadId,
      bindingRevision: status.revision,
      clientRequestId: "save",
    });
    if (result.kind !== "captured") return assert.fail("in-policy capture was not automatic");
    const digest = result.snapshot.digest;
    const again = { threadId, bindingRevision: status.revision, clientRequestId: "unchanged" };
    assert.deepEqual(yield* service.capture(owner, again), result);
    const replace = {
      threadId,
      bindingRevision: status.revision,
      target: ref(boat),
      snapshotDigest: digest,
      clientRequestId: "move",
    };
    assert.equal(
      (yield* service.replace(owner, replace).pipe(Effect.flip)).code,
      "approval_required",
    );
    // Its sandbox stops. The snapshot is still there to read and to continue from.
    state.targets = [{ ...docker, channelReady: false, connection: "lost" }, boat];
    yield* service.list(owner, { threadId });
    assert.equal((yield* service.binding(owner, { threadId })).connection, "stopped");
    // The right to it ends at the same time.
    const right = (yield* store.grants.get(ComputeGrantId.make(docker.targetId)))!;
    yield* store.grants.replace({ ...right.value, revokedAtMs: now }, right.version);
    const page = yield* service.snapshot(owner, { threadId, digest, offset: 0, limit: 20 });
    yield* store.grants.replace(right.value, right.version + 1);
    assert.equal(page.entries[0]?.value.kind, "deleted");
    assert.equal(page.snapshot.withheldCount, 5000);
    assert.lengthOf(page.withheld, 100);
    assert.deepEqual(page.withheld[0], { root: 0, path: ".env.0" });
    const restored = yield* service.replace(owner, replace);
    assert.equal(restored.binding?.target.targetId, boat.targetId);
    assert.notEqual(restored.binding?.workspaceId, status.binding?.workspaceId);
    assert.equal(restored.binding?.snapshotDigest, digest);
    assert.equal(
      (yield* service
        .capture(owner, { threadId, bindingRevision: status.revision, clientRequestId: "late" })
        .pipe(Effect.flip)).code,
      "stale_binding",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the first name a thread's commits came out under, whoever gave it", () =>
  Effect.gen(function* () {
    const { service, state } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const bound = { threadId, bindingRevision };
    const work = Effect.map(service.binding(owner, { threadId }), (status) => status.work);
    yield* service.capture(owner, { ...bound, clientRequestId: "turn" });
    assert.deepInclude(yield* work, { branch: "t3/thread", branchState: "none" });
    state.title = "renamed";
    assert.equal((yield* service.commits(owner, bound)).branch, "t3/renamed");

    const expectedHead = "b".repeat(40);
    const typed = { ...bound, branch: "topic/mine", expectedHead, push: false };
    yield* service.bringCommits(admin, typed);
    assert.deepInclude(yield* work, { branch: "topic/mine", branchState: "here", named: true });
    const machine = "Workshop";
    assert.deepEqual(yield* service.returned(threadId), { machine, branch: "topic/mine" });
    state.title = "renamed again";
    const named = { ...bound, name: "other", push: true };
    const pushed = yield* service.bringCommits(owner, named);
    assert.deepInclude(pushed, { branch: "topic/mine", pushed: true });
    assert.deepEqual(state.pushed, ["topic/mine"]);

    // A second branch is the person's own. The thread stays on its first, even once that is gone.
    yield* service.bringCommits(admin, { ...typed, branch: "topic/second" });
    state.brought = [];
    state.pushed = [];
    yield* service.capture(owner, { ...bound, clientRequestId: "later" });
    assert.deepInclude(yield* work, { branch: "topic/mine", branchState: "none", named: true });
    yield* service.unbind(admin, { ...bound, clientRequestId: "leave" });
    assert.deepInclude(yield* work, { branch: "topic/mine", newCommits: 0 });
    assert.deepEqual(yield* service.returned(threadId), { machine });
  }).pipe(Effect.provide(layer)),
);

it.effect("compares a thread's files once at a time and sends the same answer only once", () =>
  Effect.gen(function* () {
    const { service, state } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const changes = service.changes(admin, { threadId, bindingRevision });
    const begun: Array<Deferred.Deferred<void, ComputeFailure>> = [];
    let stopped = 0;
    state.whileComparing = Effect.suspend(() => {
      const gate = Deferred.makeUnsafe<void, ComputeFailure>();
      begun.push(gate);
      return Deferred.await(gate);
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => stopped++)));
    const ask = Effect.forkChild(changes, { startImmediately: true });
    const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 50 }));

    const first = yield* ask;
    yield* settle;
    const others = [yield* ask, yield* ask, yield* ask];
    yield* settle;
    assert.lengthOf(begun, 1);
    yield* Fiber.interrupt(others[2]!);
    state.patch = "changed since";
    yield* Deferred.succeed(begun[0]!, undefined);
    yield* Fiber.join(first);
    yield* settle;
    assert.lengthOf(begun, 2);
    yield* Deferred.succeed(begun[1]!, undefined);
    const [second, third] = [yield* Fiber.join(others[0]!), yield* Fiber.join(others[1]!)];
    assert.equal(second.patch, "changed since");
    assert.deepEqual(third, second);
    assert.equal(stopped, 0);

    // Only the one it ran for hears why a shared read failed.
    const running = yield* ask;
    yield* settle;
    const [refused, sharing] = [yield* ask, yield* ask];
    yield* settle;
    yield* Deferred.succeed(begun[2]!, undefined);
    yield* Fiber.join(running);
    yield* settle;
    yield* Deferred.fail(begun[3]!, failure("denied", "grant"));
    assert.equal((yield* Fiber.join(refused).pipe(Effect.flip)).reason, "grant");
    yield* settle;
    yield* Deferred.succeed(begun[4]!, undefined);
    assert.deepEqual(yield* Fiber.join(sharing), second);

    // Nobody waits for it any more.
    const last = yield* ask;
    yield* settle;
    yield* Fiber.interrupt(last);
    assert.equal(stopped, 1);

    state.whileComparing = Effect.void;
    const known = second.digest!;
    const again = yield* service.changes(admin, { threadId, bindingRevision, known });
    assert.deepInclude(again, { unchanged: true, patch: "", digest: known });
    state.patch = "changed again";
    const other = yield* service.changes(admin, { threadId, bindingRevision, known });
    assert.equal(other.patch, "changed again");
    assert.notProperty(other, "unchanged");
  }).pipe(Effect.provide(layer)),
);

it.effect("returns with the work, or stays in the sandbox while anything is in its way", () =>
  Effect.gen(function* () {
    const { service, state } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const used: string[] = [];
    const made: string[] = [];
    const places: ComputeReturnPlaces = {
      own: "/own",
      use: ({ path }) => Effect.sync(() => void used.push(path)),
      create: ({ refName }, fill) => {
        if (made.push(refName) === 2)
          state.arrival = { kind: "arrived", branch: "t3/thread-2", commits: true, uncommitted: 2 };
        return fill({ path: "/new", branch: refName });
      },
    };
    const input = { threadId, bindingRevision, clientRequestId: "return", changes: true };
    const agent = yield* service.returnToMachine(owner, input, places).pipe(Effect.flip);
    assert.equal(agent.code, "denied");

    // A turn that begins while the files are saved, and then one that already runs.
    state.whileSaving = Effect.sync(() => void (state.inTurn = true));
    for (let i = 0; i < 2; i++)
      assert.equal(
        (yield* service.returnToMachine(admin, input, places).pipe(Effect.flip)).code,
        "busy",
      );
    assert.deepEqual([...used, ...made], []);
    state.whileSaving = Effect.void;
    state.inTurn = false;
    state.children = ["Subagent"];
    const held = yield* service.returnToMachine(admin, input, places).pipe(Effect.flip);
    assert.deepInclude(held, { code: "busy", reason: "job" });
    state.children = [];

    const files = Array.from({ length: 60 }, (_, at) => `file-${at}`);
    state.arrival = { kind: "clash", files, diverged: false };
    const clash = yield* service.returnToMachine(admin, input, places);
    assert.deepEqual(clash, { kind: "clash", files: files.slice(0, 50), count: 60 });
    assert.equal((yield* service.binding(owner, { threadId })).binding?.state, "bound");
    assert.deepEqual([...used, ...made], []);

    state.arrival = { kind: "arrived", branch: "t3/own", commits: true, uncommitted: 2 };
    state.atWork = { threadId: otherId, title: "Fork", own: false };
    assert.deepEqual(yield* service.returnToMachine(admin, input, places), {
      kind: "clash",
      files: [],
      count: 0,
      thread: { threadId: otherId, title: "Fork" },
    });
    state.atWork = { ...state.atWork, own: true };
    const child = yield* service.returnToMachine(admin, input, places).pipe(Effect.flip);
    assert.deepInclude(child, { code: "busy", reason: "job" });
    state.atWork = null;
    assert.deepEqual(used, []);

    // A turn that begins while the files arrive.
    const beside = { ...input, newWorktree: true } as const;
    for (const begin of [
      () => void (state.inTurn = true),
      () => void (state.children = ["Subagent"]),
    ]) {
      const late: ComputeReturnPlaces = { ...places, use: () => Effect.sync(begin) };
      const begun = yield* service.returnToMachine(admin, input, late).pipe(Effect.flip);
      assert.deepInclude(begun, { code: "busy", reason: "job" });
      assert.equal((yield* service.binding(owner, { threadId })).binding?.state, "bound");
      state.inTurn = false;
      state.children = [];
    }
    state.arrival = { kind: "clash", files, diverged: false };
    const full: ComputeReturnPlaces = {
      ...places,
      create: (_, fill) => fill({ path: "/full", branch: null }),
    };
    assert.deepEqual(yield* service.returnToMachine(admin, beside, full), {
      kind: "clash",
      files: files.slice(0, 50),
      count: 60,
      inNewWorktree: true,
    });

    // The branch has newer commits in one of those files, so a new branch takes the work.
    const returned = yield* service.returnToMachine(admin, beside, places);
    assert.deepInclude(returned, {
      kind: "returned",
      worktreePath: "/new",
      withheldCount: 5000,
    });
    assert.deepEqual([made, used], [["t3/thread", "b".repeat(40)], ["/new"]]);
    assert.isNull((yield* service.binding(owner, { threadId })).binding);
    assert.deepInclude((yield* service.returned(threadId))?.cameAlong, {
      commits: true,
      uncommitted: 2,
    });
    // Asked again after an answer that got lost.
    assert.deepInclude(yield* service.returnToMachine(admin, beside, places), {
      kind: "returned",
      withheldCount: 5000,
    });
    assert.lengthOf(used, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("an agent works in layers on branches the thread made", () =>
  Effect.gen(function* () {
    const { service, state } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const bound = { threadId, bindingRevision };
    const work = Effect.map(service.binding(owner, { threadId }), (status) => status.work);
    const push = (layer?: string) =>
      Effect.map(
        service.bringCommits(owner, { ...bound, ...(layer && { layer }), push: true }),
        ({ branch }) => branch,
      );
    assert.equal(yield* push(), "t3/thread");
    assert.equal(yield* push("retries"), "t3/retries");
    const layers = { branch: "t3/retries", earlier: ["t3/thread"], named: true as const };
    assert.deepInclude(yield* work, layers);

    // The newest layer stays the thread's branch, so work on top never lands in a lower one.
    for (const [layer, branch] of [
      ["t3/thread", "t3/thread"],
      [undefined, "t3/retries"],
    ] as const)
      assert.equal(yield* push(layer), branch);
    yield* service.capture(owner, { ...bound, clientRequestId: "turn" });
    assert.deepInclude(yield* work, layers);

    // Only the exact name of a branch the thread made means that one.
    assert.equal(yield* push("thread-2"), "t3/thread-2");
    assert.equal(yield* push("main"), "t3/main");
    assert.deepInclude(yield* work, { earlier: ["t3/thread", "t3/retries", "t3/thread-2"] });

    // A lower layer's failed push stays in sight until it went out.
    state.pushFails = true;
    yield* push("t3/retries");
    yield* service.capture(owner, { ...bound, clientRequestId: "later" });
    assert.deepInclude(yield* work, { branch: "t3/main", pushFailed: ["t3/retries"] });
    state.pushFails = false;
    yield* push("t3/retries");
    assert.notProperty(yield* work, "pushFailed");
  }).pipe(Effect.provide(layer)),
);

it.effect("goes on in a new sandbox from the last snapshot once the old one is gone", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const { revision } = yield* service.bind(other, { ...bind, threadId: otherId });
    state.refsLeft = 2;
    state.refsLost = 1;
    const saved = yield* service.capture(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "last",
    });
    if (saved.kind !== "captured") return assert.fail("its files must be saved");
    const next = {
      threadId,
      bindingRevision,
      target: ref(boat),
      snapshotDigest: saved.snapshot.digest,
    };
    const go = (clientRequestId: string) => service.replace(owner, { ...next, clientRequestId });
    assert.equal((yield* go("early").pipe(Effect.flip)).reason, "recovery_gap");
    const work = { threadId, bindingRevision, push: false };
    assert.isTrue((yield* service.bringCommits(owner, work)).applied);
    // An agent has its own branches. Only a person can choose one of the project's.
    const main = { ...work, branch: "main" };
    assert.equal((yield* service.bringCommits(owner, main).pipe(Effect.flip)).code, "denied");
    assert.notProperty(yield* service.bringCommits(admin, main), "savedAtMs");
    const shown = service.file(admin, { threadId, bindingRevision, path: "/src/a/b.ts" });
    assert.deepInclude(yield* shown, { content: "a/b.ts" });
    assert.notProperty(yield* shown, "savedAtMs");
    state.unknown = true;
    assert.deepInclude(yield* shown, { content: "a/b.ts", savedAtMs: now });
    const outside = { threadId, bindingRevision, path: "../attachments/a.txt" };
    assert.equal((yield* service.file(admin, outside).pipe(Effect.flip)).code, "denied");
    assert.equal((yield* service.bringCommits(owner, work).pipe(Effect.flip)).code, "unavailable");
    assert.equal((yield* service.bringCommits(admin, work)).savedAtMs, now);
    const commit = { ...work, expectedHead: "b".repeat(40), message: "Mine" };
    state.children = ["Subagent"];
    assert.equal((yield* service.bringCommits(admin, commit).pipe(Effect.flip)).code, "busy");
    state.children = [];
    assert.equal(
      (yield* service.bringCommits(admin, commit).pipe(Effect.flip)).code,
      "unavailable",
    );
    // Whoever reads an ended child's work is content with what was saved.
    assert.equal((yield* service.bringCommits(owner, { ...work, orSaved: true })).savedAtMs, now);
    state.unknown = false;
    // The sandbox runs and says what is wrong, which an old save would hide.
    state.refuses = failure("unavailable", "workspace");
    assert.equal((yield* shown.pipe(Effect.flip)).reason, "workspace");
    state.refuses = null;
    for (const { value, version } of yield* store.grants.forThread(threadId))
      if (value.scope.kind === "sandbox" && value.scope.target.targetId === docker.targetId)
        yield* store.grants.replace({ ...value, revokedAtMs: now }, version);
    assert.equal((yield* shown).savedAtMs, now);

    const old = (yield* store.targets.get(docker.targetId))!;
    const stopped = { ...old.value, status: "stopped" as const };
    yield* store.targets.replace(stopped, old.version);
    state.targets = [stopped, boat];
    assert.equal((yield* service.bringCommits(admin, work)).savedAtMs, now);
    assert.equal((yield* shown).savedAtMs, now);
    state.fail = true;
    assert.equal((yield* go("lost").pipe(Effect.flip)).code, "unavailable");
    const kept = yield* service.binding(owner, { threadId });
    assert.deepInclude(kept.binding, { state: "bound", target: ref(docker) });
    assert.isTrue(kept.changedSinceSave);
    state.fail = false;
    const status = yield* go("now");
    assert.deepInclude(status.binding, { state: "bound", target: ref(boat) });
    assert.equal(status.binding?.snapshotDigest, kept.binding?.snapshotDigest);
    assert.equal(status.savedAtMs, now);
    assert.deepInclude(status.continued, { withheldCount: 5000, refsLeft: 3 });

    // Nothing was saved, so it starts from a commit again.
    const again = yield* service.bind(other, {
      ...bind,
      threadId: otherId,
      expectedRevision: revision,
      clientRequestId: "b",
      target: ref(boat),
    });
    assert.deepInclude(again.binding, { state: "bound", target: ref(boat) });
  }).pipe(Effect.provide(layer)),
);

it.effect("brings a child's work to where its parent works", () =>
  Effect.gen(function* () {
    const { service, state, store, requests } = yield* fixture([docker, boat]);
    const childThreadId = otherId;
    const work = { threadId, childThreadId };
    const bring = (uncommitted = false) => service.bringChildWork(owner, { ...work, uncommitted });
    assert.isNull(yield* bring());
    yield* service.bind(other, { ...bind, threadId: childThreadId, target: ref(boat) });
    assert.equal((yield* bring().pipe(Effect.flip)).code, "not_found");
    yield* store.delegations.insert({
      threadId: childThreadId,
      parentThreadId: threadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [],
      createdAtMs: now,
    });
    // The parent works on this machine, so the project itself gets the branch.
    assert.deepEqual(yield* bring(), { branch: "t3/thread" });
    assert.deepEqual([state.brought, state.received], [["t3/thread"], []]);

    yield* service.bind(owner, bind);
    const received = `${threadId}: t3-child/thread`;
    assert.deepEqual(yield* bring(), { branch: "t3-child/thread" });
    assert.deepEqual([state.brought, state.received], [["t3/thread"], [received]]);
    const saved = Effect.map(service.binding(other, { threadId: childThreadId }), (status) =>
      Boolean(status.binding?.snapshotDigest),
    );
    // Only what was saved tells the child's own changes from those it started with.
    assert.isTrue(yield* saved);
    yield* bring(true);

    const old = (yield* store.targets.get(boat.targetId))!;
    yield* store.targets.replace({ ...old.value, status: "stopped" }, old.version);
    requests.length = 0;
    const { branch, note = "" } = (yield* bring(true)) ?? {};
    assert.equal(branch, "t3-child/thread");
    assert.include(note, "1970-01-01");
    assert.deepEqual([requests, state.received.length], [[], 3]);
    // Never the other way round.
    const back = { threadId: childThreadId, childThreadId: threadId };
    assert.equal((yield* service.bringChildWork(other, back).pipe(Effect.flip)).code, "not_found");
  }).pipe(Effect.provide(layer)),
);

it.effect("says what a save left out to the thread, its agent and who stops or moves it", () =>
  Effect.gen(function* () {
    const { service, state, store, binding, status, next, ask } = yield* movable;
    const bindingRevision = binding.revision;
    const save = (clientRequestId: string) =>
      service.capture(owner, { threadId, bindingRevision, clientRequestId });
    const news = Effect.map(service.session(owner, { threadId }), (now) => newsText(now!));
    const model = { root: 0, path: "model.bin", reason: "size", sizeBytes: 48e6 } as const;
    state.leftOut = [model];
    state.agentFiles = [".claude/settings.json"];
    yield* save("first");
    const shown = yield* status;
    assert.deepInclude(shown, { leftOut: { count: 1, files: [model] }, changedSinceSave: true });
    assert.match(yield* news, /in the save.*\n- \S+\/model\.bin \(45\.8 MB\).*\nCommit a file/);
    assert.include(yield* news, "don't apply here: .claude/settings.json. If the work");

    const context = (yield* service.session(owner, { threadId }))!;
    const attempt = { id: RunAttemptId.make("told"), runId: RunId.make("told") };
    const start = { ...admission, attempt, binding: context.binding, context };
    yield* admitRun(store, { ...start, startedAtMs: now });
    const at = yield* DateTime.now;
    yield* recordAttempt(store, { ...attempt, status: "running", completedAt: null }, at);
    yield* recordAttempt(store, { ...attempt, status: "completed", completedAt: at }, at);
    assert.equal(yield* news, "");
    const link = { root: 0, path: "out", reason: "link" } as const;
    state.leftOut = [model, link];
    state.agentFiles.push("app/.codex/config.toml");
    yield* save("second");
    const second = yield* news;
    assert.include(second, "/out: a symbolic link");
    assert.notMatch(second, /model\.bin|Commit a file/);
    assert.include(second, "don't apply here: app/.codex/config.toml. If the work");

    const stop = service.stopSandbox(admin, { clientRequestId: "stop", target: binding.target });
    const [unsaved] = (yield* Effect.flip(stop)).unsaved ?? [];
    assert.deepInclude(unsaved, { threadId, leftOut: { count: 2, files: [model, link] } });

    const settledMove = eventually(
      Effect.map(status, ({ move }) => !move || move.problem !== undefined),
    );
    yield* ask("not all shown", shown.leftOut);
    yield* settledMove;
    const stayed = yield* status;
    assert.deepInclude(stayed.move, { problem: { reason: "copy" }, unsaved: "approval" });
    assert.isUndefined(yield* next);
    yield* ask("all shown", stayed.leftOut);
    yield* settledMove;
    const moved = yield* status;
    assert.deepInclude(moved.binding, { state: "bound", provider: "boat" });
    assert.notProperty(moved, "leftOut");
    assert.match(yield* news, /stayed behind:\n- \S+\/model\.bin/);
  }).pipe(Effect.provide(layer)),
);

it.effect("says that nothing is saved while a merge is open or the sandbox stays silent", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const save = (clientRequestId: string) =>
      service.capture(owner, { threadId, bindingRevision, clientRequestId }).pipe(Effect.exit);
    const problem = Effect.map(service.binding(owner, { threadId }), (s) => s.saveProblem);
    state.whileSaving = Effect.fail(failure("unsupported_surface", "merge"));
    yield* save("merging");
    const news = newsText((yield* service.session(owner, { threadId }))!);
    assert.match(news, /^Nothing in this sandbox is saved, because a merge.*abort it/);
    yield* TestClock.adjust("1 minute");
    yield* answersAt(store, yield* Clock.currentTimeMillis);
    yield* save("still merging");
    assert.deepEqual(yield* problem, { reason: "merge", sinceMs: now });

    state.whileSaving = Effect.fail(failure("unavailable", "channel"));
    yield* save("silent");
    assert.isUndefined(yield* problem);
    yield* TestClock.adjust("15 minutes");
    yield* answersAt(store, yield* Clock.currentTimeMillis);
    assert.deepEqual(yield* problem, { reason: "other", sinceMs: now + 60_000 });
    state.whileSaving = Effect.void;
    yield* save("saved");
    assert.isUndefined(yield* problem);

    state.whileSaving = Effect.never;
    const hangsAtMs = yield* Clock.currentTimeMillis;
    for (const seen of [undefined, { reason: "other", sinceMs: hangsAtMs }]) {
      const hanging = yield* save(`hangs, ${seen ? "again" : "once"}`).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(hanging);
      yield* answersAt(store, yield* Clock.currentTimeMillis);
      assert.deepEqual(yield* problem, seen);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("copies the newest save to a sandbox made for a person's command, or stops it", () =>
  Effect.gen(function* () {
    const { service, store, state, calls, status, next } = yield* movable;
    const { new: fresh } = yield* service.elsewherePlaces(admin, { threadId });
    if (!fresh || "problem" in fresh) return assert.fail("the thread may have a new sandbox");
    const { adapterId, product, maxCostMicros } = fresh;
    const start = (clientRequestId: string) =>
      service.startElsewhere(admin, {
        input: {
          threadId,
          clientRequestId,
          place: { kind: "new", adapterId, product, maxCostMicros },
          command: "npm test",
        },
        onStep: () => Effect.void,
      });
    // The thread goes on working, and is saved, while its command waits for the sandbox.
    state.whileCreating = Effect.sync(() => {
      state.leftOut = [{ root: 0, path: "out", reason: "link" }];
    });
    const { workspaceId } = yield* start("runs");
    assert.isFalse(yield* service.working(threadId));
    const copied = (yield* store.workspaces.get(workspaceId))?.value.parentSnapshot;
    assert.equal(copied, (yield* status).binding?.snapshotDigest);
    assert.equal(yield* next, "running");
    assert.notInclude(calls, "stop");
    // The thread's own next sandbox is made where it was before.
    assert.notProperty(yield* status, "pickedAdapterId");

    state.createdName = "refusing";
    state.refuses = failure("no_capacity", "quota");
    assert.equal((yield* start("refused").pipe(Effect.flip)).code, "no_capacity");
    assert.equal(calls.filter((call) => call === "stop").length, 1);
    assert.equal(yield* next, "running");
  }).pipe(Effect.provide(layer)),
);

it.effect("ends nothing for a switch that waits for the files of a person's command", () =>
  Effect.gen(function* () {
    const made = yield* movable;
    const { service, state, status, send } = made;
    const server = yield* send("server");
    const { new: fresh } = yield* service.elsewherePlaces(admin, { threadId });
    if (!fresh || "problem" in fresh) return assert.fail("the thread may have a new sandbox");
    const { adapterId, product, maxCostMicros } = fresh;
    const copying = yield* Deferred.make<void>();
    const copied = yield* Deferred.make<void>();
    state.whileRestoring = Deferred.succeed(copying, undefined).pipe(
      Effect.andThen(Deferred.await(copied)),
    );
    const command = yield* service
      .startElsewhere(admin, {
        input: {
          threadId,
          clientRequestId: "person",
          place: { kind: "new", adapterId, product, maxCostMicros },
          command: "npm test",
        },
        onStep: () => Effect.void,
      })
      .pipe(Effect.forkChild);
    yield* eventually(Deferred.isDone(copying));
    yield* switchTo(made, "machine", "during the copy");
    const held = yield* Effect.forkChild(service.applySwitch(threadId));
    yield* eventually(Effect.sync(() => held.pollUnsafe() !== undefined));
    assert.isNull(yield* Fiber.join(held));
    const { problem } = (yield* status).switching!;
    assert.isDefined(problem);
    assert.notProperty(problem, "jobsEnded");
    if (server.kind !== "job") return assert.fail("a service must have a tracked job");
    const { jobId } = server.job;
    assert.equal((yield* made.store.jobs.get(jobId))?.value.state, "running");

    yield* Deferred.succeed(copied, undefined);
    yield* Fiber.join(command);
    yield* switchTo(made, "machine", "after it");
    assert.isNotNull(yield* service.applySwitch(threadId));
  }).pipe(Effect.provide(layer)),
);

it.effect("offers a person's command no sandbox where it would take the agent's reservation", () =>
  Effect.gen(function* () {
    const { service, store } = yield* fixture([
      {
        ...docker,
        cost: { kind: "metered", rateRevision: 1, hourlyMicros: 1, validUntilMs: now + 60_000 },
      },
    ]);
    yield* service.setBudget(admin, { ...budget, policy: { ...budget.policy, capMicros: 100 } });
    const { holdId } = yield* service.place(owner, request);
    const { sandboxes } = yield* service.elsewherePlaces(admin, { threadId });
    assert.isEmpty(sandboxes);
    assert.equal((yield* store.holds.get(holdId))?.value.state, "held");
  }).pipe(Effect.provide(layer)),
);

it.effect("starts a task from its parent's files, in a sandbox of what is left", () =>
  Effect.gen(function* () {
    const { service, start, state, store } = yield* bySetting();
    const allow = Effect.fnUntraced(function* (cpuMillicores: number, memoryBytes: number) {
      const { value, version } = (yield* store.budget.get(1))!;
      const quota = { ...value.policy.quota, cpuMillicores, memoryBytes };
      yield* store.budget.replace({ ...value, policy: { ...value.policy, quota } }, version);
    });
    yield* allow(3000, 6 * GIB);
    yield* start;
    assert.isNull(yield* service.parentFiles(otherId));
    yield* store.delegations.insert({
      threadId: otherId,
      parentThreadId: threadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [ComputeGrantId.make(`setting:${docker.adapterId}`)],
      createdAtMs: now,
    });
    state.leftOut = [{ root: 0, path: "credentials.ts", reason: "name" }];
    const { message } = yield* service.parentFiles(otherId).pipe(Effect.flip);
    state.leftOut = [];
    assert.match(message, /could not be saved.*approve `credentials\.ts`.*Isolation "shared"/);
    const snapshotDigest = yield* service.parentFiles(otherId);
    if (!snapshotDigest) return assert.fail("expected the parent's files");
    const { binding: parent } = yield* service.binding(owner, { threadId });
    assert.equal(parent?.snapshotDigest, snapshotDigest);

    state.createdName = "task";
    yield* service.startSandbox({
      threadId: otherId,
      source: { snapshotDigest },
      onProgress: () => Effect.void,
    });
    const { binding } = yield* service.binding(other, { threadId: otherId });
    assert.deepInclude(binding, { state: "bound", snapshotDigest });
    assert.notEqual(binding?.workspaceId, parent?.workspaceId);
    assert.equal((yield* service.session(other, { threadId: otherId }))?.startChanges, "parent");
    const workspace = yield* store.workspaces.get(binding!.workspaceId);
    assert.equal(workspace?.value.parentSnapshot, snapshotDigest);
    assert.isNull(yield* service.parentFiles(otherId));
    const sizes = [];
    for (const id of [threadId, otherId]) {
      const receipt = yield* store.operations.byRequest({
        namespace: fingerprint(["thread", id]),
        threadId: id,
        verb: "create",
        clientRequestId: "start:0",
      });
      sizes.push(receipt?.value.quote?.resources.cpuMillicores);
    }
    assert.deepEqual(sizes, [2000, 1000]);

    // A thread of the user's that starts from a run has the same files, but no parent. The changes
    // of the run's workspace may have been the user's.
    state.changesFrom = "machine";
    yield* allow(7000, 14 * GIB);
    state.createdName = "again";
    yield* service.startSandbox({
      threadId: thirdId,
      source: { snapshotDigest },
      onProgress: () => Effect.void,
    });
    const again = yield* service.session(
      { kind: "thread", threadId: thirdId },
      { threadId: thirdId },
    );
    assert.equal(again?.startChanges, "run");
  }).pipe(Effect.provide(layer)),
);

const answersAt = Effect.fnUntraced(function* (
  store: ComputeStore.ComputeStore["Service"],
  time: number,
  targetId = docker.targetId,
  memoryBytes = total.memoryBytes,
) {
  const row = yield* store.targets.get(targetId);
  if (!row) return assert.fail("expected the sandbox");
  const all = { ...total, memoryBytes: Math.max(total.memoryBytes, memoryBytes) };
  const free = { total: all, available: { ...total, memoryBytes } };
  const seen = { ...free, sampledAtMs: time, receivedAtMs: time };
  yield* store.targets.replace({ ...row.value, lastPingAtMs: time, sample: seen }, row.version);
});

it.effect("saves a bound sandbox after a start and through its last minutes", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 60 * 60_000;
    const { service, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    yield* service.bind(other, { ...bind, threadId: otherId });
    yield* service.bind(owner, bind);
    const captured: ThreadId[] = [];
    let answer = failure("unavailable", "channel");
    const capture = (_: ComputeActor, input: { readonly threadId: ThreadId }) => {
      if (input.threadId === otherId) return Effect.never;
      captured.push(input.threadId);
      return Effect.fail(answer);
    };
    yield* captureUnattended(store, capture, () => Effect.succeed("changed")).pipe(
      Effect.forkScoped,
    );
    const at = Effect.fnUntraced(function* (time: number) {
      yield* answersAt(store, time);
      yield* TestClock.setTime(time);
      return captured.length;
    });
    assert.equal(yield* at(now + 30_000), 1);
    // T3 was still connecting to the sandbox, so it tries again.
    assert.equal(yield* at(now + 60_000), 2);
    answer = failure("approval_required", "workspace");
    assert.equal(yield* at(now + 90_000), 3);
    assert.equal(yield* at(now + 120_000), 3);
    // Early enough for the longest save there may be, as the stop comes 2 minutes before the end.
    assert.equal(yield* at(expiresAtMs - 12 * 60_000), 4);
    assert.equal(yield* at(expiresAtMs - 8 * 60_000), 4);
    assert.equal(yield* at(expiresAtMs - 7 * 60_000), 5);
    assert.equal(yield* at(expiresAtMs - 6 * 60_000), 6);
    // It got another hour, so its end comes once more.
    const { value, version } = (yield* store.targets.get(docker.targetId))!;
    yield* store.targets.replace({ ...value, expiresAtMs: expiresAtMs + 3_600_000 }, version);
    assert.equal(yield* at(expiresAtMs + 40 * 60_000), 6);
    assert.equal(yield* at(expiresAtMs + 48 * 60_000), 7);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("ends the wait for kept files once somebody needs the workspace, newest files last", () =>
  Effect.gen(function* () {
    const { ports, state, store } = yield* fixture([docker]);
    state.kept = { threadId, entries: [], older: "late" };
    const patiences: unknown[] = [];
    const fetching = yield* Deferred.make<void>();
    const service = makeController({
      ...ports,
      workspaces: {
        ...ports.workspaces,
        // What it has of the project is fixed before it waits, as in the real one.
        capture: Effect.fnUntraced(function* (access, asked) {
          const saved = yield* ports.workspaces.capture(access, asked);
          const patience = yield* KeptPatience;
          patiences.push(patience);
          yield* Deferred.succeed(fetching, undefined);
          if (patience !== 0) yield* Effect.timeoutOption(yield* KeptCut, patience);
          return saved;
        }),
      },
    });
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const t3 = { kind: "t3", threadId } as const;
    const save = (clientRequestId: string) =>
      service.capture(t3, { threadId, bindingRevision, clientRequestId });
    // The store answers at once, so by then whoever came last waits for the workspace.
    const inLine = Effect.repeat(Effect.yieldNow, { times: 200 });
    state.file = "older.txt";
    const patient = yield* save("patient").pipe(
      Effect.provideService(KeptPatience, "4 minutes"),
      Effect.forkScoped,
    );
    yield* Deferred.await(fetching);

    // Another patient one waits its turn. The parent's files for a child don't, with no time passing.
    const second = yield* save("second").pipe(
      Effect.provideService(KeptPatience, "4 minutes"),
      Effect.forkScoped,
    );
    yield* inLine;
    assert.isUndefined(patient.pollUnsafe());
    yield* store.delegations.insert({
      threadId: otherId,
      parentThreadId: threadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [],
      createdAtMs: now,
    });
    state.file = "newer.txt";
    const digest = yield* service.parentFiles(otherId);
    yield* Fiber.join(patient);
    yield* Fiber.join(second);
    assert.deepEqual(patiences, ["4 minutes", "4 minutes", 0]);
    const { snapshotDigest } = (yield* store.bindings.get(threadId))!.value.binding!;
    assert.equal(snapshotDigest, digest);
    const snapshot = (yield* store.snapshots.get(snapshotDigest!))?.value;
    assert.isTrue(snapshot?.entries.some(({ path }) => path === "newer.txt"));

    // An ordinary save has its own short wait, but not for what the one before was just fetching.
    patiences.length = 0;
    const turn = yield* save("turn:a").pipe(Effect.forkScoped);
    yield* inLine;
    const next = yield* save("turn:b").pipe(Effect.forkScoped);
    yield* Fiber.join(turn);
    yield* Fiber.join(next);
    assert.deepEqual(patiences, ["5 seconds", 0]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("goes on bringing the kept files of a thread that has nothing to do", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 5 * 3_600_000;
    const { ports, state, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    const file = (path: string) => ({
      root: 0,
      path,
      layer: "worktree" as const,
      value: { kind: "file" as const, digest: fingerprint(path), sizeBytes: 1, executable: false },
      approval: "policy" as const,
    });
    let waits = 0;
    let kept: ComputeKept = { threadId, entries: [], older: "late" };
    const service = makeController({
      ...ports,
      workspaces: {
        ...ports.workspaces,
        capture: (access, asked) =>
          Effect.flatMap(KeptPatience, (patience) => {
            // Each wait brings one more file, but the third one nothing.
            if (patience === "2 minutes" && ++waits !== 3) {
              const entries = [...kept.entries, file(`${waits}.bin`)];
              kept = { threadId, entries, ...(waits < 4 && { older: "late" }) };
            }
            state.kept = kept;
            return ports.workspaces.capture(access, asked);
          }),
      },
    });
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    yield* TestClock.setTime(now);
    // The turn's own save, from before T3 was started again.
    yield* service.capture(owner, { threadId, bindingRevision, clientRequestId: "turn:a" });
    yield* captureUnattended(store, service.capture, (binding, status) =>
      sinceSave(ports, binding, status),
    ).pipe(Effect.forkScoped);
    const tries: number[] = [];
    for (let minutes = 0.5; minutes <= 60; minutes += 0.5) {
      const before = waits;
      yield* answersAt(store, now + minutes * 60_000, docker.targetId, GIB);
      yield* TestClock.setTime(now + minutes * 60_000);
      if (waits > before) tries.push(minutes);
    }
    // At once after each that brought something, later after one that didn't, and none once all is here.
    const [first = 0, second = 0, third = 0, last = 0] = tries;
    assert.lengthOf(tries, 4);
    assert.isAtMost(first, 1.5);
    assert.deepEqual([second - first, third - second], [0.5, 0.5]);
    assert.isAtLeast(last - third, 10);
    const { snapshotDigest } = (yield* store.bindings.get(threadId))!.value.binding!;
    const snapshot = (yield* store.snapshots.get(snapshotDigest!))?.value;
    assert.deepEqual([snapshot?.kept?.older, snapshot?.kept?.entries.length], [undefined, 3]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("waits for kept files before a sandbox ends only once every project there is saved", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 60 * 60_000;
    const { service, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    yield* service.bind(other, { ...bind, threadId: otherId });
    yield* service.bind(owner, bind);
    const snapshot: ComputeSnapshotSummary = {
      digest: "a".repeat(64),
      workspaceId: ComputeWorkspaceId.make("work"),
      revision: 1,
      pathCount: 0,
      withheldCount: 0,
      leftOut: { count: 1, files: [{ root: 0, path: "../keep", reason: "link", kept: "late" }] },
      verifiedAtMs: now,
    };
    const asked: Array<readonly [ThreadId, unknown]> = [];
    const capture = (_: ComputeActor, input: { readonly threadId: ThreadId }) =>
      Effect.gen(function* () {
        asked.push([input.threadId, yield* KeptPatience]);
        if (input.threadId === otherId) yield* Effect.sleep("40 seconds");
        return { kind: "captured" as const, snapshot };
      });
    const beforeEnd = (seconds: number) => expiresAtMs - 12 * 60_000 + seconds * 1000;
    yield* TestClock.setTime(beforeEnd(-60));
    yield* answersAt(store, beforeEnd(-60));
    yield* captureUnattended(store, capture, () => Effect.succeed("changed")).pipe(
      Effect.forkScoped,
    );
    const at = Effect.fnUntraced(function* (seconds: number) {
      asked.length = 0;
      yield* answersAt(store, beforeEnd(seconds));
      yield* TestClock.setTime(beforeEnd(seconds));
      return asked.map(([id, patience]) => `${id} ${String(patience)}`).sort();
    });
    const [slow, quick] = [`${otherId} 5 seconds`, `${threadId} 5 seconds`];
    assert.deepEqual(yield* at(-30), [slow, quick]);
    // The first save of the last minutes, for one of them once its save after the start is done.
    assert.deepEqual(yield* at(0), [quick]);
    assert.deepEqual(yield* at(30), [slow]);
    assert.deepEqual(yield* at(60), []);
    assert.deepEqual(yield* at(90), [`${otherId} 2 minutes`, `${threadId} 2 minutes`]);
    assert.deepEqual(yield* at(120), []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("saves the threads of a sandbox in a line after a start, those that changed first", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 60 * 60_000;
    const { ports, service, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    // Its folder is no account's own, so another thread can have written there.
    const { revision: bindingRevision, binding } = yield* service.bind(owner, bind);
    if (!binding) return assert.fail("expected a binding");
    yield* service.capture(owner, { threadId, bindingRevision, clientRequestId: "turn:a" });
    const add = Effect.fnUntraced(function* (id: ThreadId) {
      const saved = (yield* store.bindings.get(threadId))!.value;
      const workspaceId = ComputeWorkspaceId.make(`workspace ${id}`);
      const own = { ...saved.binding!, threadId: id, workspaceId, roots: [threadRoot(id)] };
      yield* store.bindings.insert({ ...saved, threadId: id, binding: own });
      return own;
    });
    yield* add(ThreadId.make("quiet"));
    const ran = [otherId, fourthId];
    for (const id of ran) {
      const { workspaceId, target } = yield* add(id);
      const attemptId = RunAttemptId.make(`attempt ${id}`);
      const times = { startedAtMs: now, endedAtMs: now + 5000, outcome: "succeeded" as const };
      yield* store.runs.insert({ ...runOf(id), attemptId, workspaceId, target, ...times });
    }
    const committed = yield* service.bind(admin, { ...bind, threadId: thirdId });
    const bound = { threadId: thirdId, bindingRevision: committed.revision };
    yield* service.capture(admin, { ...bound, clientRequestId: "turn:b" });
    yield* TestClock.adjust("10 seconds");
    const message = { expectedHead: "b".repeat(40), message: "Mine" };
    yield* service.bringCommits(admin, { ...bound, ...message, push: false });
    assert.notProperty(yield* service.binding(admin, { threadId: thirdId }), "committedAtMs");
    const changed = [...ran, thirdId];

    let started: ThreadId[] = [];
    let atOnce = 0;
    const start = (save: Effect.Effect<void>) =>
      captureUnattended(
        store,
        (_, input) => {
          started.push(input.threadId);
          atOnce++;
          return save.pipe(
            Effect.andThen(Effect.fail(failure("approval_required", "workspace"))),
            Effect.ensuring(Effect.sync(() => atOnce--)),
          );
        },
        (own, status) => sinceSave(ports, own, status),
      ).pipe(Effect.forkScoped);
    const pass = Effect.gen(function* () {
      yield* answersAt(store, yield* Clock.currentTimeMillis);
      yield* TestClock.adjust("10 seconds");
    });

    const loop = yield* start(Effect.sleep("40 seconds"));
    for (let passed = 0; passed < 180_000; passed += 10_000) {
      yield* pass;
      assert.isAtMost(atOnce, 2);
    }
    assert.sameMembers(started.slice(0, 3), changed);
    assert.deepEqual(started.slice(3), [threadId]);
    yield* Fiber.interrupt(loop);

    // Two that hang keep the others waiting, but not once the sandbox is about to end.
    started = [];
    yield* start(Effect.never);
    for (let passed = 0; passed < 60_000; passed += 10_000) yield* pass;
    assert.lengthOf(started, 2);
    yield* answersAt(store, expiresAtMs - 12 * 60_000);
    yield* TestClock.setTime(expiresAtMs - 12 * 60_000);
    for (let passed = 0; passed < 30_000; passed += 10_000) yield* pass;
    assert.sameMembers(started, [...changed, threadId]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("saves a long turn about every ten minutes, and tells nothing new of it", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 5 * 60 * 60_000;
    const { ports, service, state, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const turnEnds = (clientRequestId: string) =>
      service.capture({ kind: "t3", threadId }, { threadId, bindingRevision, clientRequestId });
    const minute = Effect.map(Clock.currentTimeMillis, (atMs) => (atMs - now) / 60_000);
    let saves: number[] = [];
    state.whileSaving = Effect.map(minute, (at) => void saves.push(at));
    let memoryBytes = GIB;
    const until = Effect.fnUntraced(function* (end: number) {
      saves = [];
      while ((yield* minute) < end) {
        yield* answersAt(store, yield* Clock.currentTimeMillis, docker.targetId, memoryBytes);
        yield* TestClock.adjust("10 seconds");
      }
      return saves;
    });
    const last = Effect.map(service.binding(owner, { threadId }), (shown) => ({
      digest: shown.binding?.snapshotDigest,
      leftOut: shown.leftOut?.files,
    }));

    state.inTurn = true;
    yield* captureUnattended(store, service.capture, (binding, status) =>
      sinceSave(ports, binding, status),
    ).pipe(Effect.forkScoped);
    yield* until(1);
    const { digest } = yield* last;
    const big = { root: 0, path: "big.bin", reason: "size", sizeBytes: 48e6 } as const;
    state.leftOut = [big];
    assert.deepEqual(yield* until(21), [10, 20]);
    const between = yield* last;
    assert.notEqual(between.digest, digest);
    assert.isUndefined(between.leftOut);

    memoryBytes = GIB - 1;
    assert.isEmpty(yield* until(35));
    memoryBytes = GIB;
    assert.deepEqual(yield* until(36), [35.5]);

    // The turn ends just before the next one is due, and its save goes on past that.
    assert.isEmpty(yield* until(45));
    const noted = state.whileSaving;
    state.whileSaving = noted.pipe(Effect.andThen(Effect.sleep("2 minutes")));
    const end = yield* turnEnds("turn:a").pipe(Effect.forkChild);
    assert.deepEqual(yield* until(47.5), [45]);
    yield* Fiber.join(end);
    state.whileSaving = noted;
    assert.deepEqual((yield* last).leftOut, [big]);
    assert.deepEqual(yield* until(56), [55]);

    // It is saved, and T3 knows of nothing that has changed since.
    yield* turnEnds("turn:b");
    state.inTurn = false;
    assert.isEmpty(yield* until(80));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("saves long turns in one sandbox one at a time, and not beside another save", () =>
  Effect.gen(function* () {
    const expiresAtMs = now + 5 * 60 * 60_000;
    const { ports, service, state, store } = yield* fixture([{ ...docker, expiresAtMs }]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    yield* service.bind(other, { ...bind, threadId: otherId });
    state.inTurn = true;
    let atOnce = 0;
    let most = 0;
    let saves = 0;
    state.whileSaving = Effect.suspend(() => {
      saves++;
      most = Math.max(most, ++atOnce);
      return Effect.sleep("50 seconds").pipe(Effect.ensuring(Effect.sync(() => atOnce--)));
    });
    yield* captureUnattended(store, service.capture, (binding, status) =>
      sinceSave(ports, binding, status),
    ).pipe(Effect.forkScoped);
    const pass = Effect.fnUntraced(function* (minutes: number) {
      for (let passed = 0; passed < minutes * 6; passed++) {
        yield* answersAt(store, yield* Clock.currentTimeMillis, docker.targetId, GIB);
        yield* TestClock.adjust("10 seconds");
      }
    });
    yield* pass(5);
    saves = most = 0;
    // A person saves one of them for longer than the others wait.
    const during = state.whileSaving;
    state.whileSaving = Effect.sleep("10 minutes");
    const asked = yield* service
      .capture(admin, { threadId, bindingRevision, clientRequestId: "by hand" })
      .pipe(Effect.forkChild);
    yield* pass(1);
    state.whileSaving = during;
    yield* pass(8.5);
    assert.equal(saves, 0);
    yield* pass(6);
    yield* Fiber.join(asked);
    assert.equal(saves, 2);
    assert.equal(most, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("stops a sandbox for a person only once a long save is done", () =>
  Effect.gen(function* () {
    const { service, state, store, calls } = yield* fixture([docker]);
    yield* service.bind(owner, bind);
    let saves = 0;
    state.whileSaving = Effect.suspend(() =>
      ++saves === 1 ? Effect.sleep("4 minutes") : Effect.void,
    );
    const stop = yield* service
      .stopSandbox(admin, { clientRequestId: "stop", target: ref(docker) })
      .pipe(Effect.forkChild);
    for (let passed = 0; passed < 230_000; passed += 10_000) {
      yield* answersAt(store, yield* Clock.currentTimeMillis);
      yield* TestClock.adjust("10 seconds");
    }
    assert.notInclude(calls, "stop");
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(stop);
    assert.include(calls, "stop");
    // What the thread did during the first one is saved too.
    assert.equal(saves, 2);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("asks a person before it stops a sandbox whose work can't be saved", () =>
  Effect.gen(function* () {
    const { ports, state, store, calls } = yield* fixture([docker]);
    const { capture } = ports.workspaces;
    const hangs = yield* Deferred.make<void>();
    let saves = 0;
    let cut = false;
    const service = makeController({
      ...ports,
      workspaces: {
        ...ports.workspaces,
        capture: (access, options) =>
          access.threadId === otherId
            ? Deferred.succeed(hangs, undefined).pipe(Effect.andThen(Effect.never))
            : cut
              ? Effect.fail(failure("unavailable", "channel"))
              : capture(access, options).pipe(Effect.tap(() => Effect.sync(() => saves++))),
      },
    });
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    yield* service.bind(other, { ...bind, threadId: otherId });
    const { holdId } = yield* service.place(owner, request);
    yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "job",
      target: ref(docker),
      holdId,
      operation: { kind: "exec", command: "serve", cwd: "/src", detached: true },
    });
    const stop = (id: string, generation = docker.generation, actor: ComputeActor = admin) =>
      service.stopSandbox(actor, {
        clientRequestId: id,
        target: { ...ref(docker), generation },
        ...(id !== "asks" && { withoutSaving: [otherId] }),
      });
    const stops = () => calls.filter((call) => call === "stop").length;

    assert.equal((yield* stop("thread", 1, owner).pipe(Effect.flip)).code, "denied");
    assert.deepInclude(yield* stop("old", 2).pipe(Effect.flip), {
      code: "unavailable",
      reason: "generation",
    });
    const asks = yield* stop("asks").pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(hangs);
    const answers = Effect.fnUntraced(function* (channelReady: boolean) {
      const row = (yield* store.targets.get(docker.targetId))!;
      yield* store.targets.replace({ ...row.value, channelReady }, row.version);
    });
    yield* answers(false);
    yield* TestClock.adjust("5 seconds");
    const { code, reason, unsaved } = yield* Fiber.join(asks);
    assert.deepEqual([code, reason], ["approval_required", "unsaved"]);
    assert.deepEqual(unsaved, [{ threadId: otherId }]);
    // The first thread has worked on, which nobody was shown.
    cut = true;
    const more = yield* stop("more").pipe(Effect.flip);
    assert.sameMembers(more.unsaved?.map((thread) => thread.threadId) ?? [], [threadId, otherId]);
    assert.equal(stops(), 0);
    assert.equal(saves, 1);

    cut = false;
    yield* answers(true);
    state.providerRefuses = failure("denied", "provider");
    assert.equal((yield* stop("refused").pipe(Effect.flip)).code, "denied");
    assert.equal(saves, 2);
    assert.equal((yield* store.targets.get(docker.targetId))?.value.status, "running");
    assert.lengthOf(yield* store.jobs.active(), 1);

    state.providerRefuses = null;
    const [first, second] = yield* Effect.all([
      stop("first").pipe(Effect.forkChild),
      stop("second").pipe(Effect.forkChild),
    ]);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    yield* stop("first");
    yield* stop("later");
    assert.equal(stops(), 2);
    assert.lengthOf(yield* store.jobs.active(), 0);
    assert.notEqual((yield* store.holds.get(holdId))?.value.state, "active");
    const status = yield* service.binding(owner, { threadId });
    assert.equal(status.ended?.reason, "stopped");
    assert.isNumber(status.savedAtMs);
    assert.notProperty(yield* service.binding(other, { threadId: otherId }), "savedAtMs");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "moves a thread from its own snapshot while a finished subagent saves the same files",
  () =>
    Effect.gen(function* () {
      const expiresAtMs = now + 10 * 60_000;
      const { ports, state, store } = yield* fixture([{ ...docker, expiresAtMs }, boat]);
      const file = (path: string): ComputeSnapshotEntry => ({
        root: 0,
        path,
        layer: "worktree",
        value: { kind: "file", digest: fingerprint(path), sizeBytes: 9, executable: false },
        approval: "exception",
      });
      let files = [file("a.bin"), file("b.bin")];
      let running = 0;
      const capture: ControllerPorts["workspaces"]["capture"] = Effect.fnUntraced(function* (
        access,
        { exceptions, approved, leaveOut },
      ) {
        assert.equal(++running, 1, "two captures of one workspace at once");
        yield* Effect.yieldNow;
        running--;
        const pending = files.filter(
          (entry) =>
            entry.approval === "exception" &&
            !approved?.some(({ digest }) => digest === fingerprint(entry)),
        );
        const asked = captureExceptions(pending);
        const leaves = leaveOut === "unapproved";
        if (!leaves && asked && exceptions?.digest !== asked.digest) return asked;
        const row = yield* store.workspaces.get(access.workspaceId).pipe(Effect.orDie);
        const revision = (row?.value.revision ?? 0) + 1;
        return {
          digest: fingerprint([access.workspaceId, revision]),
          workspaceId: access.workspaceId,
          revision,
          policyRevision: 1,
          bases: [{ root: access.roots[0]!, commit: null, treeDigest: "e".repeat(64) }],
          entries: leaves ? files.filter((entry) => !pending.includes(entry)) : files,
          withheld: [],
          withheldCount: 0,
          ...(leaves &&
            leftOutFields(pending.map(({ path }) => ({ root: 0, path, reason: "size" })))),
          verifiedAtMs: now,
        };
      });
      const start = Effect.gen(function* () {
        const service = makeController({ ...ports, workspaces: { ...ports.workspaces, capture } });
        const loop = yield* captureUnattended(store, service.capture, () =>
          Effect.succeed("changed"),
        ).pipe(Effect.forkScoped);
        return { service, loop };
      });
      const at = Effect.fnUntraced(function* (time: number) {
        const seen = { ...sample, sampledAtMs: time, receivedAtMs: time };
        state.targets = state.targets.map((t) => ({ ...t, lastPingAtMs: time, sample: seen }));
        for (const next of state.targets) {
          const row = yield* store.targets.get(next.targetId);
          if (row) yield* store.targets.replace(next, row.version);
        }
        yield* TestClock.setTime(time);
      });
      const saved = Effect.fnUntraced(function* (id: ThreadId) {
        return (yield* store.bindings.get(id))?.value.binding?.snapshotDigest ?? null;
      });

      const service = makeController({ ...ports, workspaces: { ...ports.workspaces, capture } });
      const parent = { threadId: otherId, bindingRevision: 1 };
      const { binding } = yield* service.bind(other, { ...bind, threadId: otherId });
      if (!binding) return assert.fail("expected a binding");
      yield* store.bindings.insert({ threadId, revision: 1, binding: { ...binding, threadId } });
      const approve = Effect.fnUntraced(function* (thread: typeof parent) {
        const asked = yield* service.capture(admin, { ...thread, clientRequestId: "ask" });
        if (asked.kind !== "approval") return yield* Effect.die("expected an approval request");
        const { exceptions } = asked;
        yield* service.capture(admin, { ...thread, clientRequestId: "approve", exceptions });
      });
      yield* approve(parent);
      yield* approve({ ...parent, threadId });

      // A file someone approved is gone. The other is still what they approved.
      files = [file("b.bin")];
      const first = yield* saved(otherId);
      const { loop } = yield* start;
      yield* at(now + 30_000);
      const second = yield* saved(otherId);
      assert.notEqual(second, first);
      yield* Fiber.interrupt(loop);

      files = [file("b.bin"), { ...file("gone"), value: { kind: "deleted" }, approval: "policy" }];
      const { service: restarted } = yield* start;
      yield* at(expiresAtMs - 4 * 60_000);
      const own = yield* saved(otherId);
      const childs = yield* saved(threadId);
      if (!own || !childs) return assert.fail("expected both snapshots");
      assert.notEqual(own, second);
      assert.equal(
        (yield* store.workspaces.get(binding.workspaceId))?.value.snapshotDigest,
        childs,
      );

      // Never approved, so it is not saved without a person. The rest is.
      files = [file("b.bin"), file("c.bin")];
      const rest = yield* restarted.capture(other, { ...parent, clientRequestId: "rest" });
      if (rest.kind !== "captured") return assert.fail("expected a snapshot");
      assert.equal(rest.snapshot.pathCount, 1);
      assert.deepEqual(rest.snapshot.leftOut?.files, [{ root: 0, path: "c.bin", reason: "size" }]);
      const partial = yield* saved(otherId);

      const move = (snapshotDigest: string) =>
        restarted.replace(admin, {
          ...parent,
          target: ref(boat),
          snapshotDigest,
          clientRequestId: `move ${snapshotDigest}`,
          acceptRecoveryGap: true,
        });
      assert.equal((yield* Effect.flip(move(childs))).code, "snapshot_mismatch");

      // What an ended run started from can still be listed, but not moved from.
      if (!first) return assert.fail("expected the first snapshot");
      const ended = runOf(otherId, { snapshotDigest: first, endedAtMs: now, outcome: "succeeded" });
      yield* store.runs.insert(ended);
      yield* store.snapshots.removeUnused(Infinity);
      const page = { threadId: otherId, offset: 0, limit: 10 };
      const listed = yield* restarted.snapshot(admin, { ...page, digest: first });
      assert.deepEqual(
        listed.entries.map(({ path }) => path),
        ["a.bin", "b.bin"],
      );
      assert.equal((yield* Effect.flip(move(first))).code, "snapshot_mismatch");
      const unnamed = restarted.snapshot(admin, { ...page, digest: second! });
      assert.equal((yield* Effect.flip(unnamed)).code, "not_found");
      const moved = yield* move(partial!);
      assert.equal(moved.binding?.snapshotDigest, partial);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

const freePort = Effect.callback<number>((resume) => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as NodeNet.AddressInfo;
    server.close(() => resume(Effect.succeed(port)));
  });
});

it.live.each(["refused", "lost", "cancelled", "restarted"] as const)(
  "a move that is %s leaves the thread and its running work where they were",
  (end) =>
    Effect.gen(function* () {
      const workers = yield* makeWorkers;
      const { ports, client, threadId, root, revision: bindingRevision, state, second } = workers;
      let { service } = workers;
      const send = (clientRequestId: string, operation: ComputeOperation, target = {}) =>
        service.dispatch(client, {
          threadId,
          bindingRevision,
          clientRequestId,
          operation,
          ...target,
        });
      const start = Effect.fnUntraced(function* (operation: ComputeOperation) {
        const result = yield* send(operation.kind, operation);
        return result.kind === "job" ? result.job.jobId : yield* Effect.die("not a job");
      });
      const port = yield* freePort;
      const serviceJobId = yield* start({
        kind: "service",
        cwd: root,
        port,
        command: `exec '${process.execPath}' -e 'require("http").createServer((_, r) => r.end("page")).listen(${port}, "127.0.0.1", () => console.log("up"))'`,
      });
      yield* service.jobEvents(client, { threadId, jobId: serviceJobId, after: 0 }).pipe(
        Stream.takeUntil((event) => event.kind === "output" && event.data.includes("up")),
        Stream.runDrain,
      );
      const shell = yield* start({ kind: "terminal", cwd: root, columns: 80, rows: 24 });
      const page = Effect.gen(function* () {
        const found = yield* service.service(client, { threadId, port });
        assert.deepEqual(found, { threadId, serviceJobId, port });
        const get = new TextEncoder().encode("GET / HTTP/1.0\r\n\r\n");
        const text = yield* service
          .tunnel(client, { threadId, serviceJobId, port }, Stream.make(get))
          .pipe(Stream.decodeText(), Stream.mkString);
        assert.include(text, "page");
      });
      const { snapshot } = yield* service
        .capture(client, { threadId, bindingRevision, clientRequestId: "capture" })
        .pipe(Effect.filterOrFail((result) => result.kind === "captured"));
      const before = yield* service.binding(client, { threadId });
      assert.equal(before.binding?.snapshotDigest, snapshot.digest);

      const list = { kind: "list" as const, path: root };
      const reached = yield* Deferred.make<void>();
      state.restoring = Effect.fnUntraced(function* ({ request }) {
        yield* request({ kind: "dispatch", operation: list });
        yield* Deferred.succeed(reached, undefined);
        if (end === "refused") return yield* failure("busy", "workspace");
        if (end !== "lost") return yield* Effect.never;
        state.down.add(second.targetId);
        yield* request({ kind: "dispatch", operation: list });
      });
      const moving = yield* workers.move("move").pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(reached);
      if (end === "refused" || end === "lost") {
        assert.equal((yield* Fiber.join(moving)).code, end === "refused" ? "busy" : "unavailable");
      } else {
        assert.equal((yield* service.binding(client, { threadId })).binding?.state, "replacing");
        yield* page;
        if (end === "cancelled") yield* Fiber.interrupt(moving);
        else {
          yield* ports.store.transaction(recoverPreparations(ports.store));
          service = makeController(ports);
          yield* service.list(client, { threadId });
        }
      }

      assert.deepEqual(yield* service.binding(client, { threadId }), before);
      yield* page;
      yield* service.terminal(client, {
        threadId,
        jobId: shell,
        action: { kind: "input", data: "echo typed > typed\n" },
      });
      const wait = "until [ -s typed ]; do sleep 0.05; done; cat typed";
      const ran = yield* send("after", { kind: "exec", cwd: root, command: wait });
      assert.equal(ran.kind === "job" && ran.output?.stdout, "typed\n");

      state.restoring = () => Effect.void;
      state.down.clear();
      yield* service.list(client, { threadId });
      yield* send("one-off on the other sandbox", list, { target: second });
      const moved = yield* workers.move("move again");
      assert.deepInclude(moved.binding, { state: "bound", target: second });
      assert.equal((yield* send("late", list).pipe(Effect.flip)).code, "stale_binding");
    }).pipe(
      Effect.scoped,
      Effect.provide([layer, NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer))]),
    ),
);

it.effect("keeps an occupied metered lease charged through cancel, release and expiry", () =>
  Effect.gen(function* () {
    const { store, service, state } = yield* fixture([
      {
        ...docker,
        cost: { kind: "metered", rateRevision: 1, hourlyMicros: 1, validUntilMs: now + 60_000 },
      },
    ]);
    const input = {
      threadId,
      target: ref(docker),
      clientRequestId: "dedicated",
      ttlSeconds: 60,
      maxCostMicros: 1,
    };
    assert.equal((yield* service.lease(owner, input).pipe(Effect.flip)).reason, "rate");
    yield* service.setBudget(admin, budget);
    yield* service.setBudget(admin, nextBudget);
    const lease = yield* service.lease(owner, input);
    assert.equal(lease.reservedMicros, 1);
    const status = yield* service.bind(owner, { ...bind, holdId: lease.holdId });
    const result = yield* service.dispatch(owner, {
      threadId,
      bindingRevision: status.revision,
      clientRequestId: "start",
      holdId: lease.holdId,
      operation: { kind: "service", cwd: "/src", command: "serve", port: 9000 },
    });
    if (result.kind !== "job") return assert.fail("service must have a tracked job");
    const { jobId } = result.job;
    const wrongPort = { threadId, serviceJobId: jobId, port: 9001 };
    assert.equal(
      (yield* service.tunnel(owner, wrongPort, Stream.never).pipe(Stream.runDrain, Effect.flip))
        .reason,
      "job",
    );
    const site = { threadId, host: "example.com", port: 443 };
    const hello = Stream.make(new TextEncoder().encode("hello"));
    const visit = (actor: ComputeActor) =>
      service.connect(actor, site, hello).pipe(Stream.decodeText(), Stream.mkString);
    assert.equal(yield* visit(owner), "hello");
    assert.equal((yield* visit(other).pipe(Effect.flip)).code, "denied");
    state.revoked = true;
    assert.equal((yield* visit(owner).pipe(Effect.flip)).reason, "grant");
    assert.equal(
      (yield* service.job(owner, { threadId, jobId }).pipe(Effect.flip)).reason,
      "grant",
    );
    assert.equal((yield* service.cancel(owner, { threadId, jobId })).state, "cancel_requested");
    assert.equal(
      (yield* service.cancel(other, { threadId, jobId }).pipe(Effect.flip)).code,
      "denied",
    );
    state.revoked = false;
    assert.equal(
      (yield* service.release(owner, {
        threadId,
        holdId: lease.holdId,
        clientRequestId: "release",
      })).state,
      "draining",
    );
    yield* TestClock.setTime(now + 61_000);
    assert.equal((yield* service.inventory(admin)).budget?.reservedMicros, 1);
    const statusExited = { state: "exited" as const, exit: terminated };
    assert.equal((yield* recordStatus(store, jobId, statusExited)).state, "cancelled");
    yield* recordStatus(store, jobId, statusExited);
    yield* service.inventory(admin);
    assert.equal((yield* store.budget.get(1))?.value.committedMicros, 1);
    assert.equal((yield* store.budget.get(1))?.value.reservedMicros, 0);
    assert.equal((yield* store.holds.get(lease.holdId))?.value.state, "released");
  }).pipe(Effect.provide(layer)),
);

it.effect("counts pending zero-priced sbx creation against the admin resource quota", () =>
  Effect.gen(function* () {
    const { service, state, calls } = yield* fixture([]);
    yield* service.setBudget(admin, {
      ...budget,
      policy: {
        ...budget.policy,
        capMicros: 0,
        quota: resources,
        rates: [{ adapterId: docker.adapterId, product: "small", hourlyMicros: 0 }],
      },
    });
    state.unknown = true;
    assert.equal((yield* service.create(owner, create).pipe(Effect.flip)).code, "outcome_unknown");
    assert.equal(
      (yield* service.create(owner, { ...create, clientRequestId: "second" }).pipe(Effect.flip))
        .reason,
      "quota",
    );
    assert.deepEqual(calls, ["create"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a created sandbox against the quota until it is stopped", () =>
  Effect.gen(function* () {
    const { service, state, store } = yield* fixture([]);
    yield* service.setBudget(admin, {
      ...budget,
      policy: { ...budget.policy, capMicros: 2, quota: resources },
    });
    const created = yield* service.create(owner, create);
    const second = { ...create, clientRequestId: "second" };
    assert.equal((yield* service.create(owner, second).pipe(Effect.flip)).reason, "quota");
    state.targets = [created];
    yield* service.stop(owner, { threadId, clientRequestId: "stop", target: ref(created) });
    state.targets = [];
    yield* service.list(owner, { threadId });
    assert.equal((yield* store.targets.get(created.targetId))?.value.status, "deleted");
    // The provider's answer here is the same sandbox again, which a second create may not claim.
    assert.equal((yield* service.create(owner, second).pipe(Effect.flip)).code, "outcome_unknown");
  }).pipe(Effect.provide(layer)),
);

it.effect("frees a sandbox from a deleted thread", () =>
  Effect.gen(function* () {
    const { service, store } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const { holdId } = yield* service.place(owner, request);
    const result = yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "serve",
      operation: { kind: "exec", cwd: "/src", command: "serve", detached: true },
    });
    if (result.kind !== "job") return assert.fail("a command must have a tracked job");
    yield* store.transaction(
      applySettlement(store, { threadId, sequence: 1, settledAtMs: now }, true),
    );
    assert.isNull((yield* store.bindings.get(threadId))?.value.binding);
    assert.equal((yield* store.holds.get(holdId))?.value.state, "released");
    const { jobId } = result.job;
    assert.equal((yield* store.jobs.get(jobId))?.value.state, "cancel_requested");
    yield* recordStatus(store, jobId, { state: "exited", exit: terminated });
    yield* service.stop(other, { threadId: otherId, clientRequestId: "stop", target: ref(docker) });
  }).pipe(Effect.provide(layer)),
);

it.effect("starts after a crash during an agent's own move, and with an unreadable record", () =>
  Effect.gen(function* () {
    const { store, ports } = yield* fixture([docker]);
    const reached = yield* Deferred.make<void>();
    const prepare = () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
    const crashing = makeController({ ...ports, workspaces: { ...ports.workspaces, prepare } });
    yield* crashing.bind(owner, bind).pipe(Effect.forkScoped);
    yield* Deferred.await(reached);
    const start = Layer.build(controllerLayer(Effect.succeed(ports))).pipe(
      Effect.map(Context.get(ComputeService)),
    );
    const restarted = yield* start;
    assert.isNull((yield* restarted.binding(admin, { threadId })).binding);

    yield* restarted.bind(owner, { ...bind, expectedRevision: 1, clientRequestId: "again" });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE compute_operations
      SET record_json = json_set(record_json, '$.state', 'unknown', '$.createdAtMs', 'unreadable')`;
    yield* store.operations.pending().pipe(Effect.flip);
    const damaged = yield* start;
    assert.equal((yield* damaged.binding(admin, { threadId })).binding?.state, "bound");
    assert.isNull((yield* damaged.binding(admin, { threadId: otherId })).binding);
    assert.isNull(yield* damaged.session(other, { threadId: otherId }));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("offloads a verified copy once and preserves the original workspace and default", () =>
  Effect.gen(function* () {
    const { service, ports, store, state, requests } = yield* fixture([docker, boat]);
    // The user changes the thread's mode or the budget throughout, and takes no right from it.
    state.changing = true;
    const initial = yield* service.bind(owner, bind);
    const bindingRevision = initial.revision;
    assert.isNotNull(yield* service.session(owner, { threadId }));
    state.whileSaving = Effect.sync(() => {
      state.revoked = true;
    });
    const refused = { threadId, bindingRevision, clientRequestId: "refused" };
    const authority = yield* ports.policy.resolve(owner, threadId);
    const copy = workspaceAccess(ports, owner, authority, initial.binding!, "bind");
    const chunk = copy.request({ kind: "fetchBlob", digest: fingerprint("blob"), offset: 0 });
    yield* chunk;
    assert.equal((yield* service.capture(owner, refused).pipe(Effect.flip)).reason, "grant");
    yield* TestClock.adjust("1 second");
    assert.equal((yield* chunk.pipe(Effect.flip)).reason, "grant");
    state.revoked = false;
    state.whileSaving = Effect.void;
    const result = yield* service.capture(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "capture",
    });
    if (result.kind !== "captured") return assert.fail("expected verified snapshot");
    const input = {
      threadId,
      bindingRevision,
      target: ref(boat),
      snapshotDigest: result.snapshot.digest,
      clientRequestId: "offload",
      operation: { kind: "test" as const, cwd: "/src", command: "test worker-only" },
    };
    // Stopped while its files are copied, it can be asked for again.
    const copying = yield* Deferred.make<void>();
    state.whileRestoring = Effect.andThen(Deferred.succeed(copying, undefined), Effect.never);
    const stopped = yield* Effect.forkChild(service.offload(owner, input));
    yield* Deferred.await(copying);
    yield* Fiber.interrupt(stopped);
    state.whileRestoring = Effect.void;
    const first = yield* service.offload(owner, input);
    if (first.kind !== "job") return assert.fail("offload needs a tracked job");
    assert.equal(first.job.sourceSnapshotDigest, result.snapshot.digest);
    assert.notEqual(first.job.workspaceId, initial.binding?.workspaceId);
    assert.deepEqual(first.job.target, ref(boat));
    assert.deepEqual(yield* service.offload(owner, input), first);
    const jobs = requests.filter(({ command }) => "jobId" in command);
    assert.lengthOf(jobs, 1);
    yield* Stream.runDrain(
      service.jobEvents(owner, { threadId, jobId: first.job.jobId, after: 0 }),
    );
    const { binding: current, targetName } = yield* service.binding(owner, { threadId });
    assert.equal(targetName, docker.name);
    assert.deepEqual(current?.target, initial.binding?.target);
    assert.equal(current?.workspaceId, initial.binding?.workspaceId);

    const { jobId } = first.job;
    const work = service.bringOffloadWork(owner, { threadId, jobId });
    assert.equal((yield* work.pipe(Effect.flip)).code, "busy");
    // The next job there takes the folder of this one, so it waits for it and for its files' save.
    const next = service.offload(owner, { ...input, clientRequestId: "next" });
    assert.equal((yield* next.pipe(Effect.flip)).reason, "job");
    yield* recordStatus(store, jobId, { state: "exited", exit: terminated });
    // So does a plain command there.
    const command = yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      target: ref(boat),
      clientRequestId: "command",
      operation: { kind: "exec", cwd: "/src", command: "make", detached: true },
    });
    if (command.kind !== "job") return assert.fail("a command must have a tracked job");
    assert.equal((yield* next.pipe(Effect.flip)).reason, "job");
    yield* recordStatus(store, command.job.jobId, { state: "exited", exit: terminated });
    state.whileSaving = Effect.fail(failure("unavailable", "workspace"));
    assert.equal((yield* next.pipe(Effect.flip)).reason, "unsaved");
    state.whileSaving = Effect.void;
    const later = yield* next;
    if (later.kind !== "job") return assert.fail("offload needs a tracked job");
    assert.deepEqual(yield* next, later);
    const left = (yield* store.workspaces.get(first.job.workspaceId))!.value.snapshotDigest!;
    assert.notEqual(left, result.snapshot.digest);
    // The thread saves again meanwhile, and what the job started from and left is still needed.
    const { value: status, version } = (yield* store.bindings.get(threadId))!;
    const binding = { ...current!, snapshotDigest: null };
    yield* store.bindings.replace({ ...status, binding }, version);
    yield* store.snapshots.removeUnused(Infinity);
    assert.isNotNull(yield* store.snapshots.get(left));
    assert.deepEqual(yield* work, { branch: "t3-offload/thread" });
    // The thread can lose that branch with its sandbox, so the files are still kept and sent again.
    const { value: brought } = (yield* store.workspaces.get(first.job.workspaceId))!;
    yield* store.snapshots.removeUnused(Infinity);
    assert.isNotNull(yield* store.snapshots.get(brought.snapshotDigest!));
    const twice = yield* work;
    assert.equal(twice.branch, "t3-offload/thread");
    assert.include(twice.note, "already");
    assert.lengthOf(state.received, 2);
    // A new sandbox lacks the commit the job began at, and the thread's own can't be sent there.
    state.whileReceiving = Effect.suspend(() => {
      state.problems = [{ rule: "withheld_file", commit: "a".repeat(40), path: ".env.test" }];
      return Effect.fail(failure("not_found", "expired"));
    });
    const refusal = yield* work;
    assert.hasAllKeys(refusal, ["problem"]);
    assert.include(refusal.problem, "`.env.test`");
    const theirs = service.bringOffloadWork(other, { threadId: otherId, jobId });
    assert.equal((yield* theirs.pipe(Effect.flip)).code, "denied");
  }).pipe(Effect.provide(layer)),
);

it.effect("saves an offloaded job's files again and again, and keeps those of the last jobs", () =>
  Effect.gen(function* () {
    const { service, store, state } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const captured = yield* service.capture(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "capture",
    });
    if (captured.kind !== "captured") return assert.fail("expected verified snapshot");
    const offload = Effect.fnUntraced(function* (clientRequestId: string, started = true) {
      const result = yield* service.offload(owner, {
        threadId,
        bindingRevision,
        clientRequestId,
        target: ref(boat),
        snapshotDigest: captured.snapshot.digest,
        operation: { kind: "test", cwd: "/src", command: "test" },
      });
      if (result.kind !== "job") return yield* Effect.die("offload needs a tracked job");
      const { jobId } = result.job;
      if (started) yield* recordStatus(store, jobId, { state: "exited", exit: terminated });
      else {
        const { value, version } = (yield* store.jobs.get(jobId))!;
        yield* store.jobs.replace({ ...value, state: "not_started", handle: null }, version);
      }
      return jobId;
    });
    const bring = (jobId: ComputeJobId) => service.bringOffloadWork(owner, { threadId, jobId });

    const large = yield* offload("large");
    state.leftOut = [{ root: 0, path: "big.bin", reason: "size", sizeBytes: 1 }];
    const partly = yield* bring(large);
    assert.include(partly.problem, "big.bin");
    state.leftOut = [{ root: 0, path: "key.txt", reason: "name", savedValue: "KEY" }];
    const holding = yield* bring(large);
    assert.include(holding.problem, "key.txt (KEY)");
    assert.notInclude(holding.problem, "Print");
    state.leftOut = [];
    state.whileSaving = Effect.fail(failure("invalid_request", "quota"));
    assert.include((yield* bring(large)).problem, "2 GB");
    // What was put right since the last save would be lost without a new one.
    state.whileSaving = Effect.fail(failure("unavailable", "channel"));
    assert.deepInclude(yield* offload("merging").pipe(Effect.flip), { reason: "channel" });
    state.whileSaving = Effect.void;
    const merging = yield* offload("merging");
    state.whileSaving = Effect.fail(failure("not_found", "roots"));
    const whole = yield* bring(large);
    assert.equal(whole.branch, "t3-offload/thread");
    assert.notProperty(whole, "problem");
    state.whileSaving = Effect.void;

    state.merging = true;
    const { problem, branch } = yield* bring(merging);
    assert.include(problem, "git merge --abort");
    assert.isUndefined(branch);
    // The sandbox stays open to the thread, and the files can still be brought.
    const last = yield* offload("last");
    state.merging = false;
    state.whileSaving = Effect.fail(failure("not_found", "roots"));
    const stopped = yield* bring(merging);
    assert.equal(stopped.branch, "t3-offload/thread");
    assert.include(stopped.note, "conflict marks");
    assert.notProperty(stopped, "problem");
    state.whileSaving = Effect.void;

    // Only so many are kept, and jobs that left nothing don't count.
    for (let at = 1; at < ComputeStore.OFFLOADS_KEPT; at++) yield* offload(`more-${at}`);
    yield* offload("never started", false);
    const empty = yield* offload("empty");
    state.unchanged = true;
    assert.deepEqual(yield* bring(empty), {});
    const kept = Effect.gen(function* () {
      const { workspaceId } = (yield* store.jobs.get(empty))!.value;
      yield* store.snapshots.removeUnused(Infinity);
      const { snapshotDigest } = (yield* store.workspaces.get(workspaceId))!.value;
      return (yield* store.snapshots.get(snapshotDigest!)) !== null;
    });
    assert.isTrue(yield* kept);
    for (let at = 0; at < ComputeStore.OFFLOADS_KEPT; at++)
      yield* bring(yield* offload(`also-empty-${at}`));
    assert.isFalse(yield* kept);
    state.unchanged = false;
    state.whileSaving = Effect.fail(failure("not_found", "roots"));
    assert.deepEqual(yield* bring(last), { branch: "t3-offload/thread" });
    state.whileSaving = Effect.void;
    const oldest = yield* offload("oldest");
    for (let at = 0; at < ComputeStore.OFFLOADS_KEPT; at++) yield* offload(`even-more-${at}`);
    yield* store.snapshots.removeUnused(Infinity);
    state.whileSaving = Effect.fail(failure("not_found", "roots"));
    assert.equal((yield* bring(oldest).pipe(Effect.flip)).reason, "roots");
  }).pipe(Effect.provide(layer)),
);

it.effect("says which files of the thread's own job a stop could not save", () =>
  Effect.gen(function* () {
    const { service, store, state, grant } = yield* fixture([docker, boat]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    const bound = { threadId, bindingRevision };
    const captured = yield* service.capture(owner, { ...bound, clientRequestId: "files" });
    if (captured.kind !== "captured") return assert.fail("expected verified snapshot");
    const sent = yield* service.offload(owner, {
      ...bound,
      clientRequestId: "job",
      target: ref(boat),
      snapshotDigest: captured.snapshot.digest,
      operation: { kind: "test", cwd: "/src", command: "test" },
    });
    if (sent.kind !== "job") return assert.fail("offload needs a tracked job");
    const { jobId } = sent.job;
    yield* recordStatus(store, jobId, { state: "exited", exit: terminated });
    yield* store.grants.insert(
      grant("stop", {
        kind: "sandbox",
        target: ref(boat),
        operations: ["stop"],
        roots: ["/src"],
      }),
    );
    state.whileSaving = Effect.fail(failure("invalid_request", "quota"));
    const stop = { threadId, clientRequestId: "stop", target: ref(boat) };
    assert.deepEqual(yield* service.stop(owner, stop), {
      unsaved: { jobId, folders: ["/src"] },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "stops a sandbox with another thread's job files only for a person who gives them up",
  () =>
    Effect.gen(function* () {
      const { service, store, state, grant, calls } = yield* fixture([docker, boat]);
      const { revision: bindingRevision } = yield* service.bind(owner, bind);
      const bound = { threadId, bindingRevision };
      const captured = yield* service.capture(owner, { ...bound, clientRequestId: "files" });
      if (captured.kind !== "captured") return assert.fail("expected verified snapshot");
      const sent = yield* service.offload(owner, {
        ...bound,
        clientRequestId: "job",
        target: ref(boat),
        snapshotDigest: captured.snapshot.digest,
        operation: { kind: "test", cwd: "/src", command: "test" },
      });
      if (sent.kind !== "job") return assert.fail("offload needs a tracked job");
      const own = { threadId, clientRequestId: "own stop", target: ref(boat) };
      const running = yield* Effect.flip(service.stop(admin, own));
      assert.deepInclude(running, { code: "busy", reason: "job" });
      assert.include(refusal("stop_compute", running).message, sent.job.jobId);
      yield* recordStatus(store, sent.job.jobId, { state: "exited", exit: terminated });
      const theirs = grant("theirs", {
        kind: "sandbox",
        target: ref(boat),
        operations: ["stop"],
        roots: ["/src"],
      });
      yield* store.grants.insert({ ...theirs, threadId: thirdId });
      state.whileSaving = Effect.fail(failure("invalid_request", "quota"));
      const stop = { threadId: thirdId, clientRequestId: "stop", target: ref(boat) };
      const agent = yield* Effect.flip(service.stop({ kind: "thread", threadId: thirdId }, stop));
      assert.deepInclude(agent, { code: "busy", reason: "lease" });
      assert.include(refusal("stop_compute", agent).message, "Other threads");
      const asked = yield* Effect.flip(service.stop(admin, stop));
      assert.deepInclude(asked, { code: "approval_required", reason: "unsaved" });
      assert.deepEqual(asked.unsaved, [{ threadId }]);
      assert.notInclude(calls, "stop");
      yield* service.stop(admin, { ...stop, withoutSaving: [threadId] });
      assert.include(calls, "stop");
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["away for now", "revoked"] as const)(
  "gives up a task's job files with its right to a shared sandbox only once that is over: %s",
  (right) =>
    Effect.gen(function* () {
      const { ports, start, store, state, grant } = yield* roomy;
      const { capture } = ports.workspaces;
      const service = makeController({
        ...ports,
        workspaces: {
          ...ports.workspaces,
          // As a save does, which asks the worker with the thread's rights.
          capture: (access, options) =>
            Effect.andThen(
              access.request({ kind: "capture", revision: 1 }),
              capture(access, options),
            ),
        },
      });
      assert.equal(yield* start(threadId), "box 1");
      const target = (yield* service.binding(owner, { threadId })).binding!.target;
      yield* store.delegations.insert(childOf(threadId, otherId));
      const roots = [threadRoot(otherId)];
      const operations = ["bind", "capture", "offload"] as const;
      const own = grant("boat", { kind: "sandbox", target: ref(boat), operations, roots });
      yield* store.grants.insert({ ...own, threadId: otherId });
      state.targets = [...state.targets, boat];
      yield* service.list(other, { threadId: otherId });
      const { revision: bindingRevision } = yield* service.bind(other, {
        ...bind,
        threadId: otherId,
        target: ref(boat),
      });
      const bound = { threadId: otherId, bindingRevision };
      const captured = yield* service.capture(other, { ...bound, clientRequestId: "files" });
      if (captured.kind !== "captured") return assert.fail("expected verified snapshot");
      const sent = yield* service.offload(other, {
        ...bound,
        clientRequestId: "job",
        target,
        snapshotDigest: captured.snapshot.digest,
        operation: { kind: "test", cwd: roots[0]!, command: "test" },
      });
      if (sent.kind !== "job") return assert.fail("offload needs a tracked job");
      yield* recordStatus(store, sent.job.jobId, { state: "exited", exit: terminated });

      const { policy } = (yield* store.budget.get(1))!.value;
      yield* service.setBudget(admin, {
        clientRequestId: "none by itself",
        expectedRevision: 2,
        policy: { ...policy, revision: 3, createWithoutAsking: [] },
      });
      if (right === "revoked") {
        const [made] = yield* store.grants.bySetting(now);
        const { grantId, revision: expectedRevision } = made!.value;
        const input = { threadId, grantId, expectedRevision, clientRequestId: "revoke" };
        yield* service.revoke(admin, input);
      }
      const lost = yield* service.stopSandbox(admin, { clientRequestId: "stop", target }).pipe(
        Effect.as([]),
        Effect.catch(({ unsaved = [] }) => Effect.succeed(unsaved)),
      );
      assert.equal(
        lost.some((work) => work.threadId === otherId),
        right === "away for now",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["runs", "ended"] as const)(
  "loses nothing of a job that %s where its thread began, once the thread's own sandbox is gone",
  (job) =>
    Effect.gen(function* () {
      const { service, start, state, store, grant, binding, status, old } = yield* movable;
      const first = binding.target;
      const left = { threadId, bindingRevision: (yield* status).revision };
      yield* service.unbind(admin, { ...left, clientRequestId: "leave" });
      const { roots } = binding;
      // A person's own command is in nobody's way.
      const command = yield* service.startElsewhere(admin, {
        input: {
          threadId,
          clientRequestId: "person",
          place: { kind: "sandbox", target: first },
          command: "npm test",
        },
        onStep: () => Effect.void,
      });
      const operations = ["bind", "capture", "offload", "replace"] as const;
      yield* store.grants.insert(
        grant("boat", { kind: "sandbox", target: ref(boat), operations, roots }),
      );
      state.targets = [...state.targets, boat];
      yield* service.list(owner, { threadId });
      const { revision: bindingRevision } = yield* service.bind(owner, {
        ...bind,
        expectedRevision: (yield* status).revision,
        clientRequestId: "elsewhere",
        target: ref(boat),
      });
      const bound = { threadId, bindingRevision };
      const captured = yield* service.capture(owner, { ...bound, clientRequestId: "files" });
      if (captured.kind !== "captured") return assert.fail("expected verified snapshot");
      const { digest: snapshotDigest } = captured.snapshot;
      const sent = yield* service.offload(owner, {
        ...bound,
        clientRequestId: "job",
        target: first,
        snapshotDigest,
        operation: { kind: "test", cwd: ".", command: "test" },
      });
      if (sent.kind !== "job") return assert.fail("offload needs a tracked job");
      const { jobId, workspaceId } = sent.job;
      state.targets = state.targets.filter(({ targetId }) => targetId !== boat.targetId);
      yield* service.list(owner, { threadId });
      if (job === "runs") {
        assert.equal((yield* start).targetName, "next");
        assert.equal((yield* store.jobs.get(jobId))?.value.state, "running");
        assert.equal(yield* old, "running");
        return;
      }
      for (const id of [jobId, command.jobId])
        yield* recordStatus(store, id, { state: "exited", exit: terminated });
      state.whileSaving = Effect.fail(failure("invalid_request", "quota"));
      yield* service.dropSandbox(threadId);
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* old, "running");
      const stop = { target: first, clientRequestId: "stop" };
      const refused = yield* service.stopSandbox(admin, stop).pipe(Effect.flip);
      assert.deepEqual(refused.unsaved, [{ threadId }]);
      state.whileSaving = Effect.void;
      yield* service.dropSandbox(threadId);
      yield* eventually(Effect.map(old, (is) => is !== "running"));
      const kept = (yield* store.workspaces.get(workspaceId))?.value.snapshotDigest;
      assert.isTrue(kept !== null && kept !== snapshotDigest);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["sandbox", "raw"] as const)(
  "revoking a %s grant stops its own and inherited jobs, even on a worker that is away",
  (kind) =>
    Effect.gen(function* () {
      const { store, ports, service, state, requests, grant, namespaces } = yield* fixture([
        docker,
      ]);
      const machine = rawTarget(environmentId, "link", "Machine");
      yield* store.grants.insert(
        grant("machine", { kind: "raw", target: machine, roots, operations: ["read", "exec"] }),
      );
      const grantId = ComputeGrantId.make(kind === "raw" ? "machine" : docker.targetId);
      const start = Effect.fn("compute.startShell")(function* (actor: ComputeActor, id: ThreadId) {
        const { revision } = yield* service.bind(actor, { ...bind, threadId: id });
        const place =
          kind === "raw"
            ? { target: ref(machine) }
            : { holdId: (yield* service.place(actor, { ...request, threadId: id })).holdId };
        const result = yield* service.dispatch(actor, {
          threadId: id,
          bindingRevision: revision,
          clientRequestId: "shell",
          ...place,
          operation: { kind: "terminal", cwd: "/src", columns: 80, rows: 24 },
        });
        if (result.kind !== "job") return yield* Effect.die("a shell must have a tracked job");
        return result.job;
      });
      const shells = [yield* start(owner, threadId), yield* start(other, otherId)];
      const states = Effect.forEach(shells, ({ jobId }) =>
        store.jobs.get(jobId).pipe(Effect.map((row) => row?.value.state)),
      );
      const held = store.holds.active().pipe(Effect.map((rows) => rows.length));
      const type = (action: { kind: "input"; data: string } | { kind: "close" }) =>
        service.terminal(owner, { threadId, jobId: shells[0]!.jobId, action });
      yield* type({ kind: "input", data: "ls" });
      const before = requests.length;
      state.unknown = true;
      yield* service.revoke(admin, {
        threadId,
        grantId,
        expectedRevision: 1,
        clientRequestId: "revoke",
      });
      assert.deepEqual(yield* states, ["cancel_requested", "cancel_requested"]);
      assert.equal(yield* held, kind === "raw" ? 0 : 2);
      assert.equal((yield* type({ kind: "input", data: "ls" }).pipe(Effect.flip)).reason, "grant");
      yield* type({ kind: "close" });
      state.unknown = false;
      state.stops = true;
      yield* reconcile(ports);
      assert.deepEqual(yield* states, ["cancelled", "cancelled"]);
      assert.equal(yield* held, 0);
      assert.deepEqual([...new Set(requests.slice(before).map((r) => r.command.kind))], ["cancel"]);
      assert.equal(namespaces.size, kind === "raw" ? 2 : 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("stops a job whose grant is revoked while the worker is still starting it", () =>
  Effect.gen(function* () {
    const { service, state, requests } = yield* fixture([docker]);
    const { revision: bindingRevision } = yield* service.bind(owner, bind);
    state.stops = true;
    state.duringDispatch = service.revoke(admin, {
      threadId,
      grantId: ComputeGrantId.make(docker.targetId),
      expectedRevision: 1,
      clientRequestId: "revoke",
    });
    const result = yield* service.dispatch(owner, {
      threadId,
      bindingRevision,
      clientRequestId: "run",
      operation: { kind: "exec", command: "sleep 60", cwd: "/src" },
    });
    assert.equal(result.kind === "job" ? result.job.state : null, "cancelled");
    assert.deepEqual(
      requests.map((r) => r.command.kind),
      ["dispatch", "cancel", "cancel"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["sandbox", "raw"] as const)(
  "revoking a %s grant ends the process it started on a real worker",
  (kind) =>
    Effect.gen(function* () {
      const machine = yield* realWorker;
      const { store, service, grant } = yield* fixture([docker], machine);
      const host = rawTarget(environmentId, "link", "Machine");
      yield* store.grants.insert(
        grant("machine", {
          kind: "raw",
          target: host,
          roots: [machine.root],
          operations: ["read", "exec"],
        }),
      );
      const { revision } = yield* service.bind(owner, bind);
      const result = yield* service.dispatch(owner, {
        threadId,
        bindingRevision: revision,
        clientRequestId: "sleep",
        ...(kind === "raw" ? { target: ref(host) } : {}),
        operation: {
          kind: "exec",
          command: "echo up; sleep 300",
          cwd: machine.root,
          detached: true,
        },
      });
      if (result.kind !== "job") return assert.fail("a command needs a tracked job");
      const { job } = result;
      const pid = job.handle?.replace("pid:", "");
      const running = Effect.promise(() =>
        NodeFSP.access(`/proc/${pid}`).then(
          () => true,
          () => false,
        ),
      );
      assert.equal(job.state, "running");
      assert.isTrue(yield* running);
      const asked = { threadId, jobId: job.jobId };
      yield* service.jobEvents(owner, { ...asked, after: 0 }).pipe(Stream.take(1), Stream.runDrain);
      const last = { ...asked, chars: 2 };
      assert.equal((yield* service.jobOutput(owner, last)).output?.stdout, "p\n");
      yield* service.jobOutput(other, { ...last, threadId: otherId }).pipe(Effect.flip);
      yield* service.revoke(admin, {
        threadId,
        grantId: ComputeGrantId.make(kind === "raw" ? "machine" : docker.targetId),
        expectedRevision: 1,
        clientRequestId: "revoke",
      });
      assert.equal((yield* store.jobs.get(job.jobId))?.value.state, "cancelled");
      assert.isFalse(yield* running);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "shows a run only to those who operate its thread and to the thread it does a task for",
  () =>
    Effect.gen(function* () {
      const { store, service, state } = yield* fixture([docker]);
      const commit = "a".repeat(40);
      yield* service.bind(owner, { ...bind, source: { kind: "revision", commit } });
      const context = yield* service.session(owner, { threadId });
      if (!context) return assert.fail("a bound thread needs a session");
      const attemptId = RunAttemptId.make("attempt");
      const withheld = [{ root: 0, path: ".env.example" }];
      const imported = {
        digest: "1".repeat(64),
        workspaceId: context.binding.workspaceId,
        revision: 1,
        policyRevision: 1,
        bases: [{ root: "/work", commit, treeDigest: "2".repeat(64) }],
        entries: [],
        withheld,
        withheldCount: 1,
        verifiedAtMs: now,
      };
      yield* store.snapshots.insert(imported);
      yield* admitRun(store, {
        attempt: { id: attemptId, runId: RunId.make("run") },
        binding: { ...context.binding, snapshotDigest: imported.digest },
        context,
        ...admission,
      });
      const run = { threadId, runId: RunId.make("run") };
      const file = { threadId, attemptId, file: "log" as const };
      const [first] = (yield* service.run(owner, run)).attempts;
      assert.equal(first?.outcome, "admitted");
      assert.equal(first?.sandboxName, docker.name);
      assert.isUndefined(first?.log);
      const reader: ComputeActor = {
        ...admin,
        scopes: ["orchestration:read", "filesystem:read", "compute:admin"],
      };
      const denied = [
        Effect.flip(service.run(other, run)),
        Effect.flip(service.run(reader, run)),
        Effect.flip(service.runRequest(other, run)),
        Effect.flip(service.runs(other, { threadId })),
        Effect.flip(service.runFile(other, file)),
        Effect.flip(service.runFile(reader, file)),
        Effect.flip(service.runFile(admin, { ...file, threadId: otherId })),
      ];
      for (const refused of denied) assert.equal((yield* refused).code, "denied");
      assert.equal(
        (yield* service.run(other, { ...run, threadId: otherId }).pipe(Effect.flip)).code,
        "not_found",
      );
      assert.equal((yield* service.runFile(admin, file)).path, "/run");
      // Nothing was saved in it yet, so the commit it started from still does once files are gone.
      assert.deepEqual(first?.files, { kind: "commit", commit, withheld, withheldCount: 1 });
      assert.deepEqual(yield* service.runSource(run), { snapshotDigest: imported.digest });
      state.keptBytes = null;
      assert.deepEqual(yield* service.runSource(run), { commit });

      // The parent of a task reads its runs and finds them in its own list.
      yield* store.delegations.insert({
        threadId,
        parentThreadId: otherId,
        inheritedGrantIds: [],
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAtMs: now,
      });
      assert.lengthOf((yield* service.run(other, run)).attempts, 1);
      assert.equal((yield* service.runRequest(other, run)).text, "Build it");
      assert.lengthOf(yield* service.runs(other, { threadId: otherId }), 1);
      assert.lengthOf(yield* service.runs(other, { threadId: otherId, beforeMs: now }), 0);

      // Only one of the user's own threads opens what a run left, where nobody else can read it.
      const open = { ...run, attemptId, file: "instructions" as const };
      assert.deepEqual(yield* service.openRunFile(owner, open), { problem: "rights" });
      assert.deepEqual(yield* service.openRunFile(admin, open), { problem: "rights" });
      state.own = true;
      assert.deepEqual(yield* service.openRunFile(owner, open), { path: "/attached" });
      assert.deepEqual(yield* service.openRunFile(other, open), { path: "/run" });
      assert.deepEqual(yield* service.openRunFile(owner, { ...open, file: "log" }), {
        problem: "running",
      });
      const joins = (id: ThreadId) =>
        store.bindings.insert({
          threadId: id,
          revision: 1,
          binding: {
            ...context.binding,
            threadId: id,
            workspaceId: ComputeWorkspaceId.make(id),
          },
        });
      const task = ThreadId.make("task");
      yield* store.delegations.insert({
        threadId: task,
        parentThreadId: threadId,
        inheritedGrantIds: [],
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAtMs: now,
      });
      yield* joins(task);
      assert.deepEqual(yield* service.openRunFile(owner, open), { path: "/attached" });
      // Another thread's job runs there without a binding, and a fork works in the same folder.
      const jobId = ComputeJobId.make("sent");
      yield* store.jobs.insert({
        jobId,
        threadId: otherId,
        target: context.binding.target,
        bindingRevision: 1,
        workspaceId: ComputeWorkspaceId.make("sent"),
        holdId: null,
        operationId: ComputeOperationId.make("sent"),
        kind: "exec",
        state: "running",
        handle: null,
        startedAtMs: now,
        expiresAtMs: now + 60_000,
        exit: null,
      });
      assert.deepEqual(yield* service.openRunFile(owner, open), { problem: "shared" });
      const { value: sent, version } = (yield* store.jobs.get(jobId))!;
      const exit = { kind: "exited" as const, confirmedAtMs: now, exitCode: 0, signal: null };
      yield* store.jobs.replace({ ...sent, state: "succeeded", exit }, version);
      assert.deepEqual(yield* service.openRunFile(owner, open), { path: "/attached" });
      const forkId = ThreadId.make("fork");
      yield* store.delegations.insert({
        threadId: forkId,
        parentThreadId: threadId,
        fork: true,
        inheritedGrantIds: [],
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAtMs: now,
      });
      yield* store.bindings.insert({
        threadId: forkId,
        revision: 1,
        binding: { ...context.binding, threadId: forkId },
      });
      assert.deepEqual(yield* service.openRunFile(owner, open), { problem: "shared" });
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["sandbox", "raw"] as const)(
  "a stopped turn ends the command it waits for on a real %s worker, not what it left running",
  (kind) =>
    Effect.gen(function* () {
      const machine = yield* realWorker;
      const { store, service, grant } = yield* fixture([docker], machine);
      const host = rawTarget(environmentId, "link", "Machine");
      const operations = ["read", "exec"] as const;
      yield* store.grants.insert(
        grant("machine", { kind: "raw", target: host, roots: [machine.root], operations }),
      );
      const { revision: bindingRevision } = yield* service.bind(owner, bind);
      const { binding, ...context } = (yield* service.session(owner, { threadId }))!;
      const attempt = {
        id: RunAttemptId.make("stopped"),
        runId: RunId.make("stopped"),
        attemptOrdinal: 1,
        rootNodeId: NodeId.make("stopped"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: ProviderThreadId.make("stopped"),
        providerTurnId: null,
        reason: "initial" as const,
        startedAt: yield* DateTime.now,
        completedAt: null,
      };
      const start = { ...admission, attempt, binding, context: { ...context, binding } };
      yield* admitRun(store, start);
      yield* recordAttempt(store, { ...attempt, status: "running" }, attempt.startedAt);
      const run = Effect.fnUntraced(function* (name: string, detached: boolean) {
        const file = NodePath.join(machine.root, name);
        const command = `echo $$ > ${name}.new; mv ${name}.new ${name}; exec sleep 300`;
        const call = yield* service
          .dispatch(owner, {
            threadId,
            bindingRevision,
            clientRequestId: name,
            ...(kind === "raw" ? { target: ref(host) } : {}),
            operation: { kind: "exec", command, cwd: machine.root, detached },
          })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() =>
          expect.poll(() => NodeFSP.readFile(file, "utf8").catch(() => "")).not.toBe(""),
        );
        const pid = (yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).trim();
        const running = Effect.promise(() =>
          NodeFSP.access(`/proc/${pid}`).then(
            () => true,
            () => false,
          ),
        );
        return { call, running };
      });
      const waited = yield* run("waited", false);
      const left = yield* run("left", true);
      const completedAt = yield* DateTime.now;
      yield* TestClock.adjust("1 second");
      const next = yield* run("next", false);
      // Some harnesses end the tool call when they are interrupted, some let it wait.
      if (kind === "sandbox") yield* Fiber.interrupt(waited.call);
      assert.isTrue(yield* waited.running);

      const end = { ...attempt, status: "interrupted" as const, completedAt };
      yield* recordAttempt(store, end, completedAt);
      const event = {
        id: EventId.make("stopped"),
        type: "run-attempt.updated" as const,
        threadId,
        occurredAt: completedAt,
        payload: end,
      };
      yield* follow(Stream.make({ sequence: 1, commandId: null, event }), service);
      assert.isFalse(yield* waited.running);
      assert.isTrue(yield* left.running);
      assert.isTrue(yield* next.running);
      const [record] = yield* store.runs.attempts(threadId, attempt.runId);
      const states = yield* Effect.forEach(record?.value.jobs ?? [], (jobId) =>
        store.jobs.get(jobId).pipe(Effect.map((row) => row?.value.state)),
      );
      assert.deepEqual(states.slice(0, 2), ["cancelled", "running"]);
      const news = newsText((yield* service.session(owner, { threadId }))!);
      assert.lengthOf(news.match(/^- exec/gm) ?? [], 1);
      if (kind === "raw") {
        const result = yield* Fiber.join(waited.call);
        assert.equal(result.kind === "job" ? result.job.state : null, "cancelled");
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** A linked machine, and what it lacks: the one that lends its providers over `link`. */
const lending = Effect.fn("compute.lending")(function* (capMicros = 10) {
  const hub = yield* bySetting();
  hub.state.hourlyMicros = 2;
  yield* hub.service.setBudget(admin, {
    ...nextBudget,
    policy: {
      ...nextBudget.policy,
      capMicros,
      endsAtMs: now + 5 * 3_600_000,
      maxTtlSeconds: 4 * 3600,
      quota: { cpuMillicores: 6000, memoryBytes: 12 * GIB, diskBytes: 100 * GIB },
    },
  });
  const link = "link";
  const names = new Map([[link, "Laptop"]]);
  const reach: { down: boolean; link: string | null; renews: boolean } = {
    down: false,
    link,
    renews: true,
  };
  const stores = yield* Layer.build(
    Layer.fresh(ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
  );
  const store = Context.get(stores, ComputeStore.ComputeStore);
  const own = EnvironmentId.make("laptop");
  const portsWith = ({ lender }: ComputeService["Service"]): ControllerPorts => {
    const over = <A>(
      call: (
        there: ReturnType<typeof lender.transport>,
        link: string,
      ) => Effect.Effect<A, ComputeFailure>,
      { provider, linkId }: Partial<ComputeAdapter> = {},
    ) =>
      Effect.suspend(() =>
        reach.down || reach.link === null || (linkId && linkId !== reach.link)
          ? Effect.fail(failure("unavailable", "link"))
          : call(
              provider === undefined || provider === COMPUTE_MACHINE
                ? lender.transport(reach.link)
                : lender.older(reach.link),
              reach.link,
            ),
      );
    const peers: ControllerPorts["peers"] = {
      linkId: () => Effect.sync(() => reach.link),
      packs: () => Effect.void,
      renews: (_, before) => reach.renews && before !== reach.link,
      enrolled: (id, adapterId) =>
        over(
          (there, linkId) =>
            Effect.map(there.enrolled(id, adapterId), (found) => ({ ...found, linkId })),
          adapterId === lentAdapterId(id) ? {} : { provider: "sbx" },
        ),
      inventory: (route, saved) =>
        reach.link === null ||
        (route.adapter.provider === COMPUTE_MACHINE &&
          route.adapter.linkId !== reach.link &&
          !reach.renews)
          ? Effect.succeed([])
          : over((there) => there.inventory(route, saved), route.adapter),
      create: (route, asked) => over((there) => there.create(route, asked), route.adapter),
      recover: (route, asked) => over((there) => there.recover(route, asked), route.adapter),
      stop: (route, target) => over((there) => there.stop(route, target), route.adapter),
      extend: (route, target, untilMs) =>
        over((there) => there.extend(route, target, untilMs), route.adapter),
      channel: (route, target) => over((there) => there.channel(route, target), route.adapter),
      lent: (_, moved) => over((_there, linkId) => lender.lent(linkId, moved)),
      raw: () => Effect.die("nothing runs on the machine itself"),
    };
    return {
      ...hub.ports,
      environmentId: own,
      store,
      providers: testProviders(own).providers,
      peers,
      lent: (machine) => peers.lent(machine).pipe(Effect.orElseSucceed(() => null)),
      workspaces: { ...hub.ports.workspaces, captureHere: captureHere(store, now) },
      policy: {
        ...hub.ports.policy,
        resolve: (actor, id) => effectiveAuthority(store, hub.threads, actor, id),
      },
    };
  };
  const ports: ControllerPorts = {
    ...hub.ports,
    linkName: (id) => Effect.sync(() => names.get(id) ?? null),
    openLinks: Effect.sync(() => [...names.keys()]),
  };
  const save: ComputeSaveProviderInput = {
    clientRequestId: "use",
    expectedRevision: 0,
    provider: COMPUTE_MACHINE,
    environmentId,
    name: "Workshop",
    enabled: true,
    sizes: [],
    createWithoutAsking: true,
  };
  const spent = (of: typeof store) =>
    Effect.map(of.budget.get(1), (row) =>
      row ? row.value.reservedMicros + row.value.committedMicros : null,
    );
  return { hub, ports, portsWith, store, own, link, names, reach, save, spent };
});

const startWith = (service: ComputeService["Service"]) =>
  service.startSandbox({
    threadId,
    source: { commit: "a".repeat(40), branch: "main" },
    onProgress: () => Effect.void,
  });

it.effect("lends its providers to a linked machine that a person allows, and to it alone", () =>
  Effect.gen(function* () {
    const { hub, ports, portsWith, store, link, names, save, spent } = yield* lending();
    yield* overTime(
      { ports, state: hub.state },
      Effect.fnUntraced(function* (service, pass) {
        const spokePorts = portsWith(service);
        const { prepare, capture } = spokePorts.workspaces;
        let copied = 0;
        const copy = (access: ComputeWorkspaceAccess) =>
          Effect.map(
            access.request({ kind: "commits", start: "a".repeat(40), tip: null }),
            () => void copied++,
          );
        const spoke = makeController({
          ...spokePorts,
          workspaces: {
            ...spokePorts.workspaces,
            prepare: (access, ...rest) => Effect.andThen(copy(access), prepare(access, ...rest)),
            capture: (access, ...rest) => Effect.andThen(copy(access), capture(access, ...rest)),
          },
        });
        const [added] = (yield* spoke.saveProvider(admin, save)).providers;
        assert.deepInclude(added, { provider: COMPUTE_MACHINE, state: "not_allowed" });
        assert.deepEqual(added?.lent?.providers, []);
        assert.equal(
          (yield* startWith(spoke).pipe(Effect.flip)).start.problem?.reason,
          "not_allowed",
        );
        const allow = (allowed: boolean) =>
          service.allowLink(admin, { clientRequestId: `${allowed}`, link, allowed });
        const [asks] = (yield* allow(true)).setup?.links ?? [];
        assert.deepEqual(asks, { link, name: "Laptop", allowed: true, running: 0 });

        yield* startWith(spoke);
        const { binding, revision, hourlyMicros, paidBy } = yield* spoke.binding(owner, {
          threadId,
        });
        if (!binding) return assert.fail("the thread has its sandbox");
        assert.deepEqual([hourlyMicros, paidBy], [2, "Workshop"]);
        const { target } = binding;
        const kept = Effect.map(store.targets.get(target.targetId), (row) => row?.value);
        assert.deepInclude(yield* kept, {
          provider: COMPUTE_MACHINE,
          via: { provider: "sbx", name: "sbx" },
        });
        assert.isNotNull(yield* spoke.session(owner, { threadId }));
        yield* spoke.dispatch(owner, {
          threadId,
          bindingRevision: revision,
          clientRequestId: "read",
          operation: { kind: "read", path: "file" },
        });
        yield* spoke.capture(owner, {
          threadId,
          bindingRevision: revision,
          clientRequestId: "save",
        });
        assert.equal(copied, 2);
        assert.deepEqual([yield* spent(store), yield* spent(hub.store)], [0, 8]);

        const guest = ThreadId.make("guest");
        assert.deepEqual(
          yield* service.list({ kind: "thread", threadId: guest }, { threadId: guest }),
          [],
        );
        const route = {
          adapter: (yield* store.adapters.all())[0]!.value,
          operationId: operationId(),
          namespace: "a",
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };
        const stranger = service.lender.transport("other");
        assert.deepEqual(yield* stranger.inventory(route), []);
        assert.equal((yield* stranger.stop(route, target).pipe(Effect.flip)).code, "not_found");
        assert.equal((yield* stranger.channel(route, target).pipe(Effect.flip)).code, "not_found");

        const stop = { clientRequestId: "stop", target };
        assert.deepInclude(yield* service.stopSandbox(admin, stop).pipe(Effect.flip), {
          reason: "unsaved",
          unsaved: [],
          linked: [{ machine: "Laptop", name: (yield* kept)!.name }],
        });
        const lent = (yield* hub.store.targets.get(target.targetId))!.value;
        const provider = (yield* hub.store.adapters.get(lent.adapterId))!.value;
        assert.deepInclude(
          yield* service
            .removeProvider(admin, {
              clientRequestId: "remove",
              adapterId: provider.adapterId,
              expectedRevision: provider.revision,
              stopRunning: true,
            })
            .pipe(Effect.flip),
          { reason: "running", linked: [{ machine: "Laptop", name: lent.name }] },
        );
        assert.notInclude(hub.calls, "stop");
        yield* allow(false);
        yield* spoke.inventory(admin);
        assert.deepInclude(yield* kept, { status: "running", leaving: true });
        const second = ThreadId.make("second");
        assert.equal(
          (yield* spoke
            .startSandbox({
              threadId: second,
              source: { commit: "a".repeat(40), branch: "main" },
              onProgress: () => Effect.void,
            })
            .pipe(Effect.flip)).start.problem?.reason,
          "not_allowed",
        );
        assert.notInclude(hub.calls, "stop");
        names.delete(link);
        yield* pass(1);
        assert.include(hub.calls, "stop");
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("gives a sandbox it lends more time by its own limits, and pays for it once", () =>
  Effect.gen(function* () {
    const { hub, ports, portsWith, store, link, save, spent } = yield* lending();
    const service = makeController(ports);
    const spokePorts = portsWith(service);
    const spoke = makeController(spokePorts);
    const allow = (allowed: boolean) =>
      service.allowLink(admin, { clientRequestId: `${allowed}`, link, allowed });
    yield* spoke.saveProvider(admin, save);
    yield* allow(true);
    yield* startWith(spoke);
    const { binding } = yield* spoke.binding(owner, { threadId });
    if (!binding) return assert.fail("the thread has its sandbox");
    const { target } = binding;
    const hour = 3_600_000;
    const limit = (capMicros: number, hours: number) =>
      Effect.flatMap(hub.store.budget.get(1), (row) =>
        hub.store.budget.replace(
          {
            ...row!.value,
            policy: {
              ...row!.value.policy,
              capMicros,
              endsAtMs: now + 30 * hour,
              maxTtlSeconds: hours * 3600,
            },
          },
          row!.version,
        ),
      );
    const route = {
      adapter: (yield* store.adapters.all())[0]!.value,
      operationId: operationId(),
      namespace: "a",
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };
    const ask = (hours: number, from = link) =>
      service.lender.transport(from).extend(route, target, now + hours * hour);
    const refusal = (hours: number, from?: string) =>
      ask(hours, from).pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => [code, reason]),
      );

    yield* TestClock.adjust("2 hours");
    assert.deepEqual(yield* refusal(5), ["budget_exceeded", "ttl"]);
    yield* limit(12, 24);
    assert.equal((yield* refusal(5, "other"))[0], "not_found");
    assert.equal(yield* ask(5), now + 5 * hour);
    // Its answer was lost, so the machine asks for the same again.
    assert.equal(yield* ask(5), now + 5 * hour);
    // Nor does it sell more while enough is left.
    assert.equal(yield* ask(100), now + 5 * hour);
    assert.equal(yield* spent(hub.store), 10);
    yield* TestClock.adjust("1 hour");
    yield* limit(10, 24);
    assert.deepEqual(yield* refusal(6), ["budget_exceeded", "cap"]);
    yield* limit(12, 24);
    assert.equal(yield* ask(100), now + 6 * hour);
    assert.equal(yield* spent(hub.store), 12);
    assert.deepEqual(
      hub.calls.filter((call) => call.startsWith("extend")),
      ["extend 5", "extend 6"],
    );

    const refusals: Refusals = new Map();
    const lengthen = extension(spokePorts, refusals);
    const told = makeController(spokePorts, undefined, refusals).binding(owner, { threadId });
    const inUse = Effect.gen(function* () {
      const lastPingAtMs = yield* Clock.currentTimeMillis;
      const [receipt] = yield* store.operations.ofTarget(target.targetId);
      const { value } = (yield* store.targets.get(target.targetId))!;
      yield* lengthen({ ...value, lastPingAtMs }, receipt!.value);
      // Past the wait after a refusal.
      yield* TestClock.adjust("6 minutes");
      return (yield* store.targets.get(target.targetId))!.value.expiresAtMs;
    });
    // Given before, which it hears of now.
    assert.equal(yield* inUse, now + 6 * hour);
    yield* TestClock.adjust("2 hours");
    assert.equal(yield* inUse, now + 6 * hour);
    assert.deepEqual((yield* told).cannotExtend, { reason: "spending_cap", machine: "Workshop" });
    yield* limit(100, 24);
    assert.equal(yield* inUse, now + 7 * hour);
    assert.notProperty(yield* told, "cannotExtend");
    assert.deepEqual([yield* spent(store), yield* spent(hub.store)], [0, 14]);
    yield* allow(false);
    assert.deepEqual(yield* refusal(8), ["denied", "grant"]);
    assert.equal(yield* spent(hub.store), 14);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  "saved",
  "not saved",
  "saved before it went on",
  "never answered",
  "a person's command runs",
] as const)(
  "stops the sandbox of a linked machine silent for an hour only if its work is saved: %s",
  (work) =>
    Effect.gen(function* () {
      const { hub, ports, portsWith, link, save } = yield* lending();
      yield* overTime(
        { ports, state: hub.state },
        Effect.fnUntraced(function* (service, pass) {
          const spokePorts = portsWith(service);
          const spoke = makeController(spokePorts);
          yield* spoke.saveProvider(admin, save);
          yield* service.allowLink(admin, { clientRequestId: "allow", link, allowed: true });
          if (work === "never answered") {
            const lent = (yield* spokePorts.store.adapters.all())[0]!.value;
            yield* service.lender.transport(link).create(
              {
                adapter: lent,
                operationId: operationId(),
                namespace: "a",
                runtimeMode: "full-access",
                interactionMode: "default",
              },
              {
                operationId: operationId(),
                adapterId: lent.adapterId,
                product: COMPUTE_MACHINE,
                resources: { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB },
                ttlSeconds: 4 * 3600,
                maxCostMicros: 0,
                validUntilMs: now + 4 * 3_600_000,
                policyRevision: 1,
              },
            );
            yield* pass(62);
            assert.include(hub.calls, "stop");
            return;
          }
          if (work === "a person's command runs") {
            const { new: fresh } = yield* spoke.elsewherePlaces(admin, { threadId });
            if (!fresh || "problem" in fresh) return assert.fail("it may have a new sandbox");
            assert.deepInclude(fresh, { provider: COMPUTE_MACHINE, name: "Workshop" });
            const { adapterId, product, maxCostMicros } = fresh;
            const place = { kind: "new" as const, adapterId, product, maxCostMicros };
            const { jobId } = yield* spoke.startElsewhere(admin, {
              input: { threadId, clientRequestId: "run", place, command: "npm test" },
              onStep: () => Effect.void,
            });
            const { peers } = spokePorts;
            const told: unknown[] = [];
            const inventory: typeof peers.inventory = (route, saved) =>
              Effect.suspend(() => {
                told.push(saved);
                return peers.inventory(route, saved);
              });
            yield* reconcile({ ...spokePorts, peers: { ...peers, inventory } });
            assert.deepEqual(told, [[]]);
            // The other machine pays for it by the hour, which isn't in the way of the clean-up.
            yield* recordStatus(spokePorts.store, jobId, { state: "exited", exit: terminated });
            yield* spoke.clearElsewhere({ threadId, jobId });
            return;
          }
          yield* startWith(spoke);
          const { binding, revision: bindingRevision } = yield* spoke.binding(owner, { threadId });
          const bound = { threadId, bindingRevision };
          yield* spoke.capture(owner, { ...bound, clientRequestId: "save" });
          const exec = { kind: "exec", cwd: binding?.roots[0] ?? "", command: "true" } as const;
          if (work === "not saved")
            yield* spoke.dispatch(owner, { ...bound, clientRequestId: "write", operation: exec });
          const [lent] = (yield* spokePorts.store.adapters.all()).map((row) => row.value);
          const send = spokePorts.peers.inventory(
            {
              adapter: lent!,
              operationId: operationId(),
              namespace: "a",
              runtimeMode: "full-access",
              interactionMode: "default",
            },
            [binding!.target],
          );
          yield* reconcile(spokePorts);
          yield* reconcile(spokePorts);
          if (work === "saved before it went on") {
            yield* spoke.dispatch(owner, { ...bound, clientRequestId: "write", operation: exec });
            yield* send;
          }
          yield* pass(58);
          assert.notInclude(hub.calls, "stop");
          yield* pass(4);
          assert.equal(hub.calls.includes("stop"), work === "saved");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** The machine that lends, whose first thread was started over the link. */
const cameOver = Effect.fn("compute.cameOver")(function* () {
  const { hub, ports, portsWith, link, names } = yield* lending();
  const { store, threads } = hub;
  const from = { linkOrigin: { sessionId: link, label: "Laptop", access: "full-access" as const } };
  const linked = {
    findThread: (id: ThreadId) =>
      Effect.map(threads.findThread(id), (thread) =>
        id === threadId ? { ...thread, ...from } : thread,
      ),
  };
  const policy: ControllerPorts["policy"] = {
    ...ports.policy,
    resolve: (actor, id) => effectiveAuthority(store, linked, actor, id),
  };
  const allow = (service: ComputeService["Service"], allowed: boolean) =>
    service.allowLink(admin, { clientRequestId: `${allowed}`, link, allowed });
  return { hub, ports: { ...ports, policy }, portsWith, link, names, allow };
});

it.effect.each(["right", "link"] as const)(
  "saves and stops the sandbox of a thread from a linked machine once its %s ends",
  (ends) =>
    Effect.gen(function* () {
      const { hub, ports, portsWith, link, names, allow } = yield* cameOver();
      yield* overTime(
        { ports, state: hub.state },
        Effect.fnUntraced(function* (service, pass) {
          yield* startWith(service).pipe(Effect.flip);
          assert.notInclude(hub.calls, "create");
          assert.equal(yield* service.linkState(link), "not_allowed");
          const [asks] = (yield* allow(service, true)).setup?.links ?? [];
          assert.deepInclude(asks, { link, running: 0 });
          assert.equal(yield* service.linkState(link), "allowed");

          yield* startWith(service);
          const { binding } = yield* service.binding(owner, { threadId });
          if (!binding) return assert.fail("the thread has its sandbox");
          const listed = yield* service.subscribeProviders(admin).pipe(Stream.runHead);
          const [uses] = Option.getOrThrow(listed).setup?.links ?? [];
          assert.deepInclude(uses, { link, running: 1 });

          // The machine it came from neither sees nor stops it, and its silence ends nothing.
          const there = portsWith(service).peers;
          for (const provider of ["sbx", COMPUTE_MACHINE]) {
            const route = {
              adapter: { ...adapter("sbx"), provider },
              operationId: operationId(),
              namespace: "a",
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
            };
            assert.deepEqual(yield* there.inventory(route), []);
            assert.equal(
              (yield* there.stop(route, binding.target).pipe(Effect.flip)).code,
              "not_found",
            );
          }
          yield* pass(20);
          assert.notInclude(hub.calls, "stop");

          if (ends === "right") yield* allow(service, false);
          else names.delete(link);
          yield* pass(3);
          assert.include(hub.calls, "stop");
          const { savedAtMs, continues } = yield* service.binding(owner, { threadId });
          assert.isDefined(savedAtMs);
          assert.isUndefined(continues);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("leaves no sandbox running when a link's right is taken back during a start", () =>
  Effect.gen(function* () {
    const { hub, ports, allow } = yield* cameOver();
    yield* overTime(
      { ports, state: hub.state },
      Effect.fnUntraced(function* (service, pass) {
        yield* allow(service, true);
        hub.state.whileCreating = allow(service, false).pipe(Effect.orDie, Effect.asVoid);
        yield* startWith(service).pipe(Effect.flip);
        yield* pass(1);
        assert.include(hub.calls, "create");
        assert.include(hub.calls, "stop");
        assert.equal((yield* service.binding(owner, { threadId })).binding, null);
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("moves a machine's own spending to the one that lends, all at once or not at all", () =>
  Effect.gen(function* () {
    const { hub, ports, portsWith, store, own, link, reach, save, spent } = yield* lending();
    const boatHere: ComputeAdapter = {
      ...adapter("boat"),
      adapterId: ComputeAdapterId.make(`boat:${own}`),
      environmentId: own,
    };
    const { adapterId } = boatHere;
    yield* store.adapters.insert(boatHere);
    const rates = [{ adapterId, product: "small", hourlyMicros: 60 }];
    const used = (usedMicros: number): ComputeBudget => ({
      policy: { ...budget.policy, capMicros: 50, rates, createWithoutAsking: [adapterId] },
      reservedMicros: 1,
      committedMicros: usedMicros - 1,
      providers: [{ adapterId, usedMicros, capMicros: 50 }],
    });
    yield* store.budget.insert(used(11));
    const service = makeController(ports);
    const spoke = makeController(portsWith(service));
    const before = [yield* store.adapters.all(), yield* store.budget.get(1)];
    const move = (clientRequestId: string) =>
      spoke.saveProvider(admin, { ...save, clientRequestId, replaces: [adapterId] });
    const refusals = [yield* move("not allowed").pipe(Effect.flip)];
    yield* service.allowLink(admin, { clientRequestId: "allow", link, allowed: true });
    refusals.push(yield* move("too much").pipe(Effect.flip));
    reach.down = true;
    refusals.push(yield* move("no answer").pipe(Effect.flip));
    assert.deepEqual(
      refusals.map(({ reason }) => reason),
      ["grant", "cap", "link"],
    );
    assert.deepEqual([yield* store.adapters.all(), yield* store.budget.get(1)], before);
    assert.equal(yield* spent(hub.store), 0);

    reach.down = false;
    const row = (yield* store.budget.get(1))!;
    yield* store.budget.replace(used(4), row.version);
    const moved = yield* move("move");
    assert.deepEqual(yield* move("move"), moved);
    assert.equal(yield* spent(hub.store), 4);
    assert.isTrue((yield* store.adapters.get(adapterId))?.value.off);
    assert.deepEqual((yield* store.budget.get(1))?.value.providers?.[0], {
      adapterId,
      usedMicros: 4,
      capMicros: 0,
      movedAway: true,
    });
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("moves what a removed provider spent, once also after the limits begin anew", () =>
  Effect.gen(function* () {
    const { hub, ports, portsWith, store, own, link, reach, save, spent } = yield* lending();
    const { adapterId } = { adapterId: ComputeAdapterId.make(`boat:${own}`) };
    yield* store.adapters.insert({ ...adapter("boat"), adapterId, environmentId: own });
    yield* store.budget.insert({
      policy: {
        ...budget.policy,
        capMicros: 50,
        rates: [{ adapterId, product: "small", hourlyMicros: 60 }],
      },
      reservedMicros: 0,
      committedMicros: 4,
      providers: [{ adapterId, usedMicros: 4 }],
    });
    const service = makeController(ports);
    const lentPorts = portsWith(service);
    const spoke = makeController(lentPorts);
    yield* service.allowLink(admin, { clientRequestId: "allow", link, allowed: true });
    const removed = yield* spoke.removeProvider(admin, {
      clientRequestId: "remove",
      adapterId,
      expectedRevision: 1,
      stopRunning: false,
    });
    assert.deepEqual(removed.setup?.removed, [
      { adapterId, provider: "boat", name: adapter("boat").name, usedMicros: 4 },
    ]);
    const lost = makeController({
      ...lentPorts,
      peers: {
        ...lentPorts.peers,
        lent: (...asked) =>
          lentPorts.peers
            .lent(...asked)
            .pipe(Effect.andThen(Effect.fail(failure("unavailable", "link")))),
      },
    });
    const move = { ...save, replaces: [adapterId] };
    assert.equal((yield* lost.saveProvider(admin, move).pipe(Effect.flip)).reason, "link");
    assert.isFalse(reach.down);
    const { policy } = (yield* store.budget.get(1))!.value;
    yield* TestClock.adjust("1 hour");
    yield* spoke.setBudget(admin, {
      clientRequestId: "monthly",
      expectedRevision: policy.revision,
      monthlyFromMs: now + 3_600_000,
      policy: {
        ...policy,
        revision: policy.revision + 1,
        startsAtMs: now + 3_600_000,
        endsAtMs: monthAt(now + 3_600_000, now + 3_600_000).endsAtMs,
      },
    });
    const moved = yield* spoke.saveProvider(admin, { ...move, clientRequestId: "again" });
    assert.equal(yield* spent(hub.store), 4);
    assert.deepEqual(moved.setup?.removed, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("counts what a machine makes at a provider it linked in an earlier version", () =>
  Effect.gen(function* () {
    const { hub, ports, portsWith, store, link, spent } = yield* lending();
    const before = { ...docker, targetId: ComputeTargetId.make("before") };
    const ours = { ...docker, targetId: ComputeTargetId.make("ours"), resourceId: "ours" };
    hub.state.targets = [before, ours];
    yield* hub.store.operations.insert({
      ...(yield* newReceipt(fingerprint("ours"), "create", { clientRequestId: "a", threadId })),
      state: "succeeded",
      target: ref(ours),
    });
    yield* hub.store.operations.insert({
      ...(yield* newReceipt(fingerprint("theirs"), "create", { clientRequestId: "b" })),
      state: "succeeded",
      peerSession: fingerprint("session"),
      createdTarget: before,
      lentTo: { machine: "Laptop", adapterId: before.adapterId, validUntilMs: now },
    });
    yield* store.adapters.insert({ ...adapter("sbx"), linkId: link });
    const { value: there } = (yield* hub.store.budget.get(1))!;
    yield* store.budget.insert({ policy: there.policy, reservedMicros: 0, committedMicros: 0 });
    const service = makeController(ports);
    const spoke = makeController(portsWith(service));
    assert.equal((yield* startWith(spoke).pipe(Effect.flip)).start.problem?.reason, "not_allowed");
    assert.notInclude(hub.calls, "create");
    const allowed = { clientRequestId: "allow", link, allowed: true };
    yield* service.allowLink(admin, allowed);
    yield* startWith(spoke);
    assert.equal(yield* spent(hub.store), 8);
    const { setup } = yield* service.allowLink(admin, { ...allowed, clientRequestId: "again" });
    assert.deepEqual(setup?.links, [{ link, name: "Laptop", allowed: true, running: 1 }]);

    const route = {
      adapter: adapter("sbx"),
      operationId: operationId(),
      namespace: "a",
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
    };
    const made = (yield* spoke.binding(owner, { threadId })).binding!.target;
    const seen = (of: ComputeTransport) =>
      Effect.map(of.inventory(route), (all) => all.map((one) => one.targetId));
    const { lender } = service;
    assert.sameMembers(yield* seen(lender.older(link)), [before.targetId, made.targetId]);
    assert.deepEqual(yield* seen(lender.older("other")), [before.targetId]);
    assert.deepEqual(
      yield* lender.transport(link).inventory({
        ...route,
        adapter: { ...route.adapter, adapterId: lentAdapterId(environmentId) },
      }),
      [],
    );
    const refused = yield* lender.older("other").stop(route, made).pipe(Effect.flip);
    assert.equal(refused.code, "not_found");
    const notTheirs = yield* lender.older(link).stop(route, ours).pipe(Effect.flip);
    assert.equal(notTheirs.code, "not_found");
    const usedBy = (yield* service.inventory(admin)).items.map((one) => [
      one.target.targetId,
      one.usedBy,
    ]);
    assert.sameDeepMembers(usedBy, [
      [before.targetId, "Laptop"],
      [ours.targetId, undefined],
      [made.targetId, "Laptop"],
    ]);
    assert.notInclude(hub.calls, "stop");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "keeps what runs at a provider of an earlier version when its machine is linked again",
  () =>
    Effect.gen(function* () {
      const { hub, ports, portsWith, store, link, names, reach } = yield* lending();
      hub.state.targets = [docker];
      yield* store.adapters.insert({ ...adapter("sbx"), linkId: link });
      const spoke = makeController(portsWith(makeController(ports)));
      yield* spoke.inventory(admin);
      names.delete(link);
      reach.link = "link again";
      reach.renews = false;
      const look = Effect.gen(function* () {
        yield* spoke.inventory(admin);
        const { generation, status } = (yield* store.targets.get(docker.targetId))!.value;
        assert.equal(generation, docker.generation);
        return status;
      });
      assert.notEqual(yield* look, "deleted");
      reach.renews = true;
      assert.equal(yield* look, "running");
      assert.equal((yield* store.adapters.all())[0]?.value.linkId, "link again");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each(["ended", "made again", "made again after it had ended"] as const)(
  "lets go of a machine's sandboxes and its provider once the link is %s",
  (what) =>
    Effect.gen(function* () {
      const { hub, ports, portsWith, store, link, names, reach, save } = yield* lending(20);
      const service = makeController(ports);
      const spokePorts = portsWith(service);
      const spoke = makeController(spokePorts);
      yield* spoke.saveProvider(admin, save);
      yield* service.allowLink(admin, { clientRequestId: "allow", link, allowed: true });
      yield* startWith(spoke);
      assert.equal((yield* spoke.binding(owner, { threadId })).connection, "ready");

      names.delete(link);
      reach.link = what === "ended" ? null : "link again";
      reach.renews = what === "made again";
      if (reach.link) names.set(reach.link, "Laptop");
      yield* reconcile(spokePorts);
      assert.equal((yield* spoke.binding(owner, { threadId })).connection, "stopped");
      const { value: row } = (yield* store.adapters.all())[0]!;
      if (what !== "ended") {
        if (what !== "made again") {
          const { adapterId, revision: expectedRevision } = row;
          const change = { ...save, adapterId, expectedRevision, name: "Shed" };
          const renamed = yield* spoke.saveProvider(admin, { ...change, clientRequestId: "name" });
          assert.deepInclude(renamed.providers[0], { name: "Shed", state: "new_link" });
          const [taken] = (yield* spoke.saveProvider(admin, {
            ...change,
            clientRequestId: "take",
            newLink: true,
          })).providers;
          assert.equal(taken?.state, "not_allowed");
        }
        assert.equal((yield* store.adapters.all())[0]?.value.linkId, "link again");
        const second = { clientRequestId: "again", link: "link again", allowed: true };
        yield* service.allowLink(admin, second);
        hub.state.createdName = "second";
        yield* spoke.startSandbox({
          threadId: ThreadId.make("second"),
          source: { commit: "a".repeat(40), branch: "main" },
          onProgress: () => Effect.void,
        });
        return;
      }
      const left = yield* spoke.removeProvider(admin, {
        clientRequestId: "remove",
        adapterId: row.adapterId,
        expectedRevision: row.revision,
        stopRunning: false,
      });
      assert.deepEqual(left.providers, []);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
