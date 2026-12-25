import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
} from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../src/persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../../src/preview/PreviewAgentActivity.ts";
import * as EffectWorker from "../../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as UsageLimitRecoveryWorker from "../../src/orchestration-v2/UsageLimitRecoveryWorker.ts";
import { GatewayKeyBudget, type RefusalCause } from "../../src/gatewayBudget/GatewayKeyBudget.ts";
import { ThreadBudgets } from "../../src/budget/ThreadBudgets.ts";
import * as BudgetPauseNotices from "../../src/gatewayBudget/BudgetPauseNotices.ts";
import * as GatewayKeys from "../../src/gatewayBudget/GatewayKeys.ts";
import * as ProjectionStore from "../../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../src/orchestration-v2/ProjectStore.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as LimitCauseReads from "../../src/gatewayBudget/LimitCauseReads.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ThreadTitleGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderInstanceRegistry from "../../src/provider/ProviderInstanceRegistry.ts";
import * as Redacted from "effect/Redacted";
import * as Scheduler from "../../src/scheduling/Scheduler.ts";
import * as ServerSettings from "../../src/serverSettings.ts";
import * as ProviderReplayHarness from "../ProviderReplayHarness.ts";
import * as Budgets from "./Budgets.ts";
import * as Calls from "./Calls.ts";
import { isRecord } from "./Match.ts";
import { makeProviderOps, type ProviderOps } from "./ProviderOps.ts";
import { describeStep, renderReport, StepFailed, type StepReport, StoryFailure } from "./Report.ts";
import { steerDeclined } from "./ProviderOps.ts";
import { anyProvider, call, emit, fail, type Step, type Steps, turnStarts } from "./Step.ts";
import * as StubAdapter from "./StubAdapter.ts";
import { type CommandContext, projectionOf } from "./ThreadCommands.ts";

/** Real time a step may take before the story fails with a report instead of hanging. */
const STEP_TIMEOUT = "5 seconds";
/**
 * Provider events reach the server through untracked stream fibers, so idle is only trusted
 * after this many scheduler turns pass with no new work.
 */
const QUIET_TURNS = 16;
const STORY_GATEWAY = "https://gateway.example";

export interface StoryOptions extends Pick<
  ProviderReplayHarness.ProviderReplayLayerOptions,
  | "threadGroupsEnabled"
  | "continueThreadsAfterServerUpdate"
  | "responseStreamingMode"
  | "wrapProjectionStore"
> {
  readonly name?: string;
  readonly defaultModel?: ModelSelection;
  readonly settings?: {
    readonly backgroundCompactionEnabled?: boolean;
    readonly autoResumeLimitedThreads?: boolean;
    readonly snoozeLimitedThreads?: boolean;
  };
  /** What the gateway says a refused call failed on. With it, `advance` also runs due recoveries. */
  readonly gatewayCause?: (instanceId: ProviderInstanceId) => RefusalCause;
  /** Threads can have a budget: `advance` also lets the server look at what is spent. */
  readonly budgets?: true;
  /** Instances that sign in to their provider itself, so T3 has no gateway key to ask with. */
  readonly withoutGateway?: ReadonlyArray<string>;
  readonly gatewayKeys?: {
    readonly areReadable?: () => boolean;
    readonly managingThreadId?: ThreadId;
    readonly standingThreadIds?: ReadonlyArray<ThreadId>;
  };
}

export interface StoryRunner<Key extends string> {
  (...steps: ReadonlyArray<Steps>): Effect.Effect<void, StoryFailure>;
  /** Operation tokens bound to one provider instance, e.g. `story.providers.claude.startTurn`. */
  readonly providers: { readonly [K in Key]: ProviderOps };
}

type StepOutcome =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Rejected"; readonly error: Orchestrator.OrchestratorV2Error };

const rejectionText = (error: Orchestrator.OrchestratorV2Error) =>
  "cause" in error && error.cause !== undefined
    ? `${error.message} (${String(error.cause)})`
    : error.message;

const run = Effect.fn("Story.run")(function* (
  {
    name,
    defaultModel,
    providers,
    settings,
    gatewayCause,
    budgets,
    withoutGateway = [],
    gatewayKeys,
    ...harnessOptions
  }: StoryOptions & {
    readonly providers: ReadonlyArray<readonly [string, StubAdapter.StoryProviderConfig]>;
  },
  input: ReadonlyArray<Steps>,
) {
  const storyName = name ?? "story";
  const steps: ReadonlyArray<Step> = input.flat();
  const quiescence = Quiescence.makeController();
  const calls = Calls.make(quiescence.tracker);
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const adapters = providers.map(([key, config]) =>
    StubAdapter.make({ key, config, calls, turns }),
  );
  const continuationKeys = providers.some(([, config]) => config.continuationKey !== undefined)
    ? Object.fromEntries(
        providers.flatMap(([key, config]) =>
          config.continuationKey === undefined ? [] : [[key, config.continuationKey]],
        ),
      )
    : undefined;

  const layerDatabase = SqlitePersistence.layerMemory;
  const causeNow = (instanceId: ProviderInstanceId) =>
    Effect.map(Clock.currentTimeMillis, (now): RefusalCause => {
      const cause = gatewayCause?.(instanceId) ?? { by: "unknown" };
      return cause.by === "keyBudget" && (cause.opensAt ?? Infinity) <= now
        ? { by: "unknown" }
        : cause;
    });
  const storyKey = Redacted.make("story-key");
  const gatewayUrlOf = (instanceId: ProviderInstanceId) => `https://${instanceId}.gateway.example`;
  const instanceBehindGateway = (instanceId: ProviderInstanceId) => {
    const driver = adapters.find((adapter) => adapter.instanceId === instanceId)?.driver;
    return {
      instanceId,
      driverKind: driver,
      auth: { credentialBinding: { owner: "provider", key: instanceId } },
      snapshot: {
        getSnapshot: Effect.succeed({
          instanceId,
          driver,
          auth: {
            status: "authenticated",
            type: "customEndpoint",
            endpoint: gatewayUrlOf(instanceId),
          },
          checkedAt: "1970-01-01T00:00:00.000Z",
          models: [],
        }),
      },
      textGeneration: {
        generateThreadTitle: ({ gatewayKey }: ThreadTitleGenerationInput) =>
          Effect.flatMap(causeNow(instanceId), (cause) =>
            (cause.by === "keyBudget" && gatewayKey === undefined) || cause.by === "usedUpLogins"
              ? Effect.fail(
                  new TextGenerationError({
                    operation: "generateThreadTitle",
                    detail: "Codex CLI command failed: ERROR: You've hit your usage limit.",
                  }),
                )
              : Effect.succeed({ title: "Hello" }),
          ),
      },
      ...(!withoutGateway.includes(instanceId) && {
        gatewayAccess: Effect.succeed({ url: gatewayUrlOf(instanceId), key: storyKey }),
      }),
    } as unknown as ProviderInstance;
  };
  const instancesBehindGateway = {
    getInstance: (instanceId: ProviderInstanceId) =>
      Effect.succeed(instanceBehindGateway(instanceId)),
    listInstances: Effect.succeed(
      adapters.map(({ instanceId }) => instanceBehindGateway(instanceId)),
    ),
  };
  const sweeps: Array<Effect.Effect<void>> = [];
  const layerScheduler = Layer.succeed(Scheduler.Scheduler, {
    register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
      Effect.map(Effect.context<R>(), (context) => {
        sweeps.push(work.pipe(Effect.provideContext(context), Effect.orDie));
      }),
  });
  const costs: Budgets.StoryBudgets["costs"] = [];
  const layerBudgets = Budgets.layers(layerDatabase, costs);
  const layerSweeps =
    gatewayCause === undefined
      ? Layer.empty
      : Layer.mergeAll(
          UsageLimitRecoveryWorker.layer,
          LimitCauseReads.layer,
          BudgetPauseNotices.layer,
        ).pipe(
          Layer.provide(layerScheduler),
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
              ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
              ServerSettings.layerTest(settings),
              Layer.effect(
                ProviderInstanceRegistry.ProviderInstanceRegistry,
                Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
                  ...empty,
                  ...instancesBehindGateway,
                })),
              ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
            ),
          ),
        );
  const instanceAt = (url: string) =>
    ProviderInstanceId.make(new URL(url).hostname.split(".")[0] ?? "");
  const layerGateway =
    gatewayCause === undefined
      ? Layer.empty
      : Layer.succeed(GatewayKeyBudget, {
          refusalOf: ({ url }) =>
            Effect.map(causeNow(instanceAt(url)), (cause) =>
              cause.by === "keyBudget" || cause.by === "usedUpLogins" ? cause : undefined,
            ),
          causeOf: ({ url }) => causeNow(instanceAt(url)),
        });
  const { areReadable = () => true, ...savedThreads } = gatewayKeys ?? {};
  const layerKeys =
    gatewayKeys === undefined
      ? Layer.empty
      : GatewayKeys.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                gatewayBudget: {
                  url: STORY_GATEWAY,
                  userKey: "made-up-user-key",
                  spareKey: "made-up-spare-key",
                  ...savedThreads,
                },
              }),
              Layer.succeed(SecretResolver.SecretResolver, {
                read: (references) => Effect.succeed(references.map(() => undefined)),
                invalidate: () => Effect.void,
                label: (provider) => Effect.succeed(provider),
              }),
              Layer.effect(
                ProviderInstanceRegistry.ProviderInstanceRegistry,
                Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
                  ...empty,
                  getInstance: () =>
                    Effect.succeed({
                      apiAddress: () =>
                        Effect.sync(() => (areReadable() ? STORY_GATEWAY : undefined)),
                    } as unknown as ProviderInstance),
                })),
              ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
              ProjectionStore.layer.pipe(
                Layer.provide(Layer.merge(layerDatabase, NodeCrypto.layer)),
              ),
            ),
          ),
        );
  const runtime = yield* Layer.build(
    Layer.merge(
      layerDatabase,
      Layer.provideMerge(
        Layer.merge(
          layerSweeps,
          budgets === undefined
            ? Layer.empty
            : layerBudgets.overTheOrchestrator.pipe(Layer.provide(layerScheduler)),
        ),
        ProviderReplayHarness.layerWithRegistry(
          { name: storyName },
          ProviderAdapterRegistry.layerFromAdapters(
            adapters,
            continuationKeys === undefined ? undefined : { continuationKeys },
          ),
          // Stories drive the effect worker one claim at a time instead of running its daemon.
          {
            ...harnessOptions,
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            ...(gatewayCause !== undefined && { providerInstances: instancesBehindGateway }),
            settings: {
              ...settings,
              providerInstances: Object.fromEntries(
                adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
              ),
            },
          },
        ),
      ),
    ).pipe(
      Layer.provide(layerGateway),
      Layer.provide(layerKeys),
      Layer.provide(budgets === undefined ? Layer.empty : layerBudgets.underTheOrchestrator),
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
    ),
  ).pipe(Effect.orDie);
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtime, EventSink.EventSinkV2);
  const worker = Context.get(runtime, EffectWorker.OrchestrationEffectWorkerV2);
  const recovery = Context.get(
    runtime,
    ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  );
  const sql = Context.get(runtime, SqlClient.SqlClient);
  const previewActivity = Context.get(runtime, PreviewAgentActivity.PreviewAgentActivity);

  const recorded: Array<OrchestrationV2StoredEvent> = [];
  let recordedSignal = Deferred.makeUnsafe<void>();
  yield* eventSink.stream({ afterSequence: 0 }).pipe(
    Stream.runForEach((stored) =>
      Effect.sync(() => {
        recorded.push(stored);
        Deferred.doneUnsafe(recordedSignal, Exit.void);
        recordedSignal = Deferred.makeUnsafe<void>();
      }),
    ),
    Effect.orDie,
    Effect.forkScoped,
  );
  const awaitRecorded = Effect.fn("Story.awaitRecorded")(function* (
    afterSequence: number,
    matches: (event: OrchestrationV2DomainEvent) => boolean,
  ) {
    while (!recorded.some((stored) => stored.sequence > afterSequence && matches(stored.event))) {
      yield* Deferred.await(recordedSignal);
    }
  });

  const aliases = new Map<string, ThreadId>();
  const resolve = (threadId: ThreadId) => aliases.get(threadId) ?? threadId;
  const touched = new Set<ThreadId>();
  let commandSeq = 0;
  let messageSeq = 0;
  const commandContext: CommandContext = {
    orchestrator,
    defaultModel: defaultModel ?? {
      instanceId: ProviderInstanceId.make(providers[0]?.[0] ?? "codex"),
      model: "test-model",
    },
    defaultProjectId: ProjectId.make(`project:${storyName}`),
    nextCommandId: (prefix) => CommandId.make(`${storyName}:${prefix}:${++commandSeq}`),
    nextMessageId: (prefix) => MessageId.make(`${storyName}:${prefix}:${++messageSeq}`),
  };

  const workers = yield* FiberSet.make<void, never>();
  // As the daemon does, so a provider's limit holds the starts that agents ask for.
  const launchSlot = { capacity: 8, release: Effect.void };
  let workerFailure: string | undefined;
  const startWorker = Effect.suspend(() => {
    const handoff = quiescence.tracker.enqueue();
    return FiberSet.run(
      workers,
      quiescence.tracker
        .busy(Effect.sync(handoff).pipe(Effect.andThen(worker.runOnce({ launchSlot }))))
        .pipe(
          Effect.provideService(Quiescence.Quiescence, quiescence.tracker),
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (!Cause.hasInterruptsOnly(cause)) workerFailure ??= String(Cause.squash(cause));
            }),
          ),
          Effect.ensuring(Effect.sync(handoff)),
        ),
    );
  });

  const claimable = Effect.gen(function* () {
    const next = yield* worker.nextClaimableAt().pipe(Effect.orDie);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return Option.isSome(next) && DateTime.toEpochMillis(next.value) <= now;
  });
  const quiet = Effect.gen(function* () {
    const before = yield* eventSink.latestSequence().pipe(Effect.orDie);
    for (let turn = 0; turn < QUIET_TURNS; turn += 1) {
      yield* Effect.yieldNow;
      if (!quiescence.isIdle()) return false;
    }
    const after = yield* eventSink.latestSequence().pipe(Effect.orDie);
    return before === after && !(yield* claimable);
  });
  /** Runs due outbox effects until each finished or parked on the provider and nothing is due. */
  const settle = Effect.gen(function* () {
    for (;;) {
      if (workerFailure !== undefined) {
        return yield* new StepFailed({ message: `an outbox effect failed: ${workerFailure}` });
      }
      if (yield* claimable) yield* startWorker;
      yield* quiescence.awaitIdle;
      if (workerFailure === undefined && (yield* quiet)) return;
    }
  });

  let lastOutcome: StepOutcome | undefined;
  let unasserted: { readonly step: number; readonly error: string } | undefined;

  const execute: (step: Step, index: number) => Effect.Effect<void, StepFailed> = Effect.fn(
    "Story.execute",
  )(function* (step, index) {
    if (unasserted !== undefined && step._tag !== "Rejected") {
      return yield* new StepFailed({
        message: `step ${unasserted.step} was rejected with ${unasserted.error}, which no step asserts`,
      });
    }
    switch (step._tag) {
      case "When": {
        for (const builder of step.commands) {
          const threadId = resolve(builder.threadId);
          touched.add(threadId);
          const command =
            builder.peerId === undefined
              ? yield* builder.build(commandContext, threadId)
              : yield* builder.build(commandContext, threadId, resolve(builder.peerId));
          const result = yield* orchestrator.dispatch(command).pipe(Effect.result);
          if (result._tag === "Success") {
            lastOutcome = { _tag: "Accepted" };
            const bound = builder.bindAlias?.(result.success.storedEvents);
            if (bound !== undefined) {
              aliases.set(bound.alias, bound.threadId);
              touched.add(bound.threadId);
            }
          } else {
            lastOutcome = { _tag: "Rejected", error: result.failure };
            unasserted = { step: index, error: rejectionText(result.failure) };
            break;
          }
        }
        return yield* settle;
      }
      case "Rejected": {
        if (lastOutcome?._tag !== "Rejected") {
          return yield* new StepFailed({
            message: "expected the last command to be rejected",
            expected: step.errorTag,
            actual: lastOutcome === undefined ? "no command sent" : "accepted",
          });
        }
        const { error } = lastOutcome;
        const text = rejectionText(error);
        if (
          error._tag !== step.errorTag ||
          (step.message !== undefined && !step.message.test(text))
        ) {
          return yield* new StepFailed({
            message: `unexpected rejection: ${text}`,
            expected: describeStep(step),
            actual: `${error._tag} ${text}`,
          });
        }
        unasserted = undefined;
        return;
      }
      case "Call": {
        const args =
          isRecord(step.args) && typeof step.args.threadId === "string"
            ? { ...step.args, threadId: aliases.get(step.args.threadId) ?? step.args.threadId }
            : step.args;
        return yield* calls.check(step.op, args);
      }
      case "Answer": {
        yield* step.answer(calls);
        return yield* settle;
      }
      case "Emit": {
        const threadId = resolve(step.event.threadId);
        touched.add(threadId);
        const turn = turns.get(threadId);
        if (turn === undefined) {
          return yield* new StepFailed({ message: `no turn has started on ${threadId}` });
        }
        const built = yield* step.event.build(turn, {
          orchestrator,
          nextMessageId: commandContext.nextMessageId,
        });
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
        yield* Queue.offerAll(turn.session, built.events);
        if (built.end === "eof") yield* Queue.end(turn.session);
        else if (built.end !== undefined) yield* Queue.fail(turn.session, built.end);
        if (built.ingested !== undefined) yield* awaitRecorded(afterSequence, built.ingested);
        return yield* settle;
      }
      case "RunTurns": {
        for (;;) {
          const steer = calls.pending().find(({ op }) => op === "steerTurn");
          if (steer !== undefined) {
            yield* execute(call(anyProvider.steerTurn), index);
            yield* execute(fail(anyProvider.steerTurn, steerDeclined()), index);
            continue;
          }
          const next = calls.pending().find(({ op, checked }) => op === "startTurn" && !checked);
          if (next?.op !== "startTurn") return;
          const { threadId: startedId, text } = next.view;
          const alias = [...aliases].find(([, threadId]) => threadId === startedId)?.[0];
          const threadId = alias === undefined ? startedId : ThreadId.make(alias);
          const turn = [...turnStarts(threadId), ...step.eventsOf(threadId, text).map(emit)];
          for (const part of turn) yield* execute(part, index);
        }
      }
      case "Projection": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const projection = yield* projectionOf(orchestrator, threadId);
        return yield* Effect.try({
          try: () => step.check(projection),
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Shell": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        if (shell === null) {
          return yield* new StepFailed({ message: `no shell for ${threadId}`, label: threadId });
        }
        const index = yield* orchestrator
          .listActiveShellIndex()
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        const entry = index.find((candidate) => candidate.id === threadId);
        return yield* Effect.try({
          try: () => step.check(shell, entry === undefined ? null : { mayBeLive: entry.mayBeLive }),
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Events": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const stored = yield* eventSink
          .stream({ threadId, throughSequence: Number.MAX_SAFE_INTEGER })
          .pipe(Stream.runCollect, Effect.orDie);
        const events = stored.map(({ event }) => event);
        return yield* Effect.try({
          try: () => step.check(events),
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Runs": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const projection = yield* projectionOf(orchestrator, threadId);
        const actual = projection.runs.map((run) =>
          run.queueHeld === true ? `${run.status}:held` : run.status,
        );
        if (
          actual.length !== step.expected.length ||
          actual.some((status, i) => status !== step.expected[i])
        ) {
          return yield* new StepFailed({
            message: `${threadId} runs mismatch`,
            label: threadId,
            expected: `[${step.expected.join(", ")}]`,
            actual: `[${actual.join(", ")}]`,
          });
        }
        return;
      }
      case "Absent": {
        const threadId = resolve(step.threadId);
        const result = yield* orchestrator.getThreadProjection(threadId).pipe(Effect.result);
        if (result._tag === "Success") {
          return yield* new StepFailed({
            message: `${threadId} exists but was expected to be absent`,
            label: threadId,
          });
        }
        if (
          result.failure._tag !== "OrchestratorProjectionError" ||
          !/ThreadNotFound/.test(String(result.failure.cause))
        ) {
          return yield* new StepFailed({
            message: `unexpected projection error for ${threadId}: ${result.failure.message}`,
            label: threadId,
          });
        }
        return;
      }
      case "BrowserFocus": {
        const threadId = resolve(step.threadId);
        const active = yield* previewActivity.active(threadId);
        if (active !== step.expected) {
          return yield* new StepFailed({
            message: `${threadId} browser focus mismatch`,
            label: threadId,
            expected: String(step.expected),
            actual: String(active),
          });
        }
        return;
      }
      case "ResumeQueuedRuns": {
        yield* orchestrator.resumeQueuedRuns.pipe(
          Effect.mapError((cause) => new StepFailed({ message: cause.message })),
        );
        return yield* settle;
      }
      case "Budget": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const service = Context.getOption(runtime, ThreadBudgets);
        if (Option.isNone(service)) {
          return yield* new StepFailed({ message: "make the story with `budgets: true`" });
        }
        yield* step.act({ budgets: service.value, costs }, threadId);
        return yield* settle;
      }
      case "Advance": {
        yield* TestClock.adjust(step.by);
        yield* settle;
        if (step.asleep !== true) for (const sweep of sweeps) yield* sweep;
        return yield* settle;
      }
      case "Reconcile": {
        if (step.abortInFlightCalls) {
          const unchecked = calls.pending().filter((pending) => !pending.checked);
          if (unchecked.length > 0) {
            return yield* new StepFailed({
              message: `check in-flight calls before aborting them: ${unchecked.map(Calls.describeCall).join(", ")}`,
            });
          }
          yield* FiberSet.clear(workers);
        }
        yield* recovery
          .reconcile(step.trigger)
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        if (step.trigger === "startup") yield* orchestrator.recoverDelegatedTasks;
        return yield* settle;
      }
    }
  });

  const watchdog = TestClock.withLive(Effect.sleep(STEP_TIMEOUT)).pipe(
    Effect.andThen(
      Effect.fail(
        new StepFailed({ message: `the step did not finish within ${STEP_TIMEOUT} of real time` }),
      ),
    ),
  );

  const endOfStoryProblems = Effect.gen(function* () {
    const problems: Array<string> = [];
    if (unasserted !== undefined) {
      problems.push(
        `step ${unasserted.step} was rejected with ${unasserted.error}, which no step asserts`,
      );
    }
    const pending = calls.pending();
    if (pending.length > 0) {
      problems.push(`unanswered provider calls: ${pending.map(Calls.describeCall).join(", ")}`);
    }
    const failed = yield* sql<{
      readonly effect_type: string;
      readonly status: string;
      readonly attempt_count: number;
      readonly last_error: string | null;
    }>`
      SELECT effect_type, status, attempt_count, last_error
      FROM orchestration_v2_effect_outbox
      WHERE status = 'failed'
         OR (status != 'cancelled' AND attempt_count > 0 AND last_error IS NOT NULL)
    `.pipe(Effect.orDie);
    if (failed.length > 0) {
      problems.push(
        `failed outbox effects: ${failed
          .map(
            (row) =>
              `${row.effect_type} [${row.status}, attempts=${row.attempt_count}] (${row.last_error ?? "unknown"})`,
          )
          .join(", ")}`,
      );
    }
    return problems;
  });

  let current: number | undefined;
  const report = Effect.fn("Story.report")(function* (failure: StepFailed) {
    const failedStep = current;
    const reports: Array<StepReport> = steps.map((step, i) => ({
      step: i + 1,
      kind: step._tag,
      status:
        failedStep === undefined || i + 1 < failedStep
          ? "passed"
          : i + 1 === failedStep
            ? "failed"
            : "not-run",
      summary: describeStep(step),
    }));
    const events: Record<string, Array<string>> = {};
    for (const threadId of touched) {
      events[threadId] = recorded
        .filter((stored) => stored.event.threadId === threadId)
        .map((stored) => stored.event.type);
    }
    const reason =
      failedStep === undefined ? failure.message : `step ${failedStep}: ${failure.message}`;
    const rendered = renderReport({
      failure,
      failedStep,
      steps: reports,
      events,
      pendingCalls: calls.pending().map(Calls.describeCall),
      quiescence: quiescence.snapshot(),
    });
    return yield* new StoryFailure({
      step: failedStep ?? steps.length,
      reason,
      message: `${reason}\n${rendered}`,
      steps: reports,
      events,
    });
  });

  return yield* Effect.gen(function* () {
    for (const [index, step] of steps.entries()) {
      current = index + 1;
      yield* Effect.raceFirst(
        execute(step, current).pipe(
          Effect.catchDefect((defect) =>
            Effect.fail(new StepFailed({ message: `defect: ${String(defect)}` })),
          ),
        ),
        watchdog,
      );
    }
    current = undefined;
    const problems = yield* endOfStoryProblems;
    if (problems.length > 0) {
      return yield* new StepFailed({ message: problems.join("\n") });
    }
  }).pipe(Effect.catchTags({ StepFailed: report }));
});

const defaultProviders = { codex: { driver: "codex" } } as const;

/** Builds a story runner: `story(...steps)` runs the steps against a fresh in-memory server. */
export function make<
  const Providers extends Readonly<Record<string, StubAdapter.StoryProviderConfig>>,
>(
  options: StoryOptions & { readonly providers: Providers },
): StoryRunner<Extract<keyof Providers, string>>;
export function make(options?: StoryOptions): StoryRunner<"codex">;
export function make(
  options: StoryOptions & {
    readonly providers?: Readonly<Record<string, StubAdapter.StoryProviderConfig>>;
  } = {},
): StoryRunner<string> {
  const providers = Object.entries(options.providers ?? defaultProviders);
  const story = (...steps: ReadonlyArray<Steps>) =>
    Effect.scoped(run({ ...options, providers }, steps));
  return Object.assign(story, {
    providers: Object.fromEntries(
      providers.map(([key]) => [key, makeProviderOps(ProviderInstanceId.make(key))]),
    ),
  });
}
