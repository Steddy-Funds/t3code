import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ThreadTitleGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { layerUnbound } from "../compute/ComputeService.testkit.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    ProviderTurnControlService.layer.pipe(
      Layer.provide(layerUnbound),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

/** Launches on one login. It serves the models in `serves` and publishes `report` when told to. */
const makeLimitedLogin = Effect.fnUntraced(function* (initial: ServerProvider["auth"]) {
  const instance = ProviderInstanceId.make("limited");
  const asked: string[] = [];
  const started: string[] = [];
  const shown: Array<readonly [model: string, until: number | null]> = [];
  const serves = new Set<string>();
  let auth = initial;
  let checkedAt = "1970-01-01T00:00:00.000Z";
  let usageLimits: ServerProvider["usageLimits"];
  const report = () =>
    ({
      instanceId: instance,
      driver: "claudeAgent",
      auth,
      checkedAt,
      ...(usageLimits && { usageLimits }),
    }) as ServerProvider;
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const provider = {
    instanceId: instance,
    driverKind: "claudeAgent",
    auth: { credentialBinding: { owner: "provider", key: "limited" } },
    snapshot: { getSnapshot: Effect.sync(report) },
    textGeneration: {
      generateThreadTitle: ({ modelSelection: { model } }: ThreadTitleGenerationInput) =>
        Effect.suspend(() => {
          asked.push(model);
          return serves.has(model) ? Effect.succeed({ title: "Hello" }) : Effect.fail("429");
        }),
    },
  } as unknown as ProviderInstance;
  const layer = DelegateLaunches.layer.pipe(
    Layer.provide(
      Layer.merge(
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
            ...empty,
            getInstance: () => Effect.succeed(provider),
          })),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(() => [report()]),
          streamChanges: Stream.fromQueue(changes),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      ),
    ),
  );
  const publish = Effect.fnUntraced(function* (usedPercent: number, resetsAt: string) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const window = {
      id: "five_hour",
      kind: "session",
      label: "5h",
      usedPercent,
      resetsAt,
    } as const;
    usageLimits = { checkedAt, windows: [window] };
    yield* Queue.offer(changes, [report()]);
    yield* TestClock.adjust(1);
  });
  const signIn = Effect.fnUntraced(function* (next: ServerProvider["auth"]) {
    auth = next;
    checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Queue.offer(changes, [report()]);
    yield* TestClock.adjust(1);
  });
  const refuse = Effect.fnUntraced(function* (model: string, resetAt: string, isDelegated = false) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const at = yield* DateTime.now;
    const failure = {
      class: "usage_limit",
      code: "api_error_429",
      message: "Request rejected (429)",
      retryable: true,
      resetAt,
    } as const;
    yield* launches.observe(
      instance,
      {
        id: TurnItemId.make("refusal"),
        providerThreadId,
        startedAt: at,
        updatedAt: at,
        status: "failed",
        failure,
      },
      { model, isDelegated, timedRetries: new Map() },
    );
  });
  /** The start of a sub-agent. One that is not accepted keeps the login in use. */
  const start = (model: string, id = model, isAccepted = true) =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const setLimitedUntil = (until: number | null) =>
        Effect.sync(() => void shown.push([model, until]));
      const slot = { capacity: 4, release: Effect.void, setLimitedUntil };
      const attempt = RunAttemptId.make(id);
      const { valid } = yield* launches.acquire(instance, threadId, attempt, slot, model);
      assert.isTrue(yield* valid);
      started.push(id);
      if (isAccepted) yield* launches.accepted(attempt);
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.forkScoped);
  /** A turn of a top-level thread that starts now and is answered. */
  const answer = Effect.fnUntraced(function* (model: string) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    yield* TestClock.adjust(1);
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const turn = { instanceId: instance, model, startedAt };
    yield* launches.finish(RunAttemptId.make("top-level"), true, turn);
    yield* TestClock.adjust("40 seconds");
  });
  return { layer, asked, started, shown, serves, publish, signIn, refuse, start, answer };
});

it.effect("a custom endpoint that refused is asked for each model before a start is risked", () =>
  Effect.gen(function* () {
    const login = yield* makeLimitedLogin({
      status: "authenticated",
      endpoint: "https://endpoint.test",
    });
    const { asked, started, shown, serves, publish, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const resetAt = "1970-01-01T04:00:00.000Z";
      // The endpoint passes on the full window of one account behind it.
      yield* publish(100, resetAt);
      yield* refuse("one", resetAt);
      yield* start("one");
      yield* start("two");
      yield* TestClock.adjust("59 seconds");
      assert.deepEqual(asked, []);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(asked, ["one", "two"]);
      // Refusals of other turns meanwhile put nothing off.
      yield* TestClock.adjust("100 seconds");
      yield* refuse("one", resetAt);
      yield* TestClock.adjust("19 seconds");
      assert.lengthOf(asked, 2);
      serves.add("one");
      yield* TestClock.adjust("1 second");
      assert.deepEqual(asked, ["one", "two", "one", "two"]);
      const shownForOne = shown.filter(([model]) => model === "one").map(([, until]) => until);
      assert.deepEqual(shownForOne.slice(0, 3), [60_001, 180_001, null]);
      // One model's answer says nothing about another, and its refusal later holds only itself.
      assert.deepEqual(started, ["one"]);
      yield* answer("one");
      assert.deepEqual(started, ["one"]);
      yield* refuse("one", resetAt);
      yield* answer("two");
      assert.deepEqual(started, ["one", "two"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a turn that began before the last refusal ends no hold, however late its answer", () =>
  Effect.gen(function* () {
    const login = yield* makeLimitedLogin({
      status: "authenticated",
      endpoint: "https://endpoint.test",
    });
    const { asked, started, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      yield* TestClock.adjust("5 seconds");
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one");
      yield* TestClock.adjust("5 seconds");
      yield* launches.finish(RunAttemptId.make("earlier"), true, {
        instanceId: ProviderInstanceId.make("limited"),
        model: "one",
        startedAt,
      });
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual([asked, started], [[], []]);
      yield* answer("one");
      assert.deepEqual([asked, started], [[], ["one"]]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a sub-agent refused after its release waits longer than the first time", () =>
  Effect.gen(function* () {
    const login = yield* makeLimitedLogin({
      status: "authenticated",
      endpoint: "https://endpoint.test",
    });
    const { asked, started, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const resetAt = "1970-01-01T04:00:00.000Z";
      yield* refuse("one", resetAt);
      yield* start("one", "first");
      yield* answer("one");
      assert.deepEqual(started, ["first"]);
      yield* refuse("one", resetAt, true);
      yield* start("one", "second");
      yield* answer("one");
      yield* answer("one");
      assert.deepEqual([asked, started], [[], ["first"]]);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(asked, ["one"]);
      yield* answer("one");
      assert.deepEqual(started, ["first", "second"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("what a custom endpoint answered releases nothing on the API key that replaced it", () =>
  Effect.gen(function* () {
    const login = yield* makeLimitedLogin({
      status: "authenticated",
      endpoint: "https://endpoint.test",
    });
    const { started, signIn, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one", "first", false);
      yield* answer("one");
      yield* signIn({ status: "authenticated", type: "apiKey" });
      yield* answer("one");
      yield* refuse("one", "1970-01-01T09:00:00.000Z");
      yield* start("one", "second");
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(started, ["first"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a window that the provider reports as full holds although a turn is answered", () =>
  Effect.gen(function* () {
    const login = yield* makeLimitedLogin({
      status: "authenticated",
      type: "max",
      email: "person@example.test",
    });
    const { started, publish, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      // The report comes first, the refusal just after it.
      yield* publish(100, "1970-01-01T04:00:00.000Z");
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one");
      yield* answer("one");
      yield* refuse("one", "1970-01-03T00:00:00.000Z");
      yield* answer("one");
      assert.deepEqual(started, []);
      yield* publish(20, "1970-01-01T04:00:00.000Z");
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(started, ["one"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

const claimedEffectAt = (
  now: DateTime.Utc,
): Omit<EffectOutbox.OrchestrationEffectV2, "id" | "request"> => {
  const timestamp = DateTime.formatIso(now);
  return {
    commandId: CommandId.make("command:effect-worker-cleanup"),
    threadId,
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
};

it.effect("releases a deleted thread's machine claims, and replays that after process loss", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const released = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({ decorateThreads: (threads) => threads }).pipe(
      Layer.provide(
        Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
          ...ResourceCleanupService.ResourceCleanupService.defaultValue(),
          cleanupMachineClaims: (deleted) =>
            Ref.update(released, (existing) => [...existing, deleted]),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(
        {
          ...claimedEffectAt(now),
          id: "effect:delete:machine-claims.cleanup",
          request: { type: "machine-claims.cleanup" },
        },
        { willRetry: false },
      );
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(released), [threadId]);
    assert.include(
      EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS,
      "machine-claims.cleanup",
    );
  }),
);

it.effect(
  "load pause cleanup unpauses its containers before it sends the continuation, fails a failed unpause for a retry, and replays after process loss",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const unpauseFails = yield* Ref.make(false);
      const layer = makeExecutorLayer({
        decorateThreads: (threads) => ({
          ...threads,
          dispatch: (command) =>
            Ref.update(dispatched, (existing) => [...existing, command]).pipe(
              Effect.andThen(Ref.update(events, (existing) => [...existing, "dispatch"])),
              Effect.as({ sequence: 1, storedEvents: [] }),
            ),
        }),
      }).pipe(
        Layer.provide(
          Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
            ...ResourceCleanupService.ResourceCleanupService.defaultValue(),
            unpauseLoadPausedContainers: (containers) =>
              Ref.update(events, (existing) => [
                ...existing,
                `unpause:${containers.map(({ id }) => id).join(",")}`,
              ]).pipe(
                Effect.andThen(Ref.get(unpauseFails)),
                Effect.flatMap((fails) =>
                  fails
                    ? Effect.fail(
                        new ResourceCleanupService.ResourceCleanupError({
                          operation: "load-pause-containers",
                          cause: "still paused",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        ),
      );
      const loadPause = {
        runId,
        episodeId: "episode:1",
        pausedAt: DateTime.formatIso(now),
        reason: { rule: "loadPerCore", value: 4, threshold: 3, shareOfLoad: 0.8 },
        containersPaused: [{ id: "container:busy" }],
      };
      const cleanup = (continueRun: boolean) =>
        EffectOutbox.loadPauseCleanupEffect({
          commandId: CommandId.make(`command:resume:${continueRun}`),
          threadId,
          loadPause,
          continueRun,
        })!;
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        for (const continueRun of [true, false]) {
          const { id, commandId, request } = cleanup(continueRun);
          yield* executor.execute(
            { ...claimedEffectAt(now), id, commandId, request },
            { willRetry: false },
          );
        }
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* Ref.get(events), [
        "unpause:container:busy",
        "dispatch",
        "unpause:container:busy",
      ]);
      // A deterministic id, so a replayed cleanup cannot send a second continuation.
      assert.deepEqual(yield* Ref.get(dispatched), [
        {
          type: "message.dispatch",
          commandId: `load-pause-continue:${threadId}:episode:1`,
          messageId: `load-pause-continue:${threadId}:episode:1`,
          threadId,
          loadPauseContinuationOfRunId: runId,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        },
      ]);

      // A container left paused fails the attempt so the outbox retries it; the continuation
      // waits for the last attempt, which sends it regardless.
      yield* Ref.set(unpauseFails, true);
      yield* Ref.set(events, []);
      const failed = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        const { id, commandId, request } = cleanup(true);
        return yield* Effect.forEach([true, false], (willRetry) =>
          Effect.result(
            executor.execute({ ...claimedEffectAt(now), id, commandId, request }, { willRetry }),
          ),
        );
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        failed.map((attempt) => attempt._tag),
        ["Failure", "Failure"],
      );
      assert.deepEqual(yield* Ref.get(events), [
        "unpause:container:busy",
        "unpause:container:busy",
        "dispatch",
      ]);
      assert.isNull(
        EffectOutbox.loadPauseCleanupEffect({
          commandId: CommandId.make("command:resume:empty"),
          threadId,
          loadPause: { ...loadPause, containersPaused: [] },
          continueRun: false,
        }),
      );
      assert.include(
        EffectOutbox.REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS,
        "load-pause.cleanup",
      );
    }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
