import { describe, expect, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  type AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  AuthStandardClientScopes,
  ComputeBinding,
  ComputeFailure,
  type ComputeInventory,
  ComputeProviderInstanceId,
  type ComputeStartProblem,
  EnvironmentId,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { threadInSandbox } from "../worktreeSetup.ts";
import {
  awaitBound,
  computeActions,
  computeConnectionNote,
  computeCostMicros,
  computeErrorCopy,
  computeLeaseSeconds,
  computeRequestError,
  computeSandboxRow,
  computeStateLabel,
  computeTimeLeft,
  computeUnsavedOf,
  createComputeEnvironmentAtoms,
  createComputeRequestIds,
  createThreadSandboxAtoms,
  formatMicros,
} from "./compute.ts";
import { computeCapUsedUp, computeLentLabel } from "./computeProviders.ts";
import { createSandboxFleetAtom, fleetUnsavedNote } from "./computeFleet.ts";
import { computeAmount, computeAmountReading } from "./computeProviders.ts";
import { revisionedQuery } from "./revisionedQuery.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const failed = (code: ComputeFailure["code"], reason?: ComputeFailure["reason"]) =>
  Exit.fail(new ComputeFailure({ code, ...(reason ? { reason } : {}) }));

describe("createComputeRequestIds", () => {
  it.each([
    ["the server does not know the outcome", failed("outcome_unknown"), "id-1"],
    ["the first attempt still runs", failed("busy", "idempotency"), "id-1"],
    ["the attempt died without an answer", Exit.failCause(Cause.interrupt()), "id-1"],
    ["the server refused it", failed("no_capacity"), "id-2"],
    ["it worked", Exit.void, "id-2"],
  ])("sends the same input again with the right id when %s", (_name, exit, expected) => {
    let next = 0;
    const ids = createComputeRequestIds(() => `id-${++next}`);
    ids.settled("lease a", (ids.idFor("lease a"), exit));
    expect(ids.idFor("lease a")).toBe(expected);
    expect(ids.idFor("lease b")).not.toBe(expected);
  });

  it("takes a cut-off order asked for again after another one as a new request", () => {
    let next = 0;
    const ids = createComputeRequestIds(() => `id-${++next}`);
    const send = (order: string, exit: Exit.Exit<void, unknown>) => {
      const id = ids.idFor(order);
      ids.settled(order, exit, "orders");
      return id;
    };
    expect(send("a, b", Exit.failCause(Cause.interrupt()))).toBe("id-1");
    expect(send("b, a", Exit.void)).toBe("id-2");
    expect(send("a, b", Exit.void)).toBe("id-3");
  });
});

const binding = Schema.decodeSync(ComputeBinding)({
  threadId: "thread",
  revision: 1,
  state: "bound",
  target: { targetId: "sandbox", generation: 1 },
  provider: "sbx",
  environmentId: "env",
  workspaceId: "workspace",
  roots: ["/work"],
  policyRevision: 1,
  snapshotDigest: null,
  skillDigest: null,
});
const snapshotDigest = "a".repeat(64);

it.each([
  ["bound without a snapshot", {}, ["unbind", "capture", "move"]],
  ["bound with a snapshot", { snapshotDigest }, ["unbind", "capture", "move", "replace"]],
  ["blocked with a snapshot", { state: "blocked", snapshotDigest }, ["unbind", "replace"]],
  ["still moving", { state: "replacing", snapshotDigest }, ["unbind"]],
] as const)("offers what the server accepts for a binding %s", (_name, patch, actions) => {
  expect([...computeActions({ ...binding, ...patch }, "ready")]).toEqual(actions);
});

it("says an ended sandbox ended, what is saved, and what the next message does", () => {
  const stopped = { ...binding, snapshotDigest };
  expect([...computeActions(stopped, "stopped")]).toEqual(["unbind", "replace"]);
  expect(computeStateLabel(stopped, "stopped", mSource)).toBe("Ended");
  const detail = (status: Omit<Parameters<typeof computeConnectionNote>[1], "connection">) =>
    computeConnectionNote(
      stopped,
      { connection: "stopped", ...status },
      () => "Dec 22, 3:10 AM",
      mSource,
    )?.detail;
  const cleared = { ...stopped, emptiedAtMs: 2 };
  expect(computeStateLabel(cleared, "stopped", mSource)).toBe("Cleared");
  const status = { connection: "stopped", continues: true } as const;
  expect(computeConnectionNote(cleared, status, String, mSource)?.detail).toBe(
    "Its files are saved, and your next message goes on from them.",
  );
  const lost = { savedAtMs: 1, changedSinceSave: true } as const;
  expect(detail({ savedAtMs: 1 })).toBe("Its files are saved.");
  expect(detail(lost)).toBe("Its files are saved up to Dec 22, 3:10 AM. Later changes are lost.");
  expect(detail({ changedSinceSave: true })).toBe("None of its files were saved.");
  const files = ["a", "b", "c", "d", "e", "f"].map(
    (path) => ({ root: 0, path, reason: "size", sizeBytes: 48 * 1024 ** 2 }) as const,
  );
  expect(detail({ ...lost, leftOut: { count: 106, files } })).toBe(
    "Its files are saved up to Dec 22, 3:10 AM. Lost: a (48 MB), b (48 MB), c (48 MB), d (48 MB), e (48 MB) and 101 more",
  );
  expect(detail({ savedAtMs: 1, continues: true })).toBe("Your next message starts a new one.");
  expect(detail({ ...lost, continues: true })).toBe(
    "Your next message starts a new one with the files of Dec 22, 3:10 AM.",
  );
  expect(detail({ changedSinceSave: true, continues: true })).toContain(
    "None of its files were saved.",
  );
  expect(detail({ ...lost, cannotContinue: { reason: "no_room" } })).toContain(
    "tries to make some",
  );
});

it("says above the composer what the next message does, and nothing while the sandbox works", () => {
  const row = (
    status: Parameters<typeof computeSandboxRow>[1],
    state: ComputeBinding["state"] = "bound",
  ) => computeSandboxRow({ state }, status, () => "14:20", mSource);
  const ended = { connection: "stopped", savedAtMs: 1 } as const;
  const lost = { ...ended, changedSinceSave: true } as const;
  expect(row({ connection: "ready" })).toBeNull();
  expect(row({ connection: "connecting" })).toBeNull();
  expect(row(ended, "replacing")).toBeNull();
  expect(row({ connection: "unreachable" })).toBe("The sandbox doesn’t answer");
  expect(row({ connection: "unreachable", continuesIfSilent: true })).toContain(
    "goes on in another one if it stays silent",
  );
  expect(row({ connection: "unreachable", continuesIfSilent: true, againIfSilent: true })).toBe(
    "The sandbox doesn’t answer",
  );
  const silent = { reason: "gone", silentSinceMs: 1 } as const;
  expect(row({ ...lost, ended: silent, continues: true })).toBe(
    "The sandbox stopped answering · your next message starts a new one with the files of 14:20",
  );
  const full = { reason: "no_starts" } as const;
  expect(row({ ...lost, cannotContinue: full })).toContain("are lost");
  expect(row({ ...lost, ended: silent, cannotContinue: full })).not.toContain("lost");
  expect(row({ ...ended, continues: true })).toBe(
    "Sandbox ended · your next message starts a new one",
  );
  expect(row({ ...lost, continues: true })).toBe(
    "Sandbox ended · your next message starts a new one with the files of 14:20",
  );
  expect(row({ connection: "stopped", changedSinceSave: true, continues: true })).toContain(
    "without its changes",
  );
  expect(row({ ...lost, continues: true, cannotContinue: { reason: "spending_cap" } })).toBe(
    "Sandbox ended · spending limit reached · changes after 14:20 are lost",
  );
  expect(row({ ...ended, cannotContinue: { reason: "spending_cap" } })).toBe(
    "Sandbox ended · spending limit reached",
  );
  expect(row(lost, "blocked")).toBe("Sandbox ended · its files are saved up to 14:20");
});

it("says earlier that a sandbox in use ends, and why, when it can't get more time", () => {
  const minutes = 60_000;
  const left = (min: number, reason?: ComputeStartProblem["reason"], machine?: string) =>
    computeTimeLeft(
      {
        connection: "ready",
        expiresAtMs: min * minutes,
        ...(reason && { cannotExtend: { reason, ...(machine && { machine }) } }),
      },
      0,
      mSource,
    );
  expect(left(50)).toEqual({ label: "50 min left", soon: false, reason: null });
  expect(left(50, "spending_cap")).toEqual({
    label: "50 min left",
    soon: true,
    reason: "It can’t run longer because the spending limit is reached.",
  });
  expect(left(90, "other")?.soon).toBe(false);
  // The limits of this machine don't count for what another one lends.
  expect(left(50, "time_limit", "Workshop")?.reason).toBe(
    "It reaches its time limit then. Raise the limit in the sandbox settings of Workshop, and it runs on.",
  );
});

it("never calls a sandbox ready from its binding alone", () => {
  expect(computeStateLabel(binding, undefined, mSource)).toBe("Checking");
  expect(computeStateLabel(binding, "ready", mSource)).toBe("Ready");
});

const connect = Effect.fn(function* (
  environmentId: EnvironmentId,
  client: object,
  permissions: ReadonlyArray<AuthEnvironmentScope> = AuthAdministrativeClientScopes,
) {
  const supervisor = {
    target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "test" }),
    session: yield* SubscriptionRef.make(Option.some({ client })),
    state: yield* SubscriptionRef.make({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
  } as unknown as EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      followStream: (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisor),
    } as EnvironmentRegistry["Service"]),
  );
  const signedIn = { authenticated: true, permissions } as unknown as AuthSessionState;
  const session = vi
    .spyOn(createEnvironmentSessionAtoms(runtime), "sessionStateAtom")
    .mockReturnValue(Atom.make(AsyncResult.success(signedIn)));
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      registry.dispose();
      session.mockRestore();
    }),
  );
  const compute = createComputeEnvironmentAtoms(runtime, { newId: () => "request" });
  return { compute, registry, session: supervisor.session };
});

it.effect("shows a setting this client changed without waiting for the next inventory", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env");
    let enabled = false;
    const client = {
      // Like the server: the current state on subscribing, then nothing until a timer fires.
      [WS_METHODS.computeSubscribeInventory]: () =>
        Stream.sync(() => ({ enabled })).pipe(Stream.concat(Stream.never)),
      [WS_METHODS.computeConfigureAdapter]: () =>
        Effect.sync(() => {
          enabled = true;
        }),
    };
    const { compute, registry } = yield* connect(environmentId, client);
    const inventory = compute.inventory(environmentId);
    registry.mount(inventory);
    const shown = (expected: boolean) =>
      AtomRegistry.toStream(registry, inventory).pipe(
        Stream.map((result) => AsyncResult.getOrElse(result, () => null)),
        Stream.filter(
          (value) => value !== null && "enabled" in value && value.enabled === expected,
        ),
        Stream.runHead,
      );
    yield* shown(false);
    yield* compute.configureAdapter.run(registry, {
      environmentId,
      input: {
        expectedRevision: 0,
        environmentId,
        provider: "sbx",
        instanceId: ComputeProviderInstanceId.make("sbx"),
        enabled: true,
      },
    });
    yield* shown(true);
  }),
);

it.effect.each([
  { who: "an administrator", scopes: AuthAdministrativeClientScopes, asked: ["inventory"] },
  { who: "anyone who operates threads", scopes: AuthStandardClientScopes, asked: ["rows"] },
  { who: "a guest", scopes: [AuthOrchestrationReadScope], asked: [] },
])("asks for the sandboxes only what $who may read", ({ scopes, asked }) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env");
    const calls: string[] = [];
    const answer = (name: string) => () =>
      Stream.sync(() => calls.push(name)).pipe(Stream.concat(Stream.never));
    const { compute, registry } = yield* connect(
      environmentId,
      {
        [WS_METHODS.computeSubscribeInventory]: answer("inventory"),
        [WS_METHODS.computeSubscribeSandboxes]: answer("rows"),
      },
      scopes,
    );
    const all = createThreadSandboxAtoms({
      compute,
      config: () =>
        Atom.make({ environment: { capabilities: { computeV1: true, computeSandboxRows: true } } }),
      runs: () => Atom.make([]),
      registry,
    }).allAtom(environmentId);
    registry.mount(all);
    yield* AtomRegistry.toStream(registry, all).pipe(
      Stream.takeUntil((result) => asked.length === 0 || AsyncResult.isSuccess(result)),
      Stream.runDrain,
    );
    expect(calls).toEqual(asked);
  }),
);

it.effect.each([
  { now: "has left its sandbox", bound: null, sent: ["request", "request"], ends: "returned" },
  { now: "is still in its sandbox", bound: binding, sent: ["request"], ends: "outcome_unknown" },
])("sends a return again after a lost line only if the thread $now", ({ bound, sent, ends }) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env");
    const threadId = ThreadId.make("thread");
    const requests: string[] = [];
    const lost = new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({ message: "lost", cause: "lost" }),
    });
    const client = {
      [WS_METHODS.computeBinding]: () => Effect.succeed({ threadId, revision: 2, binding: bound }),
      [WS_METHODS.computeReturn]: (input: { readonly clientRequestId: string }) =>
        Effect.suspend(() => {
          requests.push(input.clientRequestId);
          if (requests.length > 1) return Effect.succeed({ kind: "returned" });
          const next = Option.some({ client }) as never;
          return SubscriptionRef.set(session, next).pipe(Effect.andThen(Effect.fail(lost)));
        }),
    };
    const { compute, registry, session } = yield* connect(environmentId, client);
    const input = { threadId, bindingRevision: binding.revision, changes: true };
    const ended = yield* compute.returnToMachine.run(registry, { environmentId, input }).pipe(
      Effect.map(({ kind }): string => kind),
      Effect.catchTags({ ComputeFailure: ({ code }) => Effect.succeed(code) }),
    );
    expect(ended).toBe(ends);
    expect(requests).toEqual(sent);
  }),
);

it.effect("asks again whether a thread is in a sandbox after a failed read", () =>
  Effect.gen(function* () {
    let reads = 0;
    const environmentId = EnvironmentId.make("env");
    const { compute, registry } = yield* connect(environmentId, {
      [WS_METHODS.computeBinding]: () =>
        ++reads === 1
          ? Effect.fail(new ComputeFailure({ code: "unavailable", reason: "storage" }))
          : Effect.succeed({ threadId: "thread", revision: 0, binding: null }),
    });
    const status = compute.binding({ environmentId, input: { threadId: ThreadId.make("thread") } });
    registry.mount(status);
    yield* Effect.exit(AtomRegistry.getResult(registry, status, { suspendOnWaiting: true }));
    expect(AsyncResult.isFailure(registry.get(status))).toBe(true);
    expect(yield* Effect.promise(() => awaitBound(registry, status))).toBe(false);
  }),
);

it.effect("knows a started thread's sandbox from its first moment, and that it returned", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env");
    const threadId = ThreadId.make("thread");
    let answer: { revision: number; binding: typeof binding | null } = {
      revision: 0,
      binding: null,
    };
    const { compute, registry } = yield* connect(environmentId, {
      [WS_METHODS.computeBinding]: () => Effect.sync(() => ({ threadId, ...answer })),
    });
    const status = compute.binding({ environmentId, input: { threadId } });
    const run = { id: RunId.make("run"), place: "sandbox", startedAt: null } as const;
    type Run = Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "place">;
    const runs = Atom.make<ReadonlyArray<Run>>([{ ...run, status: "preparing" }]);
    const sandboxed = createThreadSandboxAtoms({
      compute,
      config: () => Atom.make({ environment: { capabilities: { computeV1: true } } }),
      runs: () => runs,
      registry,
    }).openSandboxedAtom({ environmentId, threadId });
    registry.mount(sandboxed);
    const read = AtomRegistry.getResult(registry, status, { suspendOnWaiting: true });
    expect(registry.get(sandboxed)).toBe(true);
    expect(threadInSandbox(null, [{ ...run, status: "completed" }])).toBe(false);
    expect((yield* read).binding).toBeNull();
    expect(registry.get(sandboxed)).toBe(true);

    registry.set(runs, [{ ...run, status: "failed" }]);
    yield* read;
    expect(registry.get(sandboxed)).toBe(true);
    const { place: _, ...onMachine } = { ...run, status: "preparing" as const };
    registry.set(runs, [onMachine]);
    yield* read;
    expect(registry.get(sandboxed)).toBe(false);

    registry.set(runs, [{ ...run, status: "preparing" }]);
    yield* read;
    answer = { revision: 1, binding };
    registry.set(runs, [{ ...run, status: "starting" }]);
    expect((yield* read).binding).not.toBeNull();
    answer = { revision: 2, binding: null };
    registry.set(runs, [{ ...run, status: "failed" }]);
    yield* read;
    expect(registry.get(sandboxed)).toBe(false);
  }),
);

it.effect("reads changes again after the read that runs, and keeps what did not change", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("env");
    const sandbox = { threadId: ThreadId.make("thread"), bindingRevision: 1 };
    const found = {
      files: [{ path: "a.md", change: "added", additions: 1, deletions: 0 }],
      patch: "a patch",
      truncated: false,
      withheld: 0,
      digest: "a".repeat(64),
    };
    const asked: Array<string | undefined> = [];
    const [first, second, answered] = [
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
    ];
    const { compute, registry } = yield* connect(environmentId, {
      [WS_METHODS.computeChanges]: ({ known }: { readonly known?: string }) =>
        Effect.gen(function* () {
          asked.push(known);
          yield* Deferred.succeed(asked.length === 1 ? first : second, undefined);
          yield* Deferred.await(answered);
          return known ? { ...found, files: [], patch: "", unchanged: true, savedAtMs: 5 } : found;
        }),
      [WS_METHODS.computeFiles]: ({ path }: { readonly path: string }) =>
        Effect.succeed({
          entries: path === "" ? [{ name: "src", kind: "directory" }] : [],
          truncated: false,
          ...(path !== "" && { savedAtMs: 7 }),
        }),
    });
    const query = compute.changes({ environmentId, input: sandbox });
    const under = (revision: string) => revisionedQuery(query, revision, { queued: true });
    registry.mount(under("1"));
    yield* Deferred.await(first);
    registry.mount(under("2"));
    registry.mount(under("3"));
    yield* Effect.promise(() => Promise.resolve());
    expect(asked).toEqual([undefined]);
    yield* Deferred.succeed(answered, undefined);
    yield* Deferred.await(second);
    const shown = yield* AtomRegistry.toStreamResult(registry, under("3")).pipe(
      Stream.filter(({ savedAtMs }) => savedAtMs !== undefined),
      Stream.runHead,
    );
    expect(shown).toEqual(Option.some({ ...found, savedAtMs: 5 }));
    expect(asked).toEqual([undefined, found.digest]);

    // One folder of the tree comes from the last save, so the tree is only as new as that.
    const tree = compute.folders(environmentId, sandbox, ["src"], "1");
    registry.mount(tree);
    yield* AtomRegistry.toStream(registry, tree).pipe(
      Stream.takeUntil(({ loading }) => loading.size === 0),
      Stream.runDrain,
    );
    expect(registry.get(tree).top?.savedAtMs).toBe(7);
  }),
);

it.effect(
  "searches a sandbox's files one text at a time, and leaves an old server to the machine",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env");
      const threadId = ThreadId.make("thread");
      const asked: string[] = [];
      const answers = new Map(
        yield* Effect.forEach(["a", "abc", "old"], (query) =>
          Effect.map(Deferred.make<void>(), (answer) => [query, answer] as const),
        ),
      );
      const { compute, registry } = yield* connect(environmentId, {
        [WS_METHODS.computeBinding]: () => Effect.succeed({ threadId, revision: 1, binding }),
        [WS_METHODS.computeSearchFiles]: ({ query }: { readonly query: string }) =>
          Effect.gen(function* () {
            asked.push(query);
            yield* Deferred.await(answers.get(query)!);
            if (query === "old")
              return yield* new ComputeFailure({ code: "unsupported_surface", reason: "protocol" });
            return { entries: [{ path: `${query}.md`, kind: "file" }], truncated: false };
          }),
      });
      const search = createThreadSandboxAtoms({
        compute,
        config: () => Atom.make({ environment: { capabilities: { computeV1: true } } }),
        runs: () => Atom.make([]),
        registry,
      }).fileSearchAtom({ environmentId, threadId }, 20);
      registry.mount(search);
      const until = (done: (query: string | null | undefined) => boolean) =>
        AtomRegistry.toStream(registry, search).pipe(
          Stream.takeUntil((found) => done(found?.query)),
          Stream.runDrain,
        );
      const answer = (query: string) => Deferred.succeed(answers.get(query)!, undefined);
      yield* until((query) => query === null);
      for (const text of ["a", "ab", "abc"]) registry.set(search, text);
      yield* answer("a");
      yield* until((query) => query === "a");
      yield* answer("abc");
      yield* until((query) => query === "abc");
      expect(asked).toEqual(["a", "abc"]);
      registry.set(search, "old");
      expect(registry.get(search)?.entries).toEqual([{ path: "abc.md", kind: "file" }]);
      yield* answer("old");
      yield* until((query) => query === undefined);
    }),
);

it("never shows a small price as free, and rounds a stay up as the server charges it", () => {
  expect(formatMicros(400)).toContain("0.0004");
  expect(formatMicros(0)).toContain("0.00");
  expect(computeCostMicros(1_000_000, 1)).toBe(278);
});

it("calls a limit used up once no sandbox with a price fits, as the server reserves it whole", () => {
  const prices = [{ hourlyMicros: 0 }, { hourlyMicros: 50_000 }, { hourlyMicros: 100_000 }];
  const day = 24 * 60 * 60;
  expect(computeCapUsedUp(200_000, prices, day)).toBe(false);
  expect(computeCapUsedUp(199_999, prices, day)).toBe(true);
  expect(computeCapUsedUp(0, [{ hourlyMicros: 0 }], day)).toBe(false);
});

it("shows the span of what a linked machine lends, not only that one of it is free", () => {
  const lent = (...prices: number[]) => ({
    link: "link",
    allowed: true,
    providers: prices.map((hourlyMicros) => ({
      provider: "boat" as const,
      name: "Boat",
      enabled: true,
      state: "ready" as const,
      hourlyMicros,
      room: 1,
      idle: false,
    })),
  });
  expect(computeLentLabel(lent(0, 70_000), "Studio", mSource)).toBe(
    "Boat, Boat · Free to $0.070 an hour, paid by Studio",
  );
  expect(computeLentLabel(lent(50_000, 100_000), "Studio", mSource)).toBe(
    "Boat, Boat · $0.050 to $0.10 an hour, paid by Studio",
  );
  expect(computeLentLabel(lent(0), "Studio", mSource)).toBe("Boat · Free");
});

it("reserves a sandbox until it stops, also when the server answers late", () => {
  const minute = 60_000;
  const expiresAtMs = 42 * minute;
  const cost = {
    kind: "metered" as const,
    rateRevision: 1,
    hourlyMicros: 500_000,
    validUntilMs: expiresAtMs,
  };
  const sandbox = { expiresAtMs, cost, provider: "boat" };
  const { max, untilStop } = computeLeaseSeconds(sandbox, undefined, 0);
  expect(max).toBe(untilStop);
  expect(15_000 + max * 1000).toBeLessThanOrEqual(expiresAtMs);
  expect(max * 1000).toBeGreaterThan(expiresAtMs - minute / 2);
});

it("explains a sandbox reason under a service's own error, and leaves other errors alone", () => {
  class TerminalComputeError extends Schema.TaggedError<TerminalComputeError>()(
    "TerminalComputeError",
    { threadId: Schema.String, code: Schema.String, reason: Schema.optionalKey(Schema.String) },
  ) {}
  expect(
    computeErrorCopy(
      new TerminalComputeError({ threadId: "t", code: "denied", reason: "generation" }),
      mSource,
    ),
  ).toBe("That sandbox no longer exists.");
  expect(computeErrorCopy(new ComputeFailure({ code: "not_found" }), mSource)).toBe(
    "That no longer exists.",
  );
  expect(computeErrorCopy({ _tag: "ProjectError", code: "not_found" }, mSource)).toBeNull();
});

it("says that a request the connection cut off may have worked, and what to do", () => {
  expect(
    computeRequestError(AsyncResult.failure(Cause.interrupt()), mSource, () => "Try another key."),
  ).toBe(
    "The connection dropped before this finished, so it may have worked. Once you’re connected again, check whether it did before you try again.",
  );
});

it.each([
  ["1,000", "en", 1000, "Read as 1000, not 1"],
  ["1.000", "en", 1, "Read as 1, not 1000"],
  ["1.000", "de", 1000, "Read as 1000, not 1"],
  ["1,250", "de", 1.25, "Read as 1,25, not 1250"],
  ["10,50", "en", 10.5, null],
  ["0.125", "de", 0.125, null],
  ["1.000,50", "en", 1000.5, null],
  ["1,000,000", "de", 1_000_000, null],
  ["1 000", "fr", 1000, null],
  ["1,00,0", "en", null, null],
  ["ten", "en", null, null],
])(
  "reads the amount %s in %s, and says so where it has two readings",
  (text, locale, value, said) => {
    const micros = computeAmount(text, locale, 1_000_000);
    expect(micros === null ? null : micros / 1_000_000).toBe(value);
    expect(computeAmountReading(text, locale, mSource)).toBe(said);
  },
);

it("offers to stop a sandbox without saving when only a linked machine can save it", () => {
  const refused = new ComputeFailure({
    code: "approval_required",
    reason: "unsaved",
    unsaved: [],
    linked: [{ machine: "Laptop", name: "sandbox" }],
  });
  const unsaved = computeUnsavedOf(refused);
  expect(unsaved).toEqual({ threads: [], machine: "Laptop" });
  expect(unsaved && fleetUnsavedNote(unsaved, mSource)).toContain("only Laptop can save it");
  expect(computeUnsavedOf(new ComputeFailure({ code: "busy" }))).toBeNull();
});

it("shows a sandbox at a linked machine's provider once, from the server that can save it", () => {
  const [borrower, lender] = [EnvironmentId.make("laptop"), EnvironmentId.make("workshop")];
  const row = (more: object) =>
    AsyncResult.success({
      observedAtMs: 5_000,
      items: [
        {
          target: {
            targetId: "sandbox",
            environmentId: lender,
            provider: "sbx",
            name: "sandbox",
            status: "running",
            lastPingAtMs: 5_000,
            sample: null,
          },
          holds: [],
          threadIds: [],
          activeJobs: 0,
          ...more,
        },
      ],
      adapters: [],
      budget: null,
    } as unknown as ComputeInventory);
  const registry = AtomRegistry.make();
  try {
    const away = Atom.make(false);
    const listed = {
      [borrower]: Atom.make(row({ threadIds: ["thread"] })),
      [lender]: Atom.make(row({ usedBy: "Laptop" })),
    };
    const fleet = createSandboxFleetAtom({
      serversAtom: Atom.make([
        { environmentId: borrower, label: "Laptop" },
        { environmentId: lender, label: "Workshop" },
      ]),
      unreachable: (id) => (id === borrower ? away : Atom.make(false)),
      sandboxes: (id) => listed[id]!,
    });
    registry.mount(fleet);
    const shown = () =>
      registry.get(fleet).sandboxes.map(({ environmentId, state }) => [environmentId, state]);
    expect(shown()).toEqual([[borrower, "running"]]);
    expect(registry.get(fleet).sandboxes[0]?.stopAt).toBeUndefined();
    // Without administrator access there, the machine that pays stops it.
    const { budget: _, ...sandboxes } = row({ threadIds: ["thread"] }).value;
    registry.set(listed[borrower]!, AsyncResult.success(sandboxes as ComputeInventory));
    expect(shown()).toEqual([[borrower, "running"]]);
    expect(registry.get(fleet).sandboxes[0]?.stopAt?.environmentId).toBe(lender);
    registry.set(away, true);
    expect(shown()).toEqual([[lender, "running"]]);
  } finally {
    registry.dispose();
  }
});

it("counts on how long ago a sandbox was seen while its server can't be reached", () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const registry = AtomRegistry.make();
  try {
    const environmentId = EnvironmentId.make("env");
    // The server's clock is not this client's.
    const observedAtMs = 5_000;
    const inventory = {
      observedAtMs,
      items: [
        {
          target: {
            targetId: "sandbox",
            environmentId,
            provider: "sbx",
            name: "sandbox",
            status: "running",
            lastPingAtMs: observedAtMs - 2_000,
            sample: null,
          },
          holds: [],
          threadIds: [],
          activeJobs: 0,
          distinctThreads: 0,
        },
      ],
      adapters: [],
      budget: null,
    } as unknown as ComputeInventory;
    const unreachable = Atom.make(false);
    const received = Atom.make(AsyncResult.success(inventory));
    const fleet = createSandboxFleetAtom({
      serversAtom: Atom.make([{ environmentId, label: "Server" }]),
      unreachable: () => unreachable,
      sandboxes: () => received,
    });
    registry.mount(received);
    registry.mount(fleet);
    const shown = () => {
      const [sandbox] = registry.get(fleet).sandboxes;
      return [sandbox?.state, sandbox?.seenAgeMs, sandbox?.source.reading?.sampleAgeMs];
    };
    vi.advanceTimersByTime(45_000);
    expect(shown()).toEqual(["idle", 2_000, 0]);
    registry.set(unreachable, true);
    expect(shown()).toEqual(["silent", 47_000, 0]);
    vi.advanceTimersByTime(15_000);
    expect(shown()).toEqual(["silent", 62_000, 0]);
    vi.advanceTimersByTime(60_000);
    expect(shown()).toEqual(["silent", 122_000, 0]);
    registry.set(unreachable, false);
    expect(shown()).toEqual(["idle", 2_000, 0]);
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
});
