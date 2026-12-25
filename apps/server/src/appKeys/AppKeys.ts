import { isLoopbackHost } from "@t3tools/shared/preview";
import { THREAD_USAGE_SHELL_APP, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  type GatewayBudgetAccess,
  gatewayBudgetsUrl,
} from "../gatewayBudget/GatewayBudgetClient.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AppKeyRows from "./appKeyRows.ts";
import * as AppKeySecrets from "./appKeySecrets.ts";
import { isSent, termsOf } from "./appKeyTerms.ts";
import * as GatewayChildKeys from "./GatewayChildKeys.ts";
import * as KeyUse from "./KeyUse.ts";
import * as ThreadAppUsage from "./ThreadAppUsage.ts";

const READ_EVERY = "30 seconds";
const GATEWAY_ZONE = DateTime.zoneMakeNamedUnsafe("America/New_York");
const WHOLE_EVERY = Duration.minutes(10);
const REFUSED_FOR = { minutes: 10 } as const;
const REGISTERS_WITHIN = "500 millis";
const SENDS_AT_ONCE = 8;

export interface ThreadAppKey {
  readonly url: string;
  readonly publicUrl: string | null;
  readonly key: Redacted.Redacted<string>;
}

export interface LabelledAppKey {
  readonly id: string;
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
}

export interface AppKeyLimits {
  readonly stopUsd: number | null;
  readonly stopAt: DateTime.Utc | null;
}

export interface UnclaimedAppCalls {
  readonly usd: number;
  readonly partial: boolean;
  readonly strangers: ReadonlyArray<{ readonly label: string; readonly usd: number }>;
}

const refusals = {
  no_child_keys: "This thread's gateway gives no keys to apps.",
  unreachable: "The gateway did not answer.",
  label_taken: "Another key of this thread has that label.",
  thread_ended: "This thread is archived or deleted.",
} as const;

export class AppKeyRefusedError extends Schema.TaggedError<AppKeyRefusedError>()(
  "AppKeyRefusedError",
  { reason: Schema.Literals(["no_child_keys", "unreachable", "label_taken", "thread_ended"]) },
) {
  override get message(): string {
    return refusals[this.reason];
  }
}

export class AppKeys extends Context.Service<
  AppKeys,
  {
    readonly forThread: (
      threadId: ThreadId,
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ThreadAppKey | null>;
    readonly make: (input: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly usd?: number | undefined;
    }) => Effect.Effect<LabelledAppKey, AppKeyRefusedError>;
    readonly setLimits: (threadId: ThreadId, limits: AppKeyLimits) => Effect.Effect<void>;
    readonly unclaimedToday: Effect.Effect<UnclaimedAppCalls | null>;
  }
>()("t3/appKeys/AppKeys") {}

/** @public */
export const layerNone = Layer.succeed(
  AppKeys,
  AppKeys.of({
    forThread: Effect.fn("AppKeys.forThread")(() => Effect.succeed(null)),
    make: Effect.fn("AppKeys.make")(() =>
      Effect.fail(new AppKeyRefusedError({ reason: "no_child_keys" })),
    ),
    setLimits: Effect.fn("AppKeys.setLimits")(() => Effect.void),
    unclaimedToday: Effect.succeed(null),
  }),
);

interface Parent {
  readonly gateway: string;
  readonly name: AppKeyRows.ParentName;
  readonly instanceId: ProviderInstanceId;
  readonly access: GatewayBudgetAccess;
}

interface ParentState {
  readonly name: AppKeyRows.ParentName;
  readonly keyHash: string;
  takesChildKeys?: boolean;
  isAnswering?: boolean;
  cursor?: string;
  readWholeAt?: DateTime.Utc;
  usedTodayUsd: number;
  readonly strangers: Map<string, { readonly label: string; readonly usd: number }>;
}

const refuse = (reason: AppKeyRefusedError["reason"]) => new AppKeyRefusedError({ reason });

const publicAddress = (address: string) => {
  const url = URL.parse(address);
  return url !== null && !isLoopbackHost(url.hostname) ? address : null;
};

const gatewayAt = (address: string) =>
  Option.getOrUndefined(gatewayBudgetsUrl(address))?.replace(/\/v1\/budgets$/, "");

const make = Effect.gen(function* () {
  const childKeys = yield* GatewayChildKeys.GatewayChildKeys;
  const usage = yield* ThreadAppUsage.ThreadAppUsage;
  const gatewayKeys = yield* GatewayKeys.GatewayKeys;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const keyUse = yield* KeyUse.KeyUse;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const secrets = yield* AppKeySecrets.make(environmentId);
  const rows = yield* AppKeyRows.make.pipe(Effect.orDie);
  const labelPrefix = `t3/${environmentId}/`;

  const states = new Map<string, ParentState>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const limits = new Map<ThreadId, AppKeyLimits>();
  const toSend = yield* Queue.unbounded<Effect.Effect<void>>();
  const readNow = yield* Queue.sliding<void>(1);

  const stateOf = Effect.fnUntraced(function* ({ gateway, name, access }: Parent) {
    const keyHash = yield* KeyUse.keyHashOf(access.key).pipe(
      Effect.provideService(Digest.Digest, digest),
    );
    const id = `${name} ${keyHash} ${gateway}`;
    const known = states.get(id);
    if (known) return known;
    const state: ParentState = { name, keyHash, usedTodayUsd: 0, strangers: new Map() };
    states.set(id, state);
    return state;
  });

  const lockOf = (id: string) => {
    const known = locks.get(id);
    if (known) return known;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(id, lock);
    return lock;
  };

  const parentAt = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    name: AppKeyRows.ParentName,
    cwd?: string,
  ): Effect.fn.Return<Parent | undefined> {
    const choice =
      name === "spare" ? yield* gatewayKeys.choiceOf(instanceId, "spare", cwd) : undefined;
    const instance = yield* instances.getInstance(instanceId);
    const access =
      choice === undefined
        ? yield* instance?.gatewayAccess ?? Effect.undefined
        : choice.name === "own"
          ? undefined
          : { url: choice.url, key: choice.key };
    const gateway = gatewayAt(access?.url ?? "");
    return access && gateway ? { gateway, name, instanceId, access } : undefined;
  });

  const parentOfThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
  ) {
    const isSpare = (yield* gatewayKeys.nameFor(threadId)) === "spare";
    if (!isSpare) return yield* parentAt(instanceId, "own");
    const thread = yield* projections.getThread(threadId);
    return yield* parentAt(instanceId, "spare", thread.worktreePath ?? undefined);
  });

  const allParents = Effect.gen(function* () {
    const listed = yield* instances.listInstances;
    const found = yield* Effect.forEach(
      listed.flatMap(({ instanceId }) =>
        (["own", "spare"] as const).map((name) => [instanceId, name] as const),
      ),
      ([instanceId, name]) => parentAt(instanceId, name),
    );
    return found.filter((parent) => parent !== undefined);
  });

  const parentOfRow = Effect.fnUntraced(function* (row: AppKeyRows.AppKeyRow) {
    const first = yield* parentAt(row.instanceId, row.parent);
    if (first?.gateway === row.gateway) return first;
    return (yield* allParents).find(
      ({ gateway, name }) => gateway === row.gateway && name === row.parent,
    );
  });

  const sendOnce = Effect.fnUntraced(function* (ref: AppKeyRows.AppKeyRef) {
    const row = yield* rows.find(ref);
    if (row === undefined) return true;
    const now = yield* DateTime.now;
    const terms = termsOf(row, now);
    if (isSent(row.sent, terms)) return true;
    const parent = yield* parentOfRow(row);
    if (parent === undefined)
      return yield* new GatewayChildKeys.ChildKeysUnavailableError({ reason: "no_child_keys" });
    const key = yield* secrets.keyOf(row.threadId, row.label);
    const { usedUsd } = yield* childKeys
      .put(parent.access, {
        id: row.id,
        keySha256: yield* secrets.hashOf(key),
        label: `${labelPrefix}${row.label}`,
        terms,
      })
      .pipe(
        Effect.tapError(({ reason }) =>
          reason === "unreachable" ? Effect.void : rows.refused(ref, now),
        ),
      );
    const isKnownThere = row.sent !== null && DateTime.isGreaterThan(row.sent.expiresAt, now);
    const usedBeforeUsd = isKnownThere
      ? row.usedBeforeUsd
      : Math.max(0, (yield* usage.usedBy(row.id)) - usedUsd);
    yield* rows.taken(ref, terms, usedBeforeUsd);
    return usedBeforeUsd === row.usedBeforeUsd;
  });

  const send = Effect.fn("AppKeys.send")((ref: AppKeyRows.AppKeyRef) =>
    sendOnce(ref).pipe(
      Effect.repeat({ until: (isDone) => isDone, times: 2 }),
      Effect.asVoid,
      lockOf(ref.id).withPermits(1),
    ),
  );

  const sendLogged = (ref: AppKeyRows.AppKeyRef) =>
    send(ref).pipe(
      Effect.catchTags({
        ChildKeysUnavailableError: ({ reason }) =>
          Effect.logWarning("app-keys.not-sent", { id: ref.id, reason }),
      }),
      Effect.catchCause((cause) => Effect.logWarning("app-keys.not-sent", { id: ref.id, cause })),
    );

  const read = Effect.fnUntraced(function* (
    parent: Parent,
    instanceIds: ReadonlyArray<ProviderInstanceId>,
  ) {
    const state = yield* stateOf(parent);
    const now = yield* DateTime.now;
    if (
      state.readWholeAt !== undefined &&
      DateTime.isLessThanOrEqualTo(DateTime.addDuration(state.readWholeAt, WHOLE_EVERY), now)
    )
      delete state.cursor;
    const isWhole = state.cursor === undefined;
    const answer = yield* childKeys.list(parent.access, state.cursor).pipe(
      Effect.catchTags({
        ChildKeysUnavailableError: ({ reason }) => {
          return Effect.sync(() => {
            if (reason !== "unreachable") state.takesChildKeys = false;
            delete state.cursor;
          });
        },
      }),
    );
    state.isAnswering = answer !== undefined;
    if (answer === undefined) return;
    const owners = yield* rows.owners(answer.keys.map(({ id }) => id));
    yield* usage.record(
      answer.keys.flatMap((total) => {
        const owner = owners.get(total.id);
        return owner === undefined ? [] : [{ ...owner, total }];
      }),
      yield* DateTime.now,
    );
    if (isWhole) {
      state.strangers.clear();
      state.readWholeAt = now;
      yield* rows.forgottenBut(
        answer.keys.map(({ id }) => id),
        { gateway: parent.gateway, parent: parent.name, instanceIds, now },
      );
    }
    for (const { id, label, used_usd: usd } of answer.keys)
      if (!owners.has(id) && !label.startsWith("t3/")) state.strangers.set(id, { label, usd });
    state.takesChildKeys = true;
    state.cursor = answer.next;
    state.usedTodayUsd = answer.parent.used_usd_today;
  });

  const readAll = Effect.fn("AppKeys.readAll")(function* () {
    const parents = new Map<
      ParentState,
      { readonly parent: Parent; readonly instanceIds: Array<ProviderInstanceId> }
    >();
    for (const parent of yield* allParents) {
      const state = yield* stateOf(parent);
      const same = parents.get(state);
      if (same) same.instanceIds.push(parent.instanceId);
      else parents.set(state, { parent, instanceIds: [parent.instanceId] });
    }
    yield* Effect.forEach(
      parents.values(),
      ({ parent, instanceIds }) =>
        read(parent, instanceIds).pipe(
          Effect.catchCause((cause) => Effect.logWarning("app-keys.not-counted", { cause })),
        ),
      { concurrency: "unbounded", discard: true },
    );
    const takers = new Set(
      [...parents].flatMap(([state, { parent }]) =>
        state.takesChildKeys === true ? [`${parent.name} ${parent.gateway}`] : [],
      ),
    );
    if (takers.size === 0) return;
    const now = yield* DateTime.now;
    const refusedBefore = DateTime.subtract(now, REFUSED_FOR);
    const due = (yield* rows.remembered(now)).filter(
      (row) =>
        takers.has(`${row.parent} ${row.gateway}`) &&
        (row.refusedAt === null || DateTime.isLessThan(row.refusedAt, refusedBefore)) &&
        !isSent(row.sent, termsOf(row, now)),
    );
    yield* Effect.forEach(due, sendLogged, { concurrency: SENDS_AT_ONCE, discard: true });
  });

  const enroll = Effect.fnUntraced(function* (
    parent: Parent,
    threadId: ThreadId,
    label: string,
    ownCapUsd: number | null,
  ) {
    const id = yield* secrets.idOf(threadId, label);
    const { stopUsd, stopAt } = limits.get(threadId) ?? { stopUsd: null, stopAt: null };
    const ref = { gateway: parent.gateway, id };
    yield* rows.enroll(
      { ...ref, threadId, label, parent: parent.name, instanceId: parent.instanceId, ownCapUsd },
      { budgetCapUsd: stopUsd === null ? null : (yield* usage.usedBy(id)) + stopUsd, stopAt },
    );
    return ref;
  });

  const forThread = Effect.fn("AppKeys.forThread")(
    function* (threadId: ThreadId, instanceId: ProviderInstanceId) {
      const parent = yield* parentOfThread(threadId, instanceId);
      if (parent === undefined) return null;
      const { takesChildKeys, isAnswering } = yield* stateOf(parent);
      if (takesChildKeys === false) return null;
      if (takesChildKeys === undefined) {
        yield* Queue.offer(readNow, undefined);
        if (!(yield* rows.hasTaken(parent.gateway))) return null;
      }
      if (yield* rows.isThreadOver(threadId)) return null;
      const key = yield* secrets.keyOf(threadId, THREAD_USAGE_SHELL_APP);
      const ref = yield* enroll(parent, threadId, THREAD_USAGE_SHELL_APP, null);
      const row = yield* rows.find(ref);
      if (row === undefined || row.refusedAt !== null) return null;
      if (!isSent(row.sent, termsOf(row, yield* DateTime.now))) {
        const registered = yield* Deferred.make<void>();
        yield* Queue.offer(
          toSend,
          Effect.ensuring(sendLogged(ref), Deferred.succeed(registered, undefined)),
        );
        if (isAnswering === true)
          yield* Deferred.await(registered).pipe(Effect.timeoutOption(REGISTERS_WITHIN));
        if ((yield* rows.find(ref))?.refusedAt !== null) return null;
      }
      const { gatewayBudget } = yield* settings.getSettings;
      return {
        url: parent.gateway,
        publicUrl:
          publicAddress(parent.gateway) ?? publicAddress(gatewayAt(gatewayBudget.url) ?? ""),
        key,
      };
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("app-keys.no-key", { cause }).pipe(Effect.as(null)),
    ),
  );

  const makeLabelled = Effect.fn("AppKeys.make")(
    function* ({
      threadId,
      label,
      usd,
    }: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly usd?: number | undefined;
    }) {
      if (label === THREAD_USAGE_SHELL_APP) return yield* refuse("label_taken");
      if (yield* rows.isThreadOver(threadId)) return yield* refuse("thread_ended");
      const thread = yield* projections.getThread(threadId);
      const parent = yield* parentOfThread(threadId, thread.modelSelection.instanceId);
      if (parent === undefined || (yield* stateOf(parent)).takesChildKeys === false)
        return yield* refuse("no_child_keys");
      const key = yield* secrets.keyOf(threadId, label);
      const ref = yield* enroll(parent, threadId, label, usd ?? null);
      yield* send(ref);
      return { id: ref.id, url: parent.gateway, key };
    },
    Effect.catch((error) =>
      error._tag === "AppKeyRefusedError"
        ? Effect.fail(error)
        : error._tag === "ChildKeysUnavailableError"
          ? Effect.fail(refuse(error.reason === "unreachable" ? "unreachable" : "no_child_keys"))
          : Effect.logWarning("app-keys.not-made", { cause: Cause.fail(error) }).pipe(
              Effect.andThen(Effect.fail(refuse("unreachable"))),
            ),
    ),
  );

  const setLimits = Effect.fn("AppKeys.setLimits")(
    function* (threadId: ThreadId, next: AppKeyLimits) {
      if (next.stopUsd === null && next.stopAt === null) limits.delete(threadId);
      else limits.set(threadId, next);
      const now = yield* DateTime.now;
      for (const row of yield* rows.ofThread(threadId)) {
        const budgetCapUsd =
          next.stopUsd === null ? null : (yield* usage.usedBy(row.id)) + next.stopUsd;
        const changed = { ...row, budgetCapUsd, stopAt: next.stopAt };
        yield* rows.limit(row, changed);
        if (!isSent(row.sent, termsOf(changed, now)))
          yield* Queue.offer(toSend, sendLogged({ gateway: row.gateway, id: row.id }));
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("app-keys.not-limited", { cause })),
  );

  const unclaimedToday = Effect.gen(function* () {
    const agents = [...states.values()].filter(
      ({ name, takesChildKeys }) => name === "own" && takesChildKeys === true,
    );
    if (agents.length === 0) return null;
    const now = yield* DateTime.now;
    const since = DateTime.toUtc(DateTime.startOf(DateTime.setZone(now, GATEWAY_ZONE), "day"));
    const counted = yield* Effect.forEach(agents, ({ keyHash }) =>
      keyUse.everywhere({ keyHash, since }),
    );
    return {
      usd: agents.reduce(
        (sum, { usedTodayUsd }, index) => sum + Math.max(0, usedTodayUsd - counted[index]!.usd),
        0,
      ),
      partial: counted.some(({ partial }) => partial),
      strangers: agents.flatMap(({ strangers }) => [...strangers.values()]),
    };
  }).pipe(
    Effect.withSpan("AppKeys.unclaimedToday"),
    Effect.catchCause((cause) =>
      Effect.logWarning("app-keys.unclaimed-unknown", { cause }).pipe(Effect.as(null)),
    ),
  );

  yield* forkParked(
    Stream.fromQueue(toSend).pipe(
      Stream.mapEffect((sending) => sending, { concurrency: SENDS_AT_ONCE, unordered: true }),
      Stream.runDrain,
    ),
  );
  const instanceChanges = Stream.fromSubscription(yield* instances.subscribeChanges);
  yield* forkParked(Stream.runForEach(instanceChanges, () => Queue.offer(readNow, undefined)));
  yield* forkParked(
    readAll().pipe(
      Effect.catchCause((cause) => Effect.logWarning("app-keys.not-counted", { cause })),
      Effect.andThen(
        Queue.take(readNow).pipe(
          Effect.timeoutOrElse({ duration: READ_EVERY, orElse: () => Effect.void }),
        ),
      ),
      Effect.forever,
    ),
  );

  return AppKeys.of({
    forThread,
    make: makeLabelled,
    setLimits,
    unclaimedToday,
  });
});

export const layer = Layer.effect(AppKeys, make);
