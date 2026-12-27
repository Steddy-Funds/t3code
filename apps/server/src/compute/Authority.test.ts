import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  COMPUTE_MACHINE,
  ComputeAdapterId,
  ComputeGrantId,
  ComputeHoldId,
  ComputeJobId,
  ComputeProviderInstanceId,
  ComputeWorkspaceId,
  EnvironmentId,
  EventId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ComputeBindingStatus,
  type ComputeBudget,
  type ComputeGrant,
  type ComputeHold,
  type ComputeOperation,
  type ComputeProcessOperation,
  type ComputeRawPeerRequest,
  type ComputeSwitch,
  type ComputeSandboxPermission,
  type ComputeSandboxTarget,
  type ComputeSwitchInput,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch folder lives outside the test layers.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch folder lives outside the test layers.
import * as NodePath from "node:path";

import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import { makeBoundary, permitted, registrations } from "../mcp/ComputeTools.ts";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import {
  atWorkIn,
  childrenAtWork,
  delegation,
  effectiveAuthority,
  isPersons,
} from "./Authority.ts";
import { ComputeService } from "./ComputeService.ts";
import { layerStub, sandboxBinding } from "./ComputeService.testkit.ts";
import * as ComputeStore from "./ComputeStore.ts";
import { failure, fingerprint, operationId, ref, sandboxScope, threadRoot } from "./Core.ts";
import { changedInMerge, notQueued } from "./Launch.ts";
import { authorizeOperation, rawTarget } from "./Policy.ts";
import { rawHost } from "./RawHost.ts";
import { refusal, SILENT_NEXT, stoppedRefusal } from "./Refusals.ts";
import type { ControllerPorts } from "./Routing.ts";
import { runs } from "./Runs.ts";
import { computeTools, type SandboxMove } from "./Tools.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ComputeStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);
const owner = ThreadId.make("owner");
const child = ThreadId.make("child");
const restricted = ThreadId.make("restricted");
const grandchild = ThreadId.make("grandchild");
const environmentId = EnvironmentId.make("peer");
const target = rawTarget(environmentId, "incarnation", "Peer");
const grantId = ComputeGrantId.make("raw-grant");
const roots = ["/work"];
const grant: ComputeGrant = {
  grantId,
  threadId: owner,
  issuer: "admin",
  revision: 1,
  expiresAtMs: 500_000,
  revokedAtMs: null,
  scope: { kind: "raw", target, roots, operations: ["exec", "read", "write"] },
};

const by = {
  person: { createdBy: "user" },
  agent: { createdBy: "agent" },
  schedule: { createdBy: "user", scheduledTaskId: "task" },
} as const;
type Sent = readonly [status: string, by: keyof typeof by, steeredBy?: keyof typeof by];

it.effect.each<[boolean, string, "user" | "agent" | "system", boolean, ReadonlyArray<Sent>]>([
  [true, "a person's thread", "user", true, [["preparing", "person"]]],
  [
    true,
    "one that goes on by itself",
    "user",
    true,
    [
      ["completed", "person"],
      ["running", "agent"],
    ],
  ],
  [false, "one that an agent started", "agent", true, [["preparing", "agent"]]],
  [
    true,
    "a person who writes in that one",
    "agent",
    true,
    [
      ["failed", "agent"],
      ["queued", "person"],
    ],
  ],
  [
    false,
    "what its agent then does",
    "agent",
    true,
    [
      ["completed", "person"],
      ["running", "agent"],
    ],
  ],
  [true, "a person who writes into its turn", "agent", true, [["running", "agent", "person"]]],
  [false, "an agent that writes into its turn", "agent", true, [["running", "agent", "agent"]]],
  [
    true,
    "an imported thread that goes on by itself",
    "system",
    true,
    [
      ["completed", "person"],
      ["running", "agent"],
    ],
  ],
  [false, "one that T3 started", "system", true, [["running", "agent"]]],
  [false, "a schedule's thread", "user", true, [["preparing", "schedule"]]],
  [
    false,
    "one that goes on after it",
    "user",
    true,
    [
      ["completed", "schedule"],
      ["running", "agent"],
    ],
  ],
  [
    false,
    "a schedule in a person's thread",
    "user",
    true,
    [
      ["completed", "person"],
      ["running", "schedule"],
    ],
  ],
  [
    true,
    "a schedule that waits there",
    "user",
    true,
    [
      ["completed", "person"],
      ["running", "agent"],
      ["queued", "schedule"],
    ],
  ],
  [false, "a task or a linked machine's thread", "user", false, [["preparing", "agent"]]],
])("%s: a plan's kept starts are for %s", ([expected, , createdBy, own, sent]) =>
  Effect.gen(function* () {
    const messages = sent.flatMap(([, sender, steeredBy], at) => [
      { id: `m${at}`, runId: `r${at}`, ...by[sender] },
      ...(steeredBy ? [{ id: `s${at}`, runId: `r${at}`, ...by[steeredBy] }] : []),
    ]);
    const runs = sent.map(([status], at) => ({
      id: `r${at}`,
      status,
      ordinal: at + 1,
      userMessageId: `m${at}`,
    }));
    const getThreadRecords = (
      _: ThreadId,
      __: unknown,
      filter?: Partial<Record<"messageIds" | "messageRunIds", ReadonlyArray<string>>>,
    ) =>
      Effect.succeed({
        thread: { createdBy },
        runs,
        messages: messages.filter(
          ({ id, runId }) =>
            filter?.messageIds?.includes(id) || filter?.messageRunIds?.includes(runId),
        ),
      });
    const threads = { getThreadRecords } as unknown as Parameters<typeof isPersons>[0];
    assert.equal(yield* isPersons(threads, owner, own), expected);
  }),
);

const family = Effect.gen(function* () {
  yield* TestClock.setTime(1_000);
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* ComputeStore.ComputeStore;
  const now = yield* DateTime.now;
  const providerInstanceId = ProviderInstanceId.make("codex");
  const begun = (
    id: ThreadId,
    preparation: Pick<OrchestrationV2Run, "workspacePreparation"> = {},
  ) => ({
    id: EventId.make("run-" + id),
    type: "run.created" as const,
    threadId: id,
    occurredAt: now,
    payload: {
      id: RunId.make("run-" + id),
      threadId: id,
      ordinal: 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "fixture" },
      providerThreadId: null,
      userMessageId: MessageId.make("message-" + id),
      rootNodeId: null,
      activeAttemptId: null,
      status: "preparing" as const,
      ...preparation,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  const begin = (id: ThreadId) => sink.write({ events: [begun(id)] });
  const create = (
    id: ThreadId,
    parentThreadId: ThreadId | null,
    full = true,
    origin: Partial<OrchestrationV2AppThread> = {},
    workspacePreparation?: OrchestrationV2Run["workspacePreparation"],
  ) => {
    const thread: OrchestrationV2AppThread = {
      id,
      projectId: ProjectId.make("project"),
      title: "Compute",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "fixture" },
      runtimeMode: full ? "full-access" : "auto-accept-edits",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: parentThreadId ? owner : id,
        parentThreadId,
        relationshipToParent: parentThreadId ? "subagent" : null,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
      ...origin,
    };
    return sink
      .write({
        events: [
          {
            id: EventId.make("create-" + id),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: thread,
          },
          ...(workspacePreparation ? [begun(id, { workspacePreparation })] : []),
        ],
      })
      .pipe(Effect.as(thread));
  };
  yield* create(owner, null);
  yield* store.grants.insert(grant);
  yield* create(child, owner);
  yield* create(restricted, owner, false);
  yield* create(grandchild, restricted);
  const resolve = (threadId: ThreadId) =>
    effectiveAuthority(store, threads, { kind: "thread", threadId }, threadId);
  const remove = Effect.fnUntraced(function* (id: ThreadId) {
    const thread = (yield* threads.findThread(id))!;
    yield* sink.write({
      events: [
        {
          id: EventId.make("delete-" + id),
          type: "thread.deleted",
          threadId: id,
          occurredAt: now,
          payload: { ...thread, deletedAt: now },
        },
      ],
    });
  });
  /** The user limits agents' tasks on the machine, and an agent started these threads. */
  let limited = false;
  const limit = () => (limited = true);
  const boundary = yield* makeBoundary.pipe(
    Effect.provide(
      layerStub({
        authority: (actor, { threadId }) => effectiveAuthority(store, threads, actor, threadId),
        machines: () => Effect.succeed([{ environmentId, name: "Workshop", access: null }]),
        maySwitch: () => Effect.sync(() => !limited),
      }),
    ),
  );
  const boundaryOf = (threadId: ThreadId, computeRevision?: number) =>
    boundary({
      threadId,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("codex"),
      ...(computeRevision !== undefined && { computeRevision }),
    });
  const access = (threadId: ThreadId) =>
    boundaryOf(threadId).pipe(Effect.map(({ compute }) => compute));
  return { access, begin, boundaryOf, create, limit, remove, resolve, store, threads };
});

const commands: ComputeProcessOperation[] = [
  { kind: "exec", cwd: "/work", command: "true" },
  { kind: "git", cwd: "/work", args: ["status"] },
  { kind: "test", cwd: "/work", command: "true" },
  { kind: "service", cwd: "/work", command: "true", port: 3000 },
  { kind: "terminal", cwd: "/work", columns: 80, rows: 20 },
];

it.effect(
  "inherits an existing raw grant without primary status, then revokes it through the parent",
  () =>
    Effect.gen(function* () {
      const { resolve, store, threads } = yield* family;
      assert.deepEqual(yield* store.grants.forThread(child), []);
      const authority = yield* resolve(child);
      assert.deepEqual(authority.grants, [grant]);
      for (const command of commands)
        assert.deepEqual((yield* authorizeOperation(authority, target, command)).raw, target);
      for (const id of [restricted, grandchild]) assert.deepEqual((yield* resolve(id)).grants, []);
      const narrowed = yield* effectiveAuthority(
        store,
        threads,
        {
          kind: "thread",
          threadId: child,
          modeLimit: { runtimeMode: "full-access", interactionMode: "plan" },
        },
        child,
      );
      assert.deepEqual(narrowed.grants, []);
      yield* store.grants.replace({ ...grant, revokedAtMs: 1000, revision: 2 }, 1);
      assert.deepEqual((yield* resolve(child)).grants, []);
      assert.equal(
        (yield* effectiveAuthority(store, threads, { kind: "thread", threadId: child }, owner).pipe(
          Effect.flip,
        )).code,
        "denied",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("a subagent, fork or side chat starts in its source's sandbox at its revision", () =>
  Effect.gen(function* () {
    const { boundaryOf, create, limit, remove, resolve, store } = yield* family;
    const scope = {
      kind: "sandbox" as const,
      target: ref(target),
      roots,
      operations: ["bind" as const],
    };
    yield* store.grants.insert({ ...grant, grantId: ComputeGrantId.make("sandbox"), scope });
    // The worker they share refuses a revision older than the last one it saw.
    const binding = {
      threadId: owner,
      revision: 3,
      state: "bound" as const,
      target: ref(target),
      provider: "sbx" as const,
      environmentId,
      workspaceId: ComputeWorkspaceId.make("workspace"),
      roots,
      policyRevision: 1,
      snapshotDigest: null,
      skillDigest: null,
    };
    const pickedAdapterId = ComputeAdapterId.make("picked");
    const wishes = { pickedAdapterId, ownSandbox: true as const };
    yield* store.bindings.insert({ threadId: owner, revision: 3, binding, ...wishes });
    const start = Effect.fnUntraced(function* (
      name: string,
      origin: Partial<OrchestrationV2AppThread>,
    ) {
      const id = ThreadId.make(name);
      yield* create(id, owner, true, origin);
      const fork = (yield* store.delegations.get(id))?.value.fork;
      return { id, fork, status: (yield* store.bindings.get(id))?.value };
    });
    const lineage = {
      rootThreadId: owner,
      parentThreadId: owner,
      relationshipToParent: "fork" as const,
    };
    const fork = yield* start("fork", { lineage });
    const shared = [
      yield* start("late", {}),
      yield* start("side", { lineage: { ...lineage, sideChat: true } }),
      fork,
    ];
    for (const { id, status } of shared)
      assert.deepEqual(status, {
        threadId: id,
        revision: 3,
        binding: { ...binding, threadId: id },
        ...wishes,
      });
    // One that gets files of its own waits for them, and is still held to its parent's rights.
    const separate = ThreadId.make("separate");
    yield* create(separate, owner, true, {}, { type: "worktree", baseRef: "main" });
    assert.deepEqual((yield* store.bindings.get(separate))?.value, {
      threadId: separate,
      revision: 0,
      binding: null,
      ...wishes,
    });
    assert.equal((yield* store.delegations.get(separate))?.value.parentThreadId, owner);
    // Only the fork is a thread of its own.
    assert.deepEqual(
      shared.map((thread) => thread.fork),
      [undefined, undefined, true],
    );
    // The user's own thread may start others, on the machines it may switch to. Its helpers may not.
    assert.deepEqual(yield* boundaryOf(owner, 3), {
      compute: "bound_root",
      machines: [environmentId],
    });
    limit();
    assert.deepEqual(yield* boundaryOf(owner, 3), {
      compute: "bound_ask",
      machines: [environmentId],
    });
    assert.deepEqual(yield* boundaryOf(ThreadId.make("side"), 3), { compute: "bound" });
    const elsewhere = yield* start("elsewhere", { lineage, worktreePath: "/other" });
    assert.equal(elsewhere.status?.binding?.state, "blocked");
    // The sandbox was the source's to share.
    assert.lengthOf((yield* resolve(fork.id)).grants, 2);
    yield* remove(owner);
    assert.deepEqual((yield* resolve(fork.id)).grants, []);
    assert.equal((yield* store.bindings.get(fork.id))?.value.binding?.state, "bound");
  }).pipe(Effect.provide(layer)),
);

it.effect("only the user's own threads with full access read the runs of any thread", () =>
  Effect.gen(function* () {
    const { create, remove, store, threads } = yield* family;
    const make = Effect.fnUntraced(function* (
      name: string,
      origin: Partial<OrchestrationV2AppThread> = {},
      full = true,
    ) {
      const id = ThreadId.make(name);
      yield* create(id, null, full, origin);
      return id;
    });
    const unrelated = yield* make("unrelated");
    const refused = [
      child,
      grandchild,
      yield* make("narrower", {}, false),
      yield* make("planning", { interactionMode: "plan" }),
      yield* make("guest", {
        guestShare: {
          id: GuestShareId.make("share"),
          host: "guest.example",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-02T00:00:00.000Z",
          guestName: null,
          messages: [],
        },
      }),
      yield* make("linked", {
        linkOrigin: { sessionId: "link", label: "Laptop", access: "full-access" },
      }),
      yield* make("sent-here", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: owner,
          title: "Parent",
        },
      }),
    ];
    const policy: Pick<ControllerPorts["policy"], "resolve"> = {
      resolve: (actor, id) => effectiveAuthority(store, threads, actor, id),
    };
    const { runs: list } = runs({ store, policy } as ControllerPorts);
    const read = (threadId: ThreadId, from: ThreadId) =>
      list({ kind: "thread", threadId }, { threadId: from }).pipe(Effect.result);
    assert.isTrue(Result.isSuccess(yield* read(owner, unrelated)));
    for (const id of refused) {
      const result = yield* read(id, unrelated);
      assert.equal(Result.isFailure(result) && result.failure.code, "denied", id);
      // Its own stay readable.
      assert.isTrue(Result.isSuccess(yield* read(id, id)), id);
    }
    const planning = list(
      {
        kind: "thread",
        threadId: owner,
        modeLimit: { runtimeMode: "full-access", interactionMode: "plan" },
      },
      { threadId: unrelated },
    );
    assert.equal((yield* Effect.flip(planning)).code, "denied");
    yield* remove(owner);
    assert.isTrue(Result.isFailure(yield* read(owner, unrelated)));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a child in its parent's files works where the parent does, and is found at work there",
  () =>
    Effect.gen(function* () {
      const { begin, create, store, threads } = yield* family;
      const start = Effect.fnUntraced(function* (
        name: string,
        parent: ThreadId,
        origin: Partial<OrchestrationV2AppThread> = {},
      ) {
        const id = ThreadId.make(name);
        yield* create(id, parent, true, { title: name, ...origin });
        yield* begin(id);
        return id;
      });
      const atWork = childrenAtWork(store, threads, owner);
      const binding = {
        threadId: owner,
        revision: 3,
        state: "bound" as const,
        target: ref(target),
        provider: "sbx" as const,
        environmentId,
        workspaceId: ComputeWorkspaceId.make("workspace"),
        roots,
        policyRevision: 1,
        snapshotDigest: null,
        skillDigest: null,
      };
      yield* store.bindings.insert({ threadId: owner, revision: 3, binding });
      const inSandbox = yield* start("in the sandbox", owner);
      assert.isNotNull(yield* store.bindings.get(inSandbox));
      yield* start("below it", inSandbox);
      assert.sameMembers([...(yield* atWork)], ["in the sandbox", "below it"]);

      const { version } = (yield* store.bindings.get(owner))!;
      yield* store.bindings.replace({ threadId: owner, revision: 4, binding: null }, version);
      assert.isEmpty(yield* atWork);
      const onMachine = yield* start("on the machine", owner);
      yield* start("in a worktree", owner, { worktreePath: "/worktree" });
      assert.isNull(yield* store.bindings.get(onMachine));
      assert.deepEqual(yield* atWork, ["on the machine"]);
      // One it started counts as its own, and the thread itself never as another.
      const at = (threadId: ThreadId) => atWorkIn(store, threads, threadId, "/worktree");
      const inWorktree = { threadId: ThreadId.make("in a worktree"), title: "in a worktree" };
      assert.deepEqual(yield* at(owner), { ...inWorktree, own: true });
      assert.deepEqual(yield* at(onMachine), { ...inWorktree, own: false });
      assert.isNull(yield* at(inWorktree.threadId));
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "gives a thread an account of its own in another's sandbox, and a fork its source's",
  () =>
    Effect.gen(function* () {
      const { create, remove, resolve, store } = yield* family;
      const [source, joined] = [ThreadId.make("source"), ThreadId.make("joined")];
      yield* create(source, null);
      yield* create(joined, null);
      yield* store.grants.insert({
        ...grant,
        grantId: ComputeGrantId.make("made"),
        threadId: source,
        issuer: "setting",
        scope: { kind: "sandbox", target: ref(target), roots, operations: ["bind"] },
      });
      // It was made before threads had accounts, so nobody else comes in.
      assert.isEmpty((yield* resolve(joined)).grants);
      const made = (yield* store.grants.get(ComputeGrantId.make("made")))!;
      const own = [threadRoot(source)];
      const scope = { ...made.value.scope, roots: own };
      yield* store.grants.replace({ ...made.value, scope } as ComputeGrant, made.version);
      const binding = {
        threadId: source,
        revision: 1,
        state: "bound" as const,
        target: ref(target),
        provider: "sbx" as const,
        environmentId,
        workspaceId: ComputeWorkspaceId.make("workspace"),
        roots: own,
        policyRevision: 1,
        snapshotDigest: null,
        skillDigest: null,
      };
      yield* store.bindings.insert({ threadId: source, revision: 1, binding });
      const lineage = {
        rootThreadId: source,
        parentThreadId: source,
        relationshipToParent: "fork" as const,
      };
      const [fork, elsewhere] = [ThreadId.make("fork"), ThreadId.make("elsewhere")];
      yield* create(fork, source, true, { lineage });
      yield* create(elsewhere, source, true, { lineage, worktreePath: "/other" });
      const folder = (id: ThreadId) =>
        resolve(id).pipe(
          Effect.map(({ grants }) => sandboxScope({ grants }, ref(target), "bind")?.roots[0]),
        );
      const [first, second, third, fourth] = yield* Effect.forEach(
        [source, joined, fork, elsewhere],
        folder,
      );
      assert.deepEqual([first, third], [own[0], own[0]]);
      assert.deepEqual([second, fourth], [threadRoot(joined), threadRoot(elsewhere)]);
      yield* remove(source);
      assert.deepEqual(yield* Effect.forEach([joined, fork, elsewhere], folder), [
        second,
        third,
        fourth,
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("a parent's ended access or deletion takes nothing from its children", () =>
  Effect.gen(function* () {
    const { access, create, remove, resolve, store } = yield* family;
    assert.equal(yield* access(child), "granted");
    for (const id of [restricted, grandchild]) assert.equal(yield* access(id), "restricted");
    // Its own sandbox does not let it ask the parent to use the machine it lacks.
    const own = {
      ...grant,
      grantId: ComputeGrantId.make("own"),
      threadId: restricted,
      scope: {
        kind: "sandbox" as const,
        target: ref(target),
        roots,
        operations: ["read" as const],
      },
    };
    yield* store.grants.insert(own);
    assert.equal(yield* access(restricted), "granted");
    yield* store.grants.replace({ ...own, revokedAtMs: 1_000, revision: 2 }, 1);

    yield* TestClock.setTime(500_000);
    for (const id of [owner, child, restricted, grandchild]) assert.isUndefined(yield* access(id));
    yield* TestClock.setTime(1_000);
    assert.deepInclude(yield* resolve(grandchild), { foreign: false, orphaned: false });
    yield* remove(owner);
    for (const id of [child, restricted, grandchild]) assert.isUndefined(yield* access(id));
    const orphan = yield* resolve(grandchild);
    assert.deepInclude(orphan, { foreign: true, orphaned: true });
    assert.deepEqual(orphan.grants, []);
    assert.equal(orphan.runtimeMode, "auto-accept-edits");
    const late = ThreadId.make("late");
    yield* create(late, child);
    assert.deepEqual((yield* resolve(late)).grants, []);
    assert.equal((yield* resolve(owner).pipe(Effect.flip)).code, "not_found");
    // A reservation that no budget covers can't be given back. The thread is still deleted.
    yield* store.holds.insert({
      holdId: ComputeHoldId.make("lost"),
      threadId: late,
      target: ref(target),
      kind: "shared",
      state: "held",
      resources: { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 },
      reservedMicros: 5,
      operationId: operationId(),
      createdAtMs: 1_000,
      expiresAtMs: 2_000,
    });
    yield* remove(late);
    assert.equal((yield* resolve(late).pipe(Effect.flip)).code, "not_found");
  }).pipe(Effect.provide(layer)),
);

it.effect("in Auto a thread has all of its own sandbox, and no machine or other sandbox", () =>
  Effect.gen(function* () {
    const { create, resolve, store } = yield* family;
    const auto = ThreadId.make("auto");
    const below = ThreadId.make("below");
    yield* create(auto, null, true, { runtimeMode: "auto" });
    const sandbox = {
      ...grant,
      grantId: ComputeGrantId.make("sandbox"),
      threadId: auto,
      scope: {
        kind: "sandbox" as const,
        target: ref(target),
        roots,
        operations: ["bind", "exec", "service"] as const,
      },
    };
    yield* store.grants.insert(sandbox);
    yield* store.grants.insert({ ...grant, grantId: ComputeGrantId.make("raw"), threadId: auto });
    yield* store.grants.insert({
      ...sandbox,
      grantId: ComputeGrantId.make("another"),
      threadId: owner,
      issuer: "setting",
    });
    const parent = yield* resolve(auto);
    assert.deepEqual(parent.grants, [sandbox]);
    // A child that asks for more stays in the same mode.
    yield* store.delegations.insert(delegation(parent, yield* create(below, auto), 1_000));
    const { grants, runtimeMode } = yield* resolve(below);
    assert.deepEqual({ grants, runtimeMode }, { grants: [sandbox], runtimeMode: "auto" });
    // One that joined another's sandbox in Full access goes on there once it is in Auto.
    const joined = ThreadId.make("joined");
    yield* create(joined, null, true, { runtimeMode: "auto" });
    assert.deepEqual((yield* resolve(joined)).grants, []);
    const binding = {
      threadId: joined,
      revision: 1,
      state: "bound" as const,
      target: ref(target),
      provider: "sbx" as const,
      environmentId,
      workspaceId: ComputeWorkspaceId.make("workspace"),
      roots: ["/work-joined"],
      policyRevision: 1,
      snapshotDigest: null,
      skillDigest: null,
    };
    yield* store.bindings.insert({ threadId: joined, revision: 1, binding });
    assert.deepEqual(
      (yield* resolve(joined)).grants.map(({ scope }) => scope),
      [{ ...sandbox.scope, roots: ["/work-joined"] }],
    );
    const beside = ThreadId.make("beside");
    yield* create(beside, joined, true, { runtimeMode: "auto" });
    // Once by its own right to the shared sandbox, and once by its parent's.
    assert.deepEqual(
      (yield* resolve(beside)).grants.map(({ scope }) => scope),
      [1, 2].map(() => ({ ...sandbox.scope, roots: ["/work-joined"] })),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("below Full access a child with a sandbox of its own can't use its parent's", () =>
  Effect.gen(function* () {
    const { create, resolve, store, threads } = yield* family;
    const here = ref(target);
    const [own, second] = ["own", "second"].map((id) =>
      ref(rawTarget(environmentId, id, "Peer")),
    ) as [typeof here, typeof here];
    const right = (threadId: ThreadId, name: string, of: typeof here): ComputeGrant => ({
      ...grant,
      grantId: ComputeGrantId.make(`${threadId}:${name}`),
      threadId,
      scope: { kind: "sandbox", target: of, roots, operations: ["bind", "exec", "read", "write"] },
    });
    const bind = (threadId: ThreadId, of: typeof here) =>
      store.bindings.insert({
        threadId,
        revision: 1,
        binding: {
          threadId,
          revision: 1,
          state: "bound",
          target: of,
          provider: "sbx",
          environmentId,
          workspaceId: ComputeWorkspaceId.make(`workspace:${of.targetId}`),
          roots,
          policyRevision: 1,
          snapshotDigest: null,
          skillDigest: null,
        },
      });
    const parent = ThreadId.make("parent");
    yield* create(parent, null);
    yield* store.grants.insert(right(parent, "sandbox", here));
    yield* bind(parent, here);
    const usable = Effect.fnUntraced(function* (id: ThreadId, of: typeof here) {
      const authority = yield* resolve(id);
      const operations = [
        { kind: "exec", cwd: "/work", command: "true" },
        { kind: "read", path: "/work/a", encoding: "utf8", offset: 0, limit: 1 },
        { kind: "write", path: "/work/a", content: "", expectedDigest: null },
      ] as unknown as ComputeOperation[];
      const allowed = yield* Effect.forEach(operations, (operation) =>
        authorizeOperation(authority, of, operation).pipe(
          Effect.as([operation.kind]),
          Effect.orElseSucceed(() => []),
        ),
      );
      return allowed.flat();
    });
    const apart = { type: "worktree", baseRef: "main" } as const;
    const everything = ["exec", "read", "write"];
    for (const [runtimeMode, inOwn] of [
      ["auto", everything],
      ["auto-accept-edits", ["read", "write"]],
    ] as const) {
      const id = ThreadId.make(`apart:${runtimeMode}`);
      yield* create(id, parent, true, { runtimeMode }, apart);
      assert.deepEqual(yield* usable(id, here), []);
      yield* store.grants.insert(right(id, "own", own));
      yield* store.grants.insert(right(id, "second", second));
      yield* bind(id, own);
      assert.deepEqual(yield* usable(id, here), []);
      assert.deepEqual(yield* usable(id, own), inOwn);
      // It may move on to another one it made itself.
      assert.deepEqual(yield* usable(id, second), inOwn);
    }
    const beside = ThreadId.make("beside");
    yield* create(beside, parent, true, { runtimeMode: "auto" });
    assert.deepEqual(yield* usable(beside, here), everything);
    // One that was put apart in Full access stops at its own sandbox once it is in Auto.
    const switched = ThreadId.make("switched");
    yield* create(switched, parent, true, {}, apart);
    assert.deepEqual(yield* usable(switched, here), everything);
    yield* bind(switched, own);
    const modeLimit = { runtimeMode: "auto", interactionMode: "default" } as const;
    const actor = { kind: "thread", threadId: switched, modeLimit } as const;
    const { grants } = yield* effectiveAuthority(store, threads, actor, switched);
    assert.deepEqual(grants, []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "lets threads in Auto and above create without a grant only while the budget says so",
  () =>
    Effect.gen(function* () {
      const { access, create, remove, resolve, store } = yield* family;
      const adapterId = ComputeAdapterId.make("sbx:here");
      yield* store.adapters.insert({
        adapterId,
        environmentId,
        linkId: null,
        provider: "sbx",
        instanceId: ComputeProviderInstanceId.make("sbx"),
        revision: 1,
        name: "Docker",
        enabled: true,
        capabilities: ["create"],
      });
      const one = { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 };
      const budget: ComputeBudget = {
        policy: {
          revision: 1,
          capMicros: 0,
          startsAtMs: 0,
          endsAtMs: 400_000,
          maxTtlSeconds: 60,
          quota: one,
          rates: [{ adapterId, product: "small", hourlyMicros: 0 }],
        },
        reservedMicros: 0,
        committedMicros: 0,
      };
      yield* store.budget.insert(budget);
      const launched = ThreadId.make("launched");
      const helper = ThreadId.make("helper");
      const limited = ThreadId.make("limited");
      const auto = ThreadId.make("auto");
      const linked = ThreadId.make("linked");
      const byAgent = { createdBy: "agent", creationSource: "mcp" } as const;
      yield* create(launched, null, true, byAgent);
      yield* create(limited, null, false);
      yield* create(auto, null, true, { runtimeMode: "auto" });
      yield* create(linked, null, true, {
        linkOrigin: {
          sessionId: AuthSessionId.make("link"),
          label: "Other",
          access: "full-access",
        },
      });
      const scopes = (id: ThreadId) =>
        resolve(id).pipe(Effect.map(({ grants }) => grants.map(({ scope }) => scope)));
      const setTo = Effect.fnUntraced(function* (createWithoutAsking: ComputeAdapterId[]) {
        const { version } = (yield* store.budget.get(1))!;
        const policy = { ...budget.policy, createWithoutAsking };
        assert.isTrue(yield* store.budget.replace({ ...budget, policy }, version));
      });
      assert.deepEqual(yield* scopes(launched), []);
      assert.isUndefined(yield* access(launched));
      // Once something ran in a sandbox, the user's own full-access threads may read it anyway.
      yield* store.runs.insert({
        threadId: owner,
        runId: RunId.make("ran"),
        attemptId: RunAttemptId.make("ran"),
        target: ref(target),
        bindingRevision: 1,
        workspaceId: ComputeWorkspaceId.make("ran"),
        workspaceRevision: 1,
        checkpointId: null,
        snapshotDigest: null,
        instructionsDigest: null,
        skills: null,
        runtime: {
          provider: "sbx",
          adapterVersion: "1",
          driver: ProviderDriverKind.make("codex"),
          instanceId: ProviderInstanceId.make("codex"),
          harnessVersion: "1",
        },
        policy: {
          revision: 1,
          runtimeMode: "full-access",
          interactionMode: "default",
          grantRevisions: [],
          digest: "a".repeat(64),
        },
        jobs: [],
        startedAtMs: 1,
        endedAtMs: null,
        costMicros: null,
        outcome: "admitted",
      });
      assert.equal(yield* access(launched), "runs");
      for (const id of [limited, linked]) assert.isUndefined(yield* access(id));

      yield* setTo([adapterId]);
      const allowed = { kind: "create" as const, adapterId, products: ["small"] };
      assert.deepEqual(yield* scopes(launched), [allowed]);
      assert.equal(yield* access(launched), "offered");
      assert.deepEqual(yield* scopes(auto), [allowed]);
      assert.equal(yield* access(auto), "offered");
      for (const id of [limited, linked]) {
        assert.deepEqual(yield* scopes(id), []);
        assert.isUndefined(yield* access(id));
      }
      // What its refusal tells the agent: a person can still give such a thread access.
      yield* store.grants.insert({
        ...grant,
        threadId: linked,
        grantId: ComputeGrantId.make("given to linked"),
        scope: allowed,
      });
      assert.deepEqual(yield* scopes(linked), [allowed]);
      assert.equal(yield* access(linked), "open");
      // A fork is a thread of its own, also once its source is gone. A side chat is not.
      const lineage = {
        rootThreadId: launched,
        parentThreadId: launched,
        relationshipToParent: "fork" as const,
      };
      const fork = ThreadId.make("fork");
      const side = ThreadId.make("side");
      const source = ThreadId.make("source");
      yield* create(source, null, true, byAgent);
      yield* setTo([]);
      yield* create(fork, source, true, { lineage: { ...lineage, parentThreadId: source } });
      yield* create(side, launched, true, { lineage: { ...lineage, sideChat: true } });
      yield* setTo([adapterId]);
      assert.deepEqual(yield* scopes(fork), [allowed]);
      assert.deepEqual(yield* scopes(side), []);
      yield* remove(source);
      assert.deepEqual(yield* scopes(fork), [allowed]);
      // The owner's children were recorded before this, without it. A new child inherits it.
      assert.deepEqual(yield* scopes(child), [grant.scope]);
      const parent = yield* resolve(launched);
      yield* store.delegations.insert(delegation(parent, yield* create(helper, launched), 1_000));
      assert.deepEqual(yield* scopes(helper), [allowed]);

      // A task may join a sandbox of another thread as well, with an account of its own.
      const others: ComputeGrant = {
        ...grant,
        grantId: ComputeGrantId.make("others"),
        threadId: fork,
        issuer: "setting",
        scope: {
          kind: "sandbox",
          target: ref(target),
          roots: [threadRoot(fork)],
          operations: ["bind", "exec", "stop"],
        },
      };
      yield* store.grants.insert(others);
      const place = (id: ThreadId, operations: ComputeSandboxPermission[]) => ({
        kind: "sandbox" as const,
        target: ref(target),
        roots: [threadRoot(id)],
        operations,
      });
      assert.deepEqual(yield* scopes(helper), [place(helper, ["bind", "exec"]), allowed]);
      assert.deepEqual(yield* scopes(limited), []);
      // One where accounts don't keep threads apart takes only children of the thread it was made for.
      const sandbox: ComputeSandboxTarget = {
        ...ref(target),
        kind: "sandbox",
        adapterId,
        environmentId,
        provider: "sbx",
        resourceId: "box",
        product: "small",
        unshared: true,
        name: "box",
        status: "running",
        channelReady: true,
        expiresAtMs: null,
        cost: { kind: "unknown" },
        sample: null,
        lastPingAtMs: null,
      };
      yield* store.targets.insert(sandbox);
      assert.deepEqual(yield* scopes(helper), [allowed]);
      yield* store.grants.replace(
        { ...others, threadId: launched, scope: place(launched, ["bind"]) },
        1,
      );
      assert.deepEqual(yield* scopes(helper), [place(helper, ["bind"]), allowed]);
      yield* store.grants.replace(others, 2);
      // Where it works already, it stays: in a narrower mode, and without the setting.
      for (const id of [limited, helper])
        yield* store.bindings.insert({
          threadId: id,
          revision: 1,
          binding: {
            threadId: id,
            revision: 1,
            state: "bound",
            target: ref(target),
            provider: "sbx",
            environmentId,
            workspaceId: ComputeWorkspaceId.make(id),
            roots: [threadRoot(id)],
            policyRevision: 1,
            snapshotDigest: null,
            skillDigest: null,
          },
        });
      yield* setTo([]);
      assert.deepEqual(yield* scopes(limited), [place(limited, ["bind"])]);
      assert.deepEqual(yield* scopes(helper), [place(helper, ["bind", "exec"])]);
      yield* setTo([adapterId]);
      yield* store.grants.replace({ ...others, revokedAtMs: 1 }, 3);
      yield* store.bindings.replace({ threadId: helper, revision: 2, binding: null }, 1);

      yield* store.grants.insert({
        ...grant,
        grantId: ComputeGrantId.make("created"),
        threadId: launched,
        scope: { kind: "sandbox", target: ref(target), roots, operations: ["bind", "exec"] },
      });
      assert.equal(yield* access(launched), "open");
      assert.equal(yield* access(owner), "granted");

      yield* setTo([]);
      assert.deepEqual(yield* scopes(helper), []);
      assert.deepEqual(
        (yield* scopes(launched)).map(({ kind }) => kind),
        ["sandbox"],
      );
      yield* setTo([adapterId]);
      yield* TestClock.setTime(400_000);
      assert.deepEqual(yield* scopes(helper), []);
      assert.isUndefined(yield* access(helper));
    }).pipe(Effect.provide(layer)),
);

it.effect("lets the threads of an allowed link make a sandbox here, and nothing else", () =>
  Effect.gen(function* () {
    const { create, resolve, store } = yield* family;
    const provider = {
      environmentId,
      linkId: null,
      provider: "sbx" as const,
      instanceId: ComputeProviderInstanceId.make("sbx"),
      revision: 1,
      name: "Docker",
      enabled: true,
      capabilities: ["create" as const],
    };
    const own = ComputeAdapterId.make("own");
    const lent = ComputeAdapterId.make("lent");
    yield* store.adapters.insert({ ...provider, adapterId: own });
    yield* store.adapters.insert({
      ...provider,
      adapterId: lent,
      linkId: "elsewhere",
      provider: COMPUTE_MACHINE,
    });
    const allowed = (links: string[]): ComputeBudget => ({
      policy: {
        revision: 1,
        capMicros: 0,
        startsAtMs: 0,
        endsAtMs: 400_000,
        maxTtlSeconds: 60,
        quota: { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 },
        rates: [{ adapterId: own, product: "small", hourlyMicros: 0 }],
        createWithoutAsking: [lent, own],
      },
      reservedMicros: 0,
      committedMicros: 0,
      links,
    });
    yield* store.budget.insert(allowed(["link"]));
    const from = (session: string) => ({
      linkOrigin: {
        sessionId: AuthSessionId.make(session),
        label: "Laptop",
        access: "full-access" as const,
      },
    });
    const linked = ThreadId.make("linked");
    const helper = ThreadId.make("helper");
    const second = ThreadId.make("second");
    const stranger = ThreadId.make("stranger");
    const here = ThreadId.make("here");
    yield* create(linked, null, true, from("link"));
    yield* create(second, null, true, from("link"));
    yield* create(stranger, null, true, from("other"));
    yield* create(here, null);
    // A machine someone gave it by mistake gives it nothing, and its subagents neither.
    yield* store.grants.insert({
      ...grant,
      threadId: linked,
      grantId: ComputeGrantId.make("machine"),
    });
    const child = yield* create(helper, linked, true, {
      lineage: { rootThreadId: linked, parentThreadId: linked, relationshipToParent: "subagent" },
    });
    yield* store.delegations.insert(delegation(yield* resolve(linked), child, 1_000));
    // A fork gets what its source has, and loses it with the source.
    const fork = ThreadId.make("fork of linked");
    const forked = yield* create(fork, linked, true, {
      ...from("link"),
      lineage: { rootThreadId: linked, parentThreadId: linked, relationshipToParent: "fork" },
    });
    yield* store.delegations.insert(delegation(yield* resolve(linked), forked, 1_000));
    const scopes = (id: ThreadId) =>
      resolve(id).pipe(Effect.map(({ grants }) => grants.map(({ scope }) => scope)));
    const create1 = { kind: "create" as const, adapterId: own, products: ["small"] };
    assert.deepEqual(yield* scopes(linked), [create1]);
    assert.deepEqual(yield* scopes(helper), [create1]);
    assert.deepEqual(yield* scopes(fork), [create1]);
    assert.deepEqual(yield* scopes(stranger), []);
    assert.deepInclude(yield* resolve(linked), { own: false, ownModes: true });
    assert.isFalse((yield* resolve(helper)).ownModes);

    // Nobody else is offered what it makes, and it isn't offered what others make.
    const made = (threadId: ThreadId, issuer: string): ComputeGrant => ({
      ...grant,
      threadId,
      issuer,
      grantId: ComputeGrantId.make(`made by ${threadId}`),
      scope: { kind: "sandbox", target: ref(target), roots, operations: ["bind", "exec"] },
    });
    const { issuer } = (yield* resolve(linked)).grants[0]!;
    yield* store.grants.insert(made(linked, issuer));
    const kinds = (id: ThreadId) =>
      scopes(id).pipe(Effect.map((all) => all.map(({ kind }) => kind)));
    assert.deepEqual(yield* kinds(linked), ["sandbox", "create"]);
    assert.notInclude(yield* kinds(here), "sandbox");
    yield* store.grants.insert(made(here, "setting"));
    assert.deepEqual(yield* kinds(second), ["create"]);

    const { version } = (yield* store.budget.get(1))!;
    yield* store.budget.replace(allowed([]), version);
    assert.deepEqual(yield* kinds(linked), ["sandbox"]);
    assert.deepEqual(yield* scopes(helper), []);
    assert.deepEqual(yield* scopes(fork), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("lets any top-level thread of this server hold a machine, and no other thread", () =>
  Effect.gen(function* () {
    const { create, resolve, store } = yield* family;
    const holds = Effect.fnUntraced(function* (
      name: string,
      origin: Partial<OrchestrationV2AppThread>,
      parent: ThreadId | null = null,
    ) {
      const threadId = ThreadId.make(name);
      yield* create(threadId, parent, true, origin);
      const held = ComputeGrantId.make(name);
      yield* store.grants.insert({ ...grant, threadId, grantId: held });
      return (yield* resolve(threadId)).grants.some(({ grantId }) => grantId === held);
    });
    const session = AuthSessionId.make("session");
    assert.isTrue(yield* holds("agent", { createdBy: "agent", creationSource: "mcp" }));
    assert.isTrue(yield* holds("schedule", { createdBy: "system", creationSource: "server" }));
    assert.isFalse(yield* holds("own child", {}, owner));
    assert.isFalse(
      yield* holds("fork", {
        forkedFrom: { type: "run", threadId: owner, runId: RunId.make("run") },
      }),
    );
    assert.isFalse(yield* holds("linked", { linkOrigin: { sessionId: session, label: "Peer" } }));
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the right to deploy to a thread that may edit, and from what it hands out", () =>
  Effect.gen(function* () {
    const { access, create, resolve, store } = yield* family;
    const deploys = Effect.fnUntraced(function* (
      name: string,
      mode: Partial<OrchestrationV2AppThread>,
    ) {
      const threadId = ThreadId.make(name);
      yield* create(threadId, null, true, mode);
      const deploy: ComputeGrant = {
        ...grant,
        threadId,
        grantId: ComputeGrantId.make(name),
        scope: { kind: "raw", target, roots, operations: ["read"], deploy: { command: "make" } },
      };
      yield* store.grants.insert(deploy);
      const authority = yield* resolve(threadId);
      for (const operation of [...commands, { kind: "read" as const, path: "/work/a" }])
        assert.equal(
          (yield* authorizeOperation(authority, target, operation).pipe(Effect.flip)).reason,
          "grant",
        );
      return authority.grants.length === 1;
    });
    assert.isTrue(yield* deploys("full", {}));
    assert.isTrue(yield* deploys("auto", { runtimeMode: "auto" }));
    assert.isFalse(yield* deploys("supervised", { runtimeMode: "approval-required" }));
    assert.isFalse(yield* deploys("plan", { interactionMode: "plan" }));
    for (const parent of ["full", "auto"]) {
      const task = ThreadId.make(`task of ${parent}`);
      yield* create(task, ThreadId.make(parent), parent === "full");
      assert.deepEqual((yield* resolve(task)).grants, []);
      // It never needed a machine, so it keeps its other tools.
      assert.isUndefined(yield* access(task));
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a new link incarnation, unrelated grants and grant expiry", () =>
  Effect.gen(function* () {
    const { resolve, store } = yield* family;
    yield* store.grants.insert({ ...grant, grantId: ComputeGrantId.make("later") });
    const authority = yield* resolve(child);
    assert.deepEqual(authority.grants, [grant]);
    const replaced = rawTarget(environmentId, "repaired", "Peer");
    assert.equal(
      (yield* authorizeOperation(authority, replaced, { kind: "read", path: "/work/a" }).pipe(
        Effect.flip,
      )).reason,
      "grant",
    );
    yield* TestClock.setTime(500_000);
    assert.deepEqual((yield* resolve(child)).grants, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("a task in a narrower mode has no saved values, and no sandbox with Docker beside", () =>
  Effect.gen(function* () {
    const { create, resolve, store, threads } = yield* family;
    const wide = ThreadId.make("wide");
    yield* create(wide, null);
    yield* store.grants.insert({
      ...grant,
      grantId: ComputeGrantId.make("wide"),
      threadId: wide,
      scope: { kind: "sandbox", target: ref(target), roots, operations: ["bind", "exec"] },
    });
    yield* store.bindings.insert({
      threadId: wide,
      revision: 1,
      binding: {
        threadId: wide,
        revision: 1,
        state: "bound",
        target: ref(target),
        provider: "sbx",
        environmentId,
        workspaceId: ComputeWorkspaceId.make("workspace"),
        roots,
        policyRevision: 1,
        snapshotDigest: null,
        skillDigest: null,
      },
    });
    const auto = { runtimeMode: "auto" } as const;
    const lineage = {
      rootThreadId: wide,
      parentThreadId: wide,
      relationshipToParent: "fork",
    } as const;
    const make = Effect.fnUntraced(function* (
      name: string,
      parent: ThreadId | null,
      origin: Partial<OrchestrationV2AppThread> = {},
    ) {
      const id = ThreadId.make(name);
      yield* create(id, parent, true, origin);
      return id;
    });
    const before = yield* make("before Docker", wide, auto);
    const seen = Effect.fnUntraced(function* (id: ThreadId) {
      const { grants, narrowed } = yield* resolve(id);
      const { state, failure: why } = (yield* store.bindings.get(id))?.value.binding ?? {};
      return [narrowed, grants.length > 0, state, why?.reason];
    });
    assert.deepEqual(yield* seen(before), [true, true, "bound", undefined]);
    yield* store.targets.insert({
      ...ref(target),
      kind: "sandbox",
      adapterId: ComputeAdapterId.make("sbx:here"),
      environmentId,
      provider: "sbx",
      resourceId: "box",
      product: "small",
      docker: true,
      name: "box",
      status: "running",
      channelReady: true,
      expiresAtMs: null,
      cost: { kind: "unknown" },
      sample: null,
      lastPingAtMs: null,
    });
    // Live, so it also holds once a person narrows a task that works there. T3 still saves it.
    assert.deepEqual(yield* seen(before), [true, false, "bound", undefined]);
    const byT3 = yield* effectiveAuthority(
      store,
      threads,
      { kind: "t3", threadId: before },
      before,
    );
    assert.isDefined(sandboxScope(byT3, ref(target), "bind"));
    const task = yield* make("task", wide, auto);
    assert.deepEqual(yield* seen(task), [true, false, "blocked", "docker"]);
    assert.deepEqual(yield* seen(yield* make("below", task, auto)), [
      true,
      false,
      "blocked",
      "workspace",
    ]);
    assert.deepEqual(yield* seen(yield* make("as wide", wide)), [false, true, "bound", undefined]);
    // A person picked the mode of these, so only Docker is closed to them.
    for (const [name, more] of [
      ["fork", {}],
      ["side", { sideChat: true }],
    ] as const)
      assert.deepEqual(
        yield* seen(yield* make(name, wide, { ...auto, lineage: { ...lineage, ...more } })),
        [false, false, "blocked", "docker"],
      );
    assert.isFalse((yield* resolve(yield* make("own", null, auto))).narrowed);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "isolates thread tools on discovery and direct calls including indirect host routes",
  () =>
    Effect.sync(() => {
      const names = new Set(computeTools.map((t) => t.name));
      for (const name of [
        "compute_read",
        "compute_list",
        "compute_search",
        "compute_patch",
        "compute_git",
        "compute_exec",
        "list_compute",
        "bind_compute",
        "compute_service",
      ]) {
        assert.isTrue(names.has(name));
        assert.isTrue(permitted("bound", "tools/call", name));
        assert.isFalse(permitted(undefined, "tools/list", name));
      }
      for (const access of ["bound", "bound_ask", "bound_root"] as const) {
        for (const name of ["t3_record_read", "t3_record_history", "t3_record_note"])
          assert.isTrue(permitted(access, "tools/call", name));
        assert.isFalse(permitted(access, "tools/call", "t3_record_list"));
        assert.isTrue(permitted(access, "tools/call", "t3_gateway_budget"));
      }
      for (const name of [
        "tool_call",
        "tool_search",
        "t3_thread_send",
        "t3_thread_launch",
        "create_threads",
        "schedule_task",
        "t3_mail_send",
        "t3_mail",
        "t3_mail_screen",
        "t3_thread_handoff",
        "preview_status",
        "preview_act",
        "device_open",
        "request_secret",
        "link_pull_request",
        "watch_pull_request",
        "pull_request_list",
        "pull_request_review",
        "pull_request_merge",
        "ci_rerun",
        "unknown",
      ]) {
        for (const access of ["bound", "restricted"] as const) {
          assert.isFalse(permitted(access, "tools/call", name));
          assert.isFalse(permitted(access, "tools/list", name));
        }
        for (const access of [undefined, "open", "offered"] as const)
          assert.isTrue(permitted(access, "tools/call", name));
        for (const access of ["bound_root", "bound_ask"] as const)
          assert.equal(
            permitted(access, "tools/call", name),
            [
              "t3_thread_send",
              "t3_thread_launch",
              "create_threads",
              "schedule_task",
              "t3_mail_send",
              "t3_mail",
              "t3_mail_screen",
            ].includes(name),
          );
      }
      for (const name of [
        "pull_request_create",
        "pull_request_read",
        "pull_request_update",
        "pull_request_respond",
        "ci_logs",
        "preview_open",
        "preview_snapshot",
      ]) {
        assert.isTrue(permitted("bound", "tools/call", name));
        assert.isFalse(permitted("restricted", "tools/call", name));
      }
      for (const method of ["tools/list", "tools/call"]) {
        const readable = [...names].filter((name) => permitted("runs", method, name));
        assert.sameMembers(readable, ["list_compute_runs", "read_compute_run"]);
        assert.isTrue(permitted("runs", method, "t3_thread_launch"));
      }
      for (const name of ["create_compute", "compute_exec"]) {
        assert.isTrue(permitted("open", "tools/list", name));
        assert.isTrue(permitted("offered", "tools/call", name));
      }
      assert.isTrue(permitted("offered", "tools/list", "create_compute"));
      assert.isFalse(permitted("offered", "tools/list", "compute_exec"));
      const listed = (name: string) =>
        (["bound", "bound_root", "bound_ask", "switched", "open", "offered"] as const).filter(
          (access) => permitted(access, "tools/list", name),
        );
      assert.deepEqual(listed("switch_to_machine"), ["bound_root"]);
      assert.include(listed("request_machine_access"), "bound_ask");
      assert.deepEqual(listed("switch_to_sandbox"), [
        "bound_root",
        "bound_ask",
        "switched",
        "open",
        "offered",
      ]);
      const all = [...new Set([...T3_MCP_TOOL_NAMES, ...names])];
      const ordinary = all.filter((name) => permitted(undefined, "tools/list", name));
      assert.sameMembers(
        all.filter((name) => permitted("switched", "tools/list", name)),
        [...ordinary, "switch_to_sandbox", "list_compute_runs", "read_compute_run"],
      );
      for (const name of [
        "t3_worktree_handoff",
        "t3_thread_launch",
        "pull_request_create",
        "pull_request_merge",
        "watch_pull_request",
        "link_pull_request",
      ]) {
        assert.include(ordinary, name);
        assert.isTrue(permitted("switched", "tools/call", name));
      }
      assert.isTrue(permitted("bound", "tools/call", "delegate_task"));
      assert.isTrue(permitted("bound", "tools/call", "orchestrator_capabilities"));
      assert.isFalse(names.has("compute_grant"));
    }),
);

it.effect(
  "moves a thread into its first sandbox with one call, and nothing once it can't go",
  () => {
    let switching: ComputeSwitch | undefined;
    let queued: ReadonlyArray<string> = [];
    let running: ReadonlyArray<{ readonly kind: "shell" | "subagent"; readonly label: string }> =
      [];
    const commit = "c".repeat(40);
    const status = () => ({
      threadId: child,
      revision: 0,
      binding: null,
      ...(switching && { switching }),
    });
    const move = (continuationPrompt: string, check: SandboxMove) =>
      Effect.gen(function* () {
        const tool = computeTools.find(({ name }) => name === "switch_to_sandbox")!;
        return yield* tool.invoke(
          yield* ComputeService,
          { kind: "thread", threadId: child },
          { continuationPrompt },
          {
            next: (_, text) =>
              Effect.sync(() => {
                queued = [text];
                return true;
              }),
            move: () => Effect.die("no linked machine"),
            ask: () => Effect.die("no machine to ask for"),
            checkMove: () => Effect.succeed(check),
            projectProblem: Effect.succeed(null),
            waits: Effect.sync(() => queued.length > 0),
            withdrawNext: Effect.die("no linked machine"),
            stillRuns: Effect.sync(() => running),
          },
        );
      });
    const fits = {
      starts: { commit, follows: "origin/main", behind: 3, ahead: 0 },
      ownWorktree: false,
      comes: 0,
      stays: ["notes.md"],
      commitsLeft: 0,
    };
    return Effect.gen(function* () {
      const refused = yield* move("first", { problem: "The project has submodules." });
      assert.deepInclude(refused, { switched: false });
      assert.isUndefined(switching);
      assert.deepEqual(queued, []);

      const going = yield* move("first", fits);
      assert.deepInclude(going, {
        continues: true,
        staysHere: { uncommitted: 1, files: ["notes.md"] },
      });
      assert.match(JSON.stringify(going), /3 behind origin\/main.*baseRef `origin\/main`/);
      assert.match(JSON.stringify(yield* move("second", fits)), /This replaces what was set/);
      assert.deepEqual(queued, ["second"]);

      running = [{ kind: "shell", label: "vp run dev" }];
      assert.match(
        JSON.stringify(yield* move("third", fits)),
        /end when the thread moves: `vp run dev`/,
      );
      running = [...running, { kind: "subagent", label: "Read the logs" }];
      const held = yield* move("fourth", fits);
      assert.match(JSON.stringify(held), /still happens.*Read the logs/);
      assert.isDefined(switching);
      assert.deepEqual(queued, ["third"]);
    }).pipe(
      Effect.provide(
        layerStub({
          binding: () => Effect.sync(status),
          childrenAtWork: () => Effect.succeed([]),
          maySwitch: () => Effect.succeed(true),
          switchTo: (_, { clientRequestId, to }) =>
            Effect.sync(() => {
              switching = { clientRequestId, to: to!, requestedAtMs: 0, byAgent: true };
              return status();
            }),
        }),
      ),
    );
  },
);

it.effect("goes on from a sandbox that ended by itself, and starts nothing after a Stop", () => {
  const status: ComputeBindingStatus = {
    threadId: child,
    revision: 1,
    binding: sandboxBinding(child),
    connection: "stopped",
    savedAtMs: 0,
    ended: { reason: "time" },
    continues: true,
  };
  let queued: ReadonlyArray<string> = [];
  const wishes: boolean[] = [];
  const goOn = Effect.fnUntraced(function* (
    current: ComputeBindingStatus,
    own = true,
    continuationPrompt = "first",
    ownSandbox?: boolean,
  ) {
    const service = yield* ComputeService.pipe(
      Effect.provide(
        layerStub({
          binding: () => Effect.succeed(current),
          wantOwnSandbox: (_, asked) => Effect.sync(() => void wishes.push(asked)),
          authority: (_, { threadId }) =>
            Effect.succeed({
              threadId,
              namespace: "thread",
              runtimeMode: "full-access",
              interactionMode: "default",
              policyRevision: 1,
              grants: [],
              own,
            }),
        }),
      ),
    );
    return yield* computeTools
      .find(({ name }) => name === "switch_to_sandbox")!
      .invoke(
        service,
        { kind: "thread", threadId: child },
        { continuationPrompt, ...(ownSandbox && { ownSandbox }) },
        {
          next: (_, text) =>
            Effect.sync(() => {
              queued = [text];
              return true;
            }),
          waits: Effect.sync(() => queued.length > 0),
          withdrawNext: Effect.die("no linked machine"),
          stillRuns: Effect.die("nothing runs on the machine"),
          move: () => Effect.die("no linked machine"),
          ask: () => Effect.die("no machine to ask for"),
          checkMove: () => Effect.die("no first sandbox"),
          projectProblem: Effect.die("no first sandbox"),
        },
      );
  });
  return Effect.gen(function* () {
    const { connection: _, ended: __, ...running } = status;
    const stays = yield* goOn(running).pipe(Effect.as(null), Effect.flip);
    assert.equal(stays.code, "invalid_request");
    for (const [current, own] of [
      [{ ...status, ended: { reason: "stopped" } }, true],
      [{ ...status, ended: { reason: "gone", again: true } }, true],
      [status, false],
    ] as const) {
      assert.deepInclude(yield* goOn(current, own), { switched: false });
      assert.notInclude(stoppedRefusal(current, true, own).message, "Call switch_to_sandbox");
    }
    assert.deepEqual(queued, []);

    assert.include(stoppedRefusal(status, true, true).message, "Call switch_to_sandbox");
    assert.deepInclude(yield* goOn(status), {
      continues: true,
      savedAt: "1970-01-01T00:00:00.000Z",
    });
    assert.match(
      JSON.stringify(yield* goOn(status, true, "second", true)),
      /This replaces what was set/,
    );
    assert.deepEqual(queued, ["second"]);
    assert.deepEqual(wishes, [true]);

    const held = yield* goOn({ ...status, ended: { reason: "stopped" } });
    assert.match(JSON.stringify(held), /still happens/);
    assert.deepEqual(queued, ["second"]);
  });
});

it.effect.each([
  ["spending_cap", null],
  ["limits_ended", null],
  ["time_limit", null],
  ["signed_out", null],
  ["other", null],
  ["spending_cap", "Workshop"],
  ["limits_ended", "Workshop"],
  ["time_limit", "Workshop"],
  ["signed_out", "Workshop"],
  ["not_allowed", "Workshop"],
  ["machine_version", "Workshop"],
  ["other", "Workshop"],
] as const)(
  "tells an agent what holds its sandbox's end, whose limit it is, and one end: %s %s",
  Effect.fnUntraced(
    function* ([reason, machine]) {
      const read = computeTools.find(({ name }) => name === "get_compute_binding")!;
      const { status } = (yield* read.invoke(
        yield* ComputeService,
        { kind: "thread", threadId: owner },
        {},
        {
          next: () => Effect.succeed(false),
          ask: () => Effect.void,
          move: () => Effect.succeed(null),
          checkMove: () => Effect.die("no first sandbox"),
          projectProblem: Effect.succeed(null),
          waits: Effect.succeed(false),
          withdrawNext: Effect.void,
          stillRuns: Effect.succeed([]),
        },
      )) as {
        readonly status: {
          readonly expiresAtMs: number;
          readonly cannotExtend: { readonly reason: string; readonly message: string };
          readonly holds: ReadonlyArray<ComputeHold>;
        };
      };
      const { message } = status.cannotExtend;
      assert.equal(status.cannotExtend.reason, reason);
      assert.equal(message.includes("Settings, Compute"), reason !== "machine_version");
      if (machine) assert.include(message, reason === "other" ? machine : `on ${machine} before`);
      assert.include(message, "more time by itself");
      assert.equal(message.includes("runs on if the user"), reason !== "other");
      // The second hold is on another sandbox, whose end is its own.
      assert.deepEqual(
        [status.expiresAtMs, ...status.holds.map((hold) => hold.expiresAtMs)],
        [880_000, 880_000, 1_000_000],
      );
    },
    (effect, [reason, machine]) => {
      const binding = sandboxBinding(owner);
      const hold: ComputeHold = {
        holdId: ComputeHoldId.make("own"),
        threadId: owner,
        target: binding.target,
        kind: "exclusive",
        state: "consumed",
        resources: { cpuMillicores: 1000, memoryBytes: 1, diskBytes: 1 },
        reservedMicros: 0,
        operationId: operationId(),
        createdAtMs: 0,
        expiresAtMs: 1_000_000,
      };
      return Effect.provide(
        effect,
        layerStub({
          binding: () =>
            Effect.succeed({
              threadId: owner,
              revision: 1,
              binding,
              expiresAtMs: 880_000,
              cannotExtend: { reason, ...(machine && { machine }) },
              holds: [hold, { ...hold, holdId: ComputeHoldId.make("else"), target: ref(target) }],
            }),
          authorized: () => Effect.succeed([]),
          savedValues: () => Effect.succeed([]),
          machines: () => Effect.succeed([]),
        }),
      );
    },
  ),
);

it.effect.each([{ connection: "stopped" }, { connection: "ready" }] as const)(
  "says why a run's log can't be opened when the reader's sandbox is $connection",
  Effect.fnUntraced(
    function* ({ connection }) {
      const read = computeTools.find(({ name }) => name === "read_compute_run")!;
      const found = yield* read.invoke(
        yield* ComputeService,
        { kind: "thread", threadId: owner },
        { runId: "run", open: ["log"] },
        {
          next: () => Effect.succeed(false),
          ask: () => Effect.void,
          move: () => Effect.succeed(null),
          checkMove: () => Effect.die("no first sandbox"),
          projectProblem: Effect.succeed(null),
          waits: Effect.succeed(false),
          withdrawNext: Effect.void,
          stillRuns: Effect.succeed([]),
        },
      );
      const { opened, attempts } = found as {
        readonly opened: ReadonlyArray<{ readonly problem: string }>;
        readonly attempts: ReadonlyArray<unknown>;
      };
      assert.lengthOf(attempts, 1);
      assert.equal(opened[0]?.problem.includes("sandbox has stopped"), connection === "stopped");
    },
    (effect, { connection }) =>
      Effect.provide(
        effect,
        layerStub({
          run: () => Effect.succeed({ attempts: [{ attemptId: RunAttemptId.make("a") }] } as never),
          openRunFile: () => Effect.fail(failure("unavailable", "channel")),
          binding: (_, { threadId }) =>
            Effect.succeed({ threadId, revision: 1, binding: null, connection }),
          runRequest: () => Effect.fail(failure("not_found")),
        }),
      ),
  ),
);

/** A thread in its turn, with the messages that wait for the end of it. */
const threadInTurn = () => {
  const runs = [{ id: "turn", status: "running", userMessageId: "turn" }];
  const stops: Array<string> = [];
  const receipts = new Set<string>();
  const texts = new Map<string, string>();
  const threads = {
    getThreadRecords: () =>
      Effect.sync(() => ({
        runs: runs.map((run) => ({ ...run })),
        turnItems: stops.map((message) => ({ type: "run_interrupt_request", message })),
      })),
    dispatch: (command: {
      readonly commandId: string;
      readonly messageId?: string;
      readonly text?: string;
      readonly runId?: string;
    }) =>
      Effect.sync(() => {
        if (receipts.has(command.commandId)) return;
        receipts.add(command.commandId);
        const { messageId, text = "", runId } = command;
        if (messageId) {
          runs.push({ id: messageId, status: "queued", userMessageId: messageId });
          texts.set(messageId, text);
        }
        for (const run of runs) if (run.id === runId) run.status = "cancelled";
      }),
  };
  return {
    runs,
    stops,
    layer: Layer.succeed(ThreadManagementService, threads as never),
    waiting: () => runs.flatMap(({ id, status }) => (status === "queued" ? [texts.get(id)] : [])),
  };
};
const callAs = (name: string, subagent = false) =>
  Effect.gen(function* () {
    const tools = yield* registrations({
      propose: () => Effect.die("another machine"),
      checkMove: () => Effect.die("no first sandbox"),
      projectProblem: () => Effect.die("no first sandbox"),
    });
    return (tool: string, payload: Record<string, unknown>) =>
      tools
        .find((found) => found.tool.name === tool)!
        .handle(payload)
        .pipe(
          Effect.provideService(McpInvocationContext, {
            environmentId,
            requestNamespace: name,
            thread: {
              threadId: owner,
              providerSessionId: name,
              providerInstanceId: ProviderInstanceId.make("codex"),
              subagent,
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
            compute: "bound_root",
          }),
          Effect.map((result) => JSON.stringify(result)),
        );
  });

it.effect.each([
  ["goes on in another by itself", /by itself as soon as this turn ends/, 1],
  ["a task tells who gave it", /with its next message.*what is done/, 0],
  ["a person stopped the turn meanwhile", /Once the user writes again/, 0],
  ["it answers again", /does again now.*may have run/, 0],
  ["not longer than a call may take", /by itself as soon as this turn ends: there if/, 1],
  ["a task, not longer than that", /with its next message: there if/, 0],
  ["the second in a row", /doesn't go on by itself\. Once the user writes again/, 0],
  ["the second in a row, not longer than that", /doesn't go on by itself.*: there if/, 0],
] as const)("waits out a silent sandbox in a tool call: %s", ([what, says, sent]) => {
  const bound = { threadId: owner, revision: 1, binding: sandboxBinding(owner) };
  let status: ComputeBindingStatus = {
    ...bound,
    connection: "unreachable",
    continuesIfSilent: true,
    ...(what.startsWith("the second") && { againIfSilent: true }),
  };
  const { runs, layer, waiting: left } = threadInTurn();
  let waiting = 0;
  const bothWait = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const tool = yield* callAs("silent", what.startsWith("a task"));
    const call = (clientRequestId: string) =>
      tool("compute_read", { bindingRevision: 1, clientRequestId, path: "a" });
    const calls = yield* Effect.forkChild(Effect.all([call("a"), call("b")], { concurrency: 2 }));
    yield* Deferred.await(bothWait);
    yield* TestClock.adjust("4 minutes");
    const answers = yield* Fiber.join(calls);
    for (const answer of answers) {
      assert.include(answer, '"isError":true');
      assert.match(answer, says);
    }
    assert.lengthOf(left(), sent);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layer,
        layerStub({
          binding: () => Effect.sync(() => status),
          dispatch: () => Effect.fail(failure("outcome_unknown", "channel")),
          outwait: Effect.fnUntraced(function* () {
            if (++waiting === 2) yield* Deferred.succeed(bothWait, undefined);
            yield* Deferred.await(bothWait);
            if (what.includes("not longer")) return yield* Effect.never;
            if (what.startsWith("a person")) runs[0]!.id = "second";
            status = what.startsWith("it answers")
              ? { ...bound, connection: "ready" }
              : {
                  ...bound,
                  connection: "stopped",
                  ended: {
                    reason: "gone",
                    silentSinceMs: 1,
                    ...(what === "the second in a row" && { again: true }),
                  },
                  continues: true,
                };
            return true;
          }),
        }),
      ),
    ),
  );
});

it.effect.each([
  ["a silent call, then a switch", ["silent", "switch"], "switch"],
  ["a switch, then a silent call", ["switch", "silent"], "switch"],
  ["both at once", ["silent", "switch"], "switch"],
  ["a silent call, then a switch that is refused", ["silent", "held", "silent"], "silent"],
  ["a silent call, then a switch that fails", ["silent", "unknown", "silent"], "silent"],
  ["a switch, then one that is refused", ["switch", "held"], "switch"],
  ["a switch, then one that fails", ["switch", "unknown"], "switch"],
  ["none, for a silent call after a Stop", ["silent"], null],
  ["none, for a switch after a Stop", ["switch"], null],
] as const)("a thread goes on with one message after its turn: %s", ([what, calls, left]) => {
  const { stops, layer, waiting } = threadInTurn();
  // The turn still runs then, until its provider has ended it.
  if (left === null) stops.push("Stopped");
  const bound = { threadId: owner, revision: 1, binding: sandboxBinding(owner) };
  let switching: ComputeSwitch | undefined;
  let atWork: ReadonlyArray<string> = [];
  const status = (): ComputeBindingStatus => ({
    ...bound,
    // The last call decides too once T3 has given the sandbox up.
    ...(calls.length === 3
      ? { connection: "stopped", ended: { reason: "gone", silentSinceMs: 1 }, continues: true }
      : { connection: "unreachable", continuesIfSilent: true }),
    ...(switching && { switching }),
  });
  return Effect.gen(function* () {
    const tool = yield* callAs("one");
    const call = (kind: (typeof calls)[number], index: number) =>
      Effect.suspend(() => {
        const clientRequestId = `call-${index}`;
        if (kind === "silent")
          return tool("compute_read", { bindingRevision: 1, clientRequestId, path: "a" });
        atWork = kind === "held" ? ["Its helper"] : [];
        return tool("switch_to_machine", {
          clientRequestId,
          reason: "It needs a login",
          continuationPrompt: "Deploy it",
          ...(kind === "unknown" && { machine: "Nowhere" }),
        });
      });
    const answers = yield* Effect.all(calls.map(call), {
      concurrency: what === "both at once" ? 2 : 1,
    });
    assert.deepEqual(
      waiting(),
      left === null ? [] : [left === "switch" ? "Deploy it" : SILENT_NEXT],
    );
    assert.equal(switching?.to, left === "switch" ? "machine" : undefined);
    // What the agent hears last is what happens.
    const last = answers.at(-1)!;
    if (left !== null && calls.at(-1) === "silent")
      assert.match(last, left === "switch" ? /asked for earlier/ : /by itself as soon as/);
    if (calls.at(-1) === "held") assert.match(last, /still happens/);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layer,
        layerStub({
          binding: () => Effect.sync(status),
          dispatch: () => Effect.fail(failure("unavailable", "channel")),
          outwait: () => Effect.succeed(true),
          maySwitch: () => Effect.succeed(true),
          machines: () => Effect.succeed([{ environmentId, name: "Workshop" }] as never),
          childrenAtWork: () => Effect.sync(() => atWork),
          stranded: () => Effect.succeed(null),
          switchTo: (_, { clientRequestId, to }, options) =>
            Effect.sync(() => {
              switching = to
                ? { clientRequestId, to, requestedAtMs: 1, byAgent: true }
                : options?.back;
              return status();
            }),
        }),
      ),
    ),
  );
});

it.effect("takes a switch back when nothing could go on there", () => {
  const asked: Array<ComputeSwitchInput["to"]> = [];
  const wishes: boolean[] = [];
  let switching: ComputeSwitch | undefined;
  const back = computeTools.find(({ name }) => name === "switch_to_sandbox")!;
  return Effect.gen(function* () {
    const answer = yield* back.invoke(
      yield* ComputeService,
      { kind: "thread", threadId: owner },
      { continuationPrompt: "Go on", ownSandbox: true },
      {
        next: () => Effect.succeed(false),
        ask: () => Effect.void,
        move: () => Effect.succeed(null),
        checkMove: () => Effect.die("no first sandbox"),
        projectProblem: Effect.succeed(null),
        waits: Effect.succeed(false),
        withdrawNext: Effect.void,
        stillRuns: Effect.succeed([]),
      },
    );
    assert.deepEqual(answer, { switched: false, problem: notQueued });
    assert.deepEqual(asked, ["sandbox", null]);
    assert.deepEqual(wishes, [true]);
  }).pipe(
    Effect.provide(
      layerStub({
        childrenAtWork: () => Effect.succeed([]),
        returned: () => Effect.succeed({ machine: "Workshop" }),
        startProblem: () => Effect.succeed(null),
        wantOwnSandbox: (_, own) => Effect.sync(() => void wishes.push(own)),
        binding: (_, { threadId }) =>
          Effect.sync(() => ({
            threadId,
            revision: 1,
            binding: null,
            onMachine: { atMs: 1 } as never,
            ...(switching && { switching }),
          })),
        switchTo: (_, { threadId, clientRequestId, to }) =>
          Effect.sync(() => {
            asked.push(to);
            switching = to ? { clientRequestId, to, requestedAtMs: 1, byAgent: true } : undefined;
            return { threadId, revision: 1, binding: null, ...(switching && { switching }) };
          }),
      }),
    ),
  );
});

it.effect.each([
  { state: "a merge is open", reason: "merge" as const, note: { note: changedInMerge } },
  { state: "too much has changed", reason: "size" as const, note: {} },
  { state: "its state can't be read", reason: null, note: {} },
])("says that a file is changed when $state", ({ reason, note }) =>
  Effect.gen(function* () {
    const write = computeTools.find(({ name }) => name === "compute_write")!;
    const answer = yield* write.invoke(
      yield* ComputeService,
      { kind: "thread", threadId: owner },
      { bindingRevision: 1, clientRequestId: "write", path: "a", content: "", encoding: "utf8" },
      {
        next: () => Effect.succeed(false),
        checkMove: () => Effect.succeed({} as never),
        projectProblem: Effect.succeed(null),
        waits: Effect.succeed(false),
        withdrawNext: Effect.void,
        stillRuns: Effect.succeed([]),
        ask: () => Effect.void,
        move: () => Effect.succeed(null),
      },
    );
    assert.deepEqual(answer, { kind: "changed", paths: ["a"], ...note });
  }).pipe(
    Effect.provide(
      layerStub({
        dispatch: () => Effect.succeed({ kind: "changed", paths: ["a"] }),
        binding: (_, { threadId }) =>
          reason
            ? Effect.succeed({
                threadId,
                revision: 1,
                binding: sandboxBinding(owner),
                saveProblem: { reason, sinceMs: 1 },
              })
            : Effect.fail(failure("unavailable", "channel")),
      }),
    ),
  ),
);

it("tells an agent to stop where only the user can help, and what still fits where not", () => {
  const gib = 2 ** 30;
  const size = (cpus: number) => ({
    cpuMillicores: cpus * 1000,
    memoryBytes: cpus * gib,
    diskBytes: cpus * gib,
  });
  const refusalText = (...args: Parameters<typeof refusal>) => refusal(...args).message;
  const quota = { asked: size(4), inUse: size(6), limit: size(8), sandboxes: 3 };
  const refused = { code: "budget_exceeded", reason: "quota" } as const;
  const fits = refusalText("create_compute", { ...refused, quota });
  assert.include(fits, "at most 2 CPU, 2.0 GB memory");
  assert.notInclude(fits, "tell the user what stood in the way");
  const full = { ...quota, inUse: size(8) };
  for (const failure of [
    { ...refused, quota: full },
    { ...refused, reason: "cap" },
    { code: "denied", reason: "grant" },
  ] as const)
    assert.match(
      refusalText("create_compute", failure),
      /stop now and tell the user.*is not a T3 sandbox\. Only if you chose the sandbox yourself, go on here\./,
    );
  assert.match(
    refusalText("compute_exec", { code: "denied", reason: "grant" }),
    /tell the user\.$/,
  );
  const barred = { code: "denied", reason: "grant" } as const;
  const plan = { runtimeMode: "full-access", interactionMode: "plan", ownModes: true } as const;
  // It can go on with what the mode allows, but not on this machine.
  assert.match(refusalText("compute_exec", barred, plan), /turn plan mode off.*Do what the mode/);
  assert.match(refusalText("create_compute", barred, plan), /turn plan mode off.*go on here/);
  assert.notInclude(
    refusalText("compute_exec", barred, { ...plan, ownModes: false }),
    "The user can",
  );
  assert.notInclude(refusalText("bind_compute", { code: "stale_binding" }), "go on here");
  assert.notInclude(refusalText("bind_compute", { code: "stale_binding" }), "Stop here");
  const second = refusalText("create_compute", { ...refused, quota: full }, undefined, true);
  assert.match(second, /still works in its own sandbox/);
  assert.notInclude(second, "go on here");
  const withheld = refusalText("compute_write", { code: "denied", reason: "withheld" });
  assert.match(withheld, /T3 keeps files with names.*Use another name/);
});

it.effect(
  "a file-only link reads, searches and patches without a process, and denies shell aliases, credentials and escapes",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "compute-raw-"))),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const work = NodePath.join(root, "work");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(work);
        await NodeFSP.writeFile(NodePath.join(work, "marker"), "worker\n");
        await NodeFSP.writeFile(NodePath.join(work, "auth.json"), "private");
        await NodeFSP.writeFile(NodePath.join(root, "decoy"), "decoy");
        await NodeFSP.symlink(root, NodePath.join(work, "escape"));
      });
      const open = rawHost(true, () => {
        throw new Error("file-only grant reached a command runner");
      });
      const message: ComputeRawPeerRequest = {
        namespace: fingerprint(["owner"]),
        grantId,
        grantRevision: 1,
        expiresAtMs: 500_000,
        scope: { kind: "raw", target, operations: ["read", "write"], roots: [work] },
        request: {
          version: 1,
          operationId: operationId(),
          target: ref(target),
          context: {
            threadId: owner,
            bindingRevision: 0,
            policyRevision: 1,
            workspaceId: ComputeWorkspaceId.make("worker"),
            roots: [work],
          },
          command: { kind: "dispatch", operation: { kind: "read", path: "marker" } },
        },
      };
      const channel = yield* open("session", message);
      const result = yield* channel.request(message.request);
      assert.equal(result.kind === "content" && result.content, "worker\n");
      const search = yield* channel.request({
        ...message.request,
        command: { kind: "dispatch", operation: { kind: "search", query: "worker", path: "." } },
      });
      assert.equal(search.kind === "matches" && search.matches.length, 1);
      yield* channel.request({
        ...message.request,
        command: {
          kind: "dispatch",
          operation: {
            kind: "patch",
            cwd: ".",
            patch: "--- a/marker\n+++ b/marker\n@@ -1 +1 @@\n-worker\n+patched\n",
          },
        },
      });
      assert.equal(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(work, "marker"), "utf8")),
        "patched\n",
      );
      for (const path of ["../decoy", "escape/decoy", "auth.json", ".ssh/key", "/etc/passwd"]) {
        const error = yield* channel
          .request({
            ...message.request,
            command: { kind: "dispatch", operation: { kind: "read", path } },
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "denied");
      }
      for (const operation of commands) {
        const error = yield* channel
          .request({
            ...message.request,
            command: {
              kind: "dispatch",
              operation,
              jobId: ComputeJobId.make("job"),
              expiresAtMs: 400_000,
              resources: null,
            },
          })
          .pipe(Effect.flip);
        assert.equal(error.reason, "grant");
      }
    }).pipe(Effect.scoped),
);
