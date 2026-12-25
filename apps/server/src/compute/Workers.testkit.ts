// oxlint-disable effecttsgo/node-builtin-import -- The workers run real shells and services.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  AuthAdministrativeClientScopes,
  AuthSessionId,
  ComputeAdapterId,
  ComputeGrantId,
  ComputeProviderInstanceId,
  ProviderInstanceId,
  ComputeTargetId,
  ComputeWorkspaceId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ComputeAdapter,
  type ComputeFailure,
  type ComputeProviderCheck,
  type ComputeSandboxTarget,
  type ComputeWorkerFrame,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import type {
  ComputeActor,
  ComputeTransport,
  ComputeWorkerChannel,
  ComputeWorkspaceAccess,
} from "./ComputePorts.ts";
import * as ComputeStore from "./ComputeStore.ts";
import { makeController } from "./Controller.ts";
import type { ComputeLocalProviders } from "./Drivers.ts";
import type { ComputeAccountInput } from "./Instances.ts";
import { failure, fingerprint, newAdapterId, publicResult, ref, sameTarget } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import type { ComputeSavedValue } from "./SavedValues.ts";
import { encodeFrame } from "./worker/Frames.ts";
import { serveWorker } from "./worker/Guest.ts";
import { connectWorker } from "./worker/Host.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";

const layerStore = Layer.fresh(ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory)));

const environmentId = EnvironmentId.make("controller");
const total = { cpuMillicores: 8000, memoryBytes: 8 * 1024 ** 3, diskBytes: 8 * 1024 ** 3 };
const adapter: ComputeAdapter = {
  adapterId: ComputeAdapterId.make(`sbx:${environmentId}`),
  provider: "sbx",
  instanceId: ComputeProviderInstanceId.make("sbx"),
  name: "sbx",
  revision: 1,
  enabled: true,
  environmentId,
  linkId: null,
  capabilities: ["inventory", "channel"],
};

/** Providers whose accounts are named after their keys. The key `wrong` is refused. */
export const testProviders = (environmentId: EnvironmentId) => {
  const accounts = new Map<string, string>();
  const room = new Map<string, number>();
  const idle = new Set<EnvironmentId>();
  /** Accounts whose plan has no more starts, and until when. */
  const used = new Map<string, number>();
  /** What a start past its plan costs an account. */
  const prices = new Map<string, number>();
  /** Providers with only the starts left that are kept for people's own threads. */
  const kept = new Set<string>();
  /** Providers that can't say whether they have a start, and why. */
  const silent = new Map<string, ComputeFailure>();
  const size = { cpuMillicores: 2000, memoryBytes: 4 * 1024 ** 3 };
  const kinds = [
    { provider: "sbx", accounts: false, sizes: [{ product: "small", hourlyMicros: 0 }] },
    {
      provider: "boat",
      accounts: true,
      sizes: [
        { product: "small", size, hourlyMicros: 60 },
        { product: "large", hourlyMicros: null },
      ],
    },
  ];
  const checkOf = (account: string, sizes: ComputeProviderCheck["sizes"] = []) =>
    account === "wrong"
      ? Effect.fail(failure("unavailable", "signed_out"))
      : Effect.sync(() => {
          const startsAgainAtMs = used.get(account);
          const left =
            startsAgainAtMs === undefined ? { canStart: 3 } : { canStart: 0, startsAgainAtMs };
          const extraStartMicros = prices.get(account);
          return {
            account,
            ...left,
            ...(extraStartMicros && { extraStartMicros }),
            hoursLeft: null,
            sizes,
          };
        });
  const named = (account: ComputeAccountInput) => (account.by === "key" ? account.key : "machine");
  const providers: ComputeLocalProviders = {
    capabilities: ["inventory", "channel", "create", "stop"],
    kinds: Effect.succeed(
      kinds.map((kind) => ({ ...kind, label: kind.provider, installed: true })),
    ),
    check: (id) => checkOf(accounts.get(id) ?? "machine"),
    test: (_, account) => checkOf(named(account)),
    closeBrowser: () => Effect.undefined,
    setup: {
      look: Effect.succeed({ installer: null, state: null }),
      changes: Stream.empty,
      start: Effect.ignore,
      cancel: Effect.void,
    },
    room: (id) => Effect.sync(() => room.get(id) ?? 0),
    noStarts: (id, { keepStarts, paidStartMicros }) =>
      Effect.gen(function* () {
        const why = silent.get(id);
        if (why) return yield* why;
        const account = accounts.get(id) ?? "machine";
        const startsAgainAtMs = used.get(account);
        const micros = prices.get(account);
        if (startsAgainAtMs !== undefined)
          return { startsAgainAtMs, ...(micros && { extraStart: { micros } }) };
        return keepStarts && !paidStartMicros && kept.has(id) ? { startsKept: true } : null;
      }),
    use: (id, _, account) =>
      Effect.sync(() => {
        accounts.set(newAdapterId(id, environmentId), named(account));
      }),
    forget: (id) =>
      Effect.sync(() => {
        accounts.delete(newAdapterId(id, environmentId));
      }),
  };
  return { providers, accounts, room, idle, used, prices, kept, silent };
};

const pipe = Effect.gen(function* () {
  const queue = yield* Queue.bounded<Uint8Array>(4);
  return {
    incoming: Stream.fromQueue(queue),
    send: (frame: ComputeWorkerFrame) =>
      encodeFrame(frame).pipe(
        Effect.flatMap((bytes) => Queue.offer(queue, bytes)),
        Effect.asVoid,
      ),
  };
});

const makeWorker = Effect.fn("compute.testWorker")(function* (name: string) {
  const target = { targetId: ComputeTargetId.make(name), generation: 1 };
  const supervisor = yield* makeSupervisor({
    target,
    environment: process.env,
    workspace: ({ command, context }) =>
      command.kind === "empty"
        ? Effect.promise(async () => {
            for (const root of context.roots)
              await NodeFSP.rm(root, { recursive: true, force: true });
            return { kind: "ack" };
          })
        : Effect.fail(failure("unsupported_surface", "workspace")),
  });
  const toGuest = yield* pipe;
  const toHost = yield* pipe;
  yield* serveWorker({
    incoming: toGuest.incoming,
    send: toHost.send,
    target,
    channel: supervisor.channel("guest"),
  }).pipe(Effect.forkScoped);
  const { channel } = yield* connectWorker({
    incoming: toHost.incoming,
    send: toGuest.send,
    target,
  });
  return { target, channel };
});

/** A folder on this machine that has no changes. */
export const captureHere =
  (
    store: ControllerPorts["store"],
    verifiedAtMs: number,
  ): ControllerPorts["workspaces"]["captureHere"] =>
  (_, root, policyRevision) => {
    const snapshot = {
      digest: "f".repeat(64),
      workspaceId: ComputeWorkspaceId.make("here"),
      revision: 1,
      policyRevision,
      bases: [{ root, commit: null, treeDigest: "e".repeat(64) }],
      entries: [],
      withheld: [],
      withheldCount: 0,
      verifiedAtMs,
    };
    return store.snapshots.insert(snapshot).pipe(Effect.as(snapshot), publicResult);
  };

/**
 * Two real workers behind the real controller, with `threadId` bound to the first. They share this
 * machine and one workspace folder, so `commands` shows which worker each call reached.
 */
export const makeWorkers = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compute-"))),
    ),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const root = NodePath.join(home, "project");
  yield* Effect.promise(() => NodeFSP.mkdir(root));
  const store = Context.get(yield* Layer.build(layerStore), ComputeStore.ComputeStore);
  yield* store.adapters.insert(adapter);
  const [a, b] = yield* Effect.all([makeWorker("worker-a"), makeWorker("worker-b")]);
  const workers = [a, b];
  const threadId = ThreadId.make("bound");
  const startedAtMs = yield* Clock.currentTimeMillis;
  const commands: string[] = [];
  const state = {
    revoked: false,
    down: new Set<string>(),
    savedValues: [] as ComputeSavedValue[],
    /** Runs while a worker prepares the workspace of a thread that enters it. */
    preparing: Effect.void as Effect.Effect<void, ComputeFailure>,
    /** Runs while the second worker restores a moved workspace. */
    restoring: (_: ComputeWorkspaceAccess): Effect.Effect<void, ComputeFailure> => Effect.void,
  };

  const grants = workers.map(({ target }) => ({
    threadId,
    issuer: "admin",
    revision: 1,
    expiresAtMs: startedAtMs + 3_600_000,
    revokedAtMs: null,
    grantId: ComputeGrantId.make(target.targetId),
    scope: {
      kind: "sandbox" as const,
      target,
      operations: [
        ...(["bind", "read", "exec", "terminal"] as const),
        ...(["service", "preview", "capture", "replace", "offload"] as const),
      ],
      roots: [root],
    },
  }));
  for (const grant of grants) yield* store.grants.insert(grant);

  const inventory = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return workers.map(({ target }): ComputeSandboxTarget => ({
      kind: "sandbox",
      ...target,
      adapterId: adapter.adapterId,
      environmentId,
      provider: "sbx",
      resourceId: target.targetId,
      name: target.targetId,
      product: "small",
      status: "running",
      channelReady: !state.down.has(target.targetId),
      lastPingAtMs: now,
      expiresAtMs: null,
      sample: { sampledAtMs: now, receivedAtMs: now, total, available: total },
      cost: {
        kind: "included",
        policyRevision: 1,
        quota: total,
        maxTtlSeconds: 600,
        validUntilMs: startedAtMs + 3_600_000,
      },
    }));
  });
  const denied = () => Effect.fail(failure("denied", "permission"));
  const transport: ComputeTransport = {
    enrolled: () => Effect.succeed(adapter),
    inventory: () => inventory,
    create: denied,
    recover: denied,
    stop: denied,
    extend: denied,
    channel: (_, target) => {
      const worker = workers.find((candidate) => sameTarget(candidate.target, target));
      if (!worker || state.down.has(target.targetId))
        return Effect.fail(failure("unavailable", "channel"));
      const record = (command: string) =>
        Effect.sync(() => {
          commands.push(`${target.targetId} ${command}`);
        });
      const channel: ComputeWorkerChannel = {
        request: (request) => {
          const { command } = request;
          return record(command.kind === "terminal" ? command.action.kind : command.kind).pipe(
            Effect.andThen(worker.channel.request(request)),
          );
        },
        events: (request) =>
          Stream.unwrap(record("events").pipe(Effect.as(worker.channel.events(request)))),
        tunnel: (request, outgoing) =>
          Stream.unwrap(record("tunnel").pipe(Effect.as(worker.channel.tunnel(request, outgoing)))),
      };
      return Effect.succeed(channel);
    },
  };
  const ports: ControllerPorts = {
    environmentId,
    store,
    drivers: transport,
    providers: testProviders(environmentId).providers,
    peers: {
      ...transport,
      linkId: () => Effect.succeed(null),
      renews: () => false,
      raw: denied,
      lent: denied,
      packs: () => Effect.void,
    },
    machine: denied,
    isIdle: () => Effect.succeed(false),
    lent: () => Effect.succeed(null),
    linkName: () => Effect.succeed(null),
    openLinks: Effect.succeed([]),
    verifyClient: () => Effect.void,
    policy: {
      resolve: (actor, id) =>
        actor.kind !== "client" && actor.threadId !== id
          ? denied()
          : Effect.succeed({
              threadId: id,
              namespace: fingerprint([actor, id]),
              runtimeMode: "full-access",
              interactionMode: "default",
              policyRevision: state.revoked ? 2 : 1,
              grants: state.revoked ? [] : grants.map((grant) => ({ ...grant, threadId: id })),
            }),
      grantScope: denied,
      inTurn: () => Effect.succeed(false),
      projectSandbox: () => Effect.succeed({ size: "standard" }),
      runRequest: () =>
        Effect.succeed({
          text: "Build it",
          attachments: 0,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        }),
      projectOf: () => Effect.succeed(null),
      isSideChat: () => Effect.succeed(false),
      isPersons: () => Effect.succeed(true),
      thisMachine: Effect.succeed("Workshop"),
      machines: () =>
        Effect.succeed({
          mayAsk: false,
          maySwitch: false,
          mayAskToDeploy: false,
          machines: [],
          projectId: ProjectId.make("project"),
        }),
      machineTarget: () => Effect.succeed(null),
      rawTargets: Effect.succeed([]),
      machineName: Effect.succeed,
      rawProblem: () => null,
      childrenAtWork: () => Effect.succeed([]),
      atWorkIn: () => Effect.succeed(null),
    },
    workspaces: {
      ownWorktree: () => Effect.undefined,
      readKept: () => Effect.succeed(new Uint8Array()),
      keptHere: () => Effect.succeed("/kept"),
      appVariables: () => Effect.succeed({}),
      approvedSkills: () => Effect.succeed(null),
      keptBytes: () => Effect.succeed(1),
      runFile: () => Effect.succeed({ path: "/run", sizeBytes: 1 }),
      receive: () => Effect.succeed(null),
      arrive: denied,
      isCheckedOut: () => Effect.succeed(false),
      machineCommits: () => Effect.succeed({ head: null, uncommitted: 0, ahead: null, pack: null }),
      pack: denied,
      send: denied,
      commits: () => Effect.fail(failure("unsupported_surface", "workspace")),
      files: () => Effect.fail(failure("unsupported_surface", "workspace")),
      file: () => Effect.fail(failure("unsupported_surface", "workspace")),
      changes: () => Effect.fail(failure("unsupported_surface", "workspace")),
      searchFiles: () => Effect.fail(failure("unsupported_surface", "workspace")),
      commitChanges: () => Effect.fail(failure("unsupported_surface", "workspace")),
      projectFolder: () => Effect.succeed(root),
      copyBytes: () => Effect.succeed(0),
      branchName: () => Effect.succeed("t3/thread"),
      branch: () => Effect.succeed({ branchState: "none" as const, remote: null }),
      push: () => Effect.succeed({ pushed: false }),
      skillDisabled: () => Effect.succeed(false),
      savedValues: () => Effect.sync(() => state.savedValues),
      withoutValues: (_threadId, snapshot) => Effect.succeed(snapshot),
      prepare: ({ workspaceId, target }) =>
        Effect.suspend(() => state.preparing).pipe(
          Effect.as({ workspaceId, target, roots: [root], revision: 1, snapshotDigest: null }),
        ),
      attach: () => Effect.void,
      attachRunFile: () => Effect.succeed("/attached"),
      context: () => Effect.succeed({ instructions: "", skillIndex: "", skillDigest: null }),
      capture: ({ workspaceId, policyRevision }) =>
        Effect.succeed({
          digest: "d".repeat(64),
          workspaceId,
          revision: 2,
          policyRevision,
          bases: [{ root, commit: null, treeDigest: "e".repeat(64) }],
          entries: [],
          withheld: [],
          withheldCount: 0,
          verifiedAtMs: startedAtMs,
        }),
      captureHere: captureHere(store, startedAtMs),
      restore: (access, { revision, digest }) => {
        const { workspaceId, target, roots } = access;
        return state.restoring(access).pipe(
          Effect.andThen(
            Effect.promise(async () => {
              for (const folder of roots) await NodeFSP.mkdir(folder, { recursive: true });
            }),
          ),
          Effect.as({ workspaceId, target, roots, revision, snapshotDigest: digest }),
        );
      },
    },
  };
  const service = makeController(ports);
  const client: ComputeActor = {
    kind: "client",
    sessionId: AuthSessionId.make("client"),
    scopes: AuthAdministrativeClientScopes,
  };
  const bind = (threadId: ThreadId, actor: ComputeActor = client) =>
    service.bind(actor, {
      threadId,
      expectedRevision: 0,
      clientRequestId: `bind ${threadId}`,
      target: ref(a.target),
      source: { kind: "worker" },
    });
  const { revision } = yield* bind(threadId);
  const revoke = Effect.gen(function* () {
    state.revoked = true;
    yield* service.revoke(client, {
      threadId,
      grantId: grants[0]!.grantId,
      expectedRevision: 1,
      clientRequestId: "revoke",
    });
  });
  const move = Effect.fnUntraced(function* (clientRequestId: string) {
    const bound = { threadId, bindingRevision: revision };
    const captured = yield* service.capture(client, { ...bound, clientRequestId: "capture" });
    if (captured.kind !== "captured") return yield* Effect.die("the capture needs an approval");
    return yield* service.replace(client, {
      ...bound,
      clientRequestId,
      snapshotDigest: captured.snapshot.digest,
      target: ref(b.target),
      acceptRecoveryGap: true,
    });
  });
  return {
    ports,
    service,
    client,
    threadId,
    root,
    revision,
    state,
    commands,
    bind,
    revoke,
    move,
    moveToSecond: move("replace"),
    second: ref(b.target),
  };
});
