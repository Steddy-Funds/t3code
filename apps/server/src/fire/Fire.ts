import {
  type FireDeliverInput,
  type FireDeliverResult,
  type FireDelivery,
  FireDeliveryId,
  firedScreenshots,
  type FireError,
  type FireInput,
  type FireMoveInput,
  type FireReceiveInput,
  type FireReceiveResult,
  type FireResult,
  type ThreadId,
  type ThreadPlace,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { keepDelivering } from "../mailbox/deliveryLoop.ts";
import type { FireRetireInput } from "../mcp/toolkits/fire/tools.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as DeliveryOutbox from "./DeliveryOutbox.ts";
import type { Attempt, FollowAttempt } from "./DeliveryOutbox.ts";
import * as FirePeers from "./FirePeers.ts";
import * as FireRecent from "./FireRecent.ts";
import { activeDeliveriesOf, isPlacingShell } from "./FireRecent.ts";
import * as FireThreads from "./FireThreads.ts";
import {
  checkFocus,
  deliveredMessageId,
  failed,
  keyOf,
  missing,
  refused,
  type Source,
  startedThreadId,
} from "./FireThreads.ts";

const DEFAULT_FOLLOW_INLINE_WAIT_MS = 15_000;
const DEFAULT_FOLLOW_MAX_WAIT_MS = 10 * 60_000;

export const FireFollowWaitConfig = Context.Reference<{
  readonly inlineMs: number;
  readonly maxMs: number;
}>("t3/fire/FireFollowWaitConfig", {
  defaultValue: () => ({
    inlineMs: DEFAULT_FOLLOW_INLINE_WAIT_MS,
    maxMs: DEFAULT_FOLLOW_MAX_WAIT_MS,
  }),
});

export class Fire extends Context.Service<
  Fire,
  {
    readonly send: (input: FireInput) => Effect.Effect<FireResult, FireError>;
    readonly move: (input: FireMoveInput) => Effect.Effect<FireDelivery, FireError>;
    readonly deliver: (
      threadId: ThreadId,
      input: FireDeliverInput,
    ) => Effect.Effect<FireDeliverResult, FireError>;
    readonly receive: (
      input: FireReceiveInput,
      caller: FireThreads.LinkedCall,
    ) => Effect.Effect<FireReceiveResult, FireError>;
    readonly retire: (
      input: FireRetireInput,
      caller: FireThreads.LinkedCall,
    ) => Effect.Effect<{ leftRunning: boolean }, FireError>;
  }
>()("t3/fire/Fire") {}

const focusOf = (
  focus: { readonly start: number; readonly length: number } | undefined,
  message: Source["message"],
) => focus && message.text.slice(focus.start, focus.start + focus.length);

const deliveryOf = (
  attempt: Attempt,
  focus: string | undefined,
  state: "sent" | "held" | "failed",
  pendingTitle = "",
): FireDelivery => {
  const { to, id, received, environmentId, at, note, candidates, screenshots, show } = attempt;
  return {
    id,
    at,
    state,
    to: {
      environmentId,
      ...(received ?? {
        threadId: "threadId" in to ? to.threadId : startedThreadId(id),
        title: "threadId" in to ? pendingTitle : to.title,
        messageId: deliveredMessageId(id),
      }),
    },
    started: !("threadId" in to),
    ...(note && { note }),
    ...(focus && { focus }),
    ...(screenshots && { screenshots }),
    ...(show && { show }),
    ...(candidates && { candidates }),
  };
};

const followPlaceholderOf = (
  follow: FollowAttempt,
  focus: string | undefined,
  here: Attempt["environmentId"],
  title: string,
  state: "held" | "failed",
): FireDelivery => ({
  id: follow.id,
  at: follow.at,
  state,
  to: {
    environmentId: here,
    threadId: follow.followThreadId,
    title,
    messageId: deliveredMessageId(follow.id),
  },
  started: false,
  ...(follow.note && { note: follow.note }),
  ...(focus && { focus }),
  ...(follow.screenshots && { screenshots: follow.screenshots }),
  ...(follow.show && { show: follow.show }),
});

const quoteString = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const validateScreenshots = Effect.fn("Fire.validateScreenshots")(function* (
  message: Source["message"],
  screenshots: FireDeliverInput["screenshots"],
) {
  const count = firedScreenshots(message).length;
  if (count && !screenshots) {
    return yield* refused("Choose which screenshots go along, or pass [] for none.");
  }
  if (
    screenshots &&
    (new Set(screenshots).size !== screenshots.length ||
      screenshots.some((n) => !Number.isInteger(n) || n < 1 || n > count))
  ) {
    return yield* refused("Use each listed screenshot number at most once.");
  }
  return count;
});

const make = Effect.gen(function* () {
  const threads = yield* FireThreads.make;
  const peers = yield* FirePeers.make(threads);
  const outbox = yield* DeliveryOutbox.make;
  const recent = yield* FireRecent.make;
  const orchestrator = yield* OrchestratorV2;
  const followWait = yield* FireFollowWaitConfig;
  const lock = yield* KeyedLock.make<ThreadId>();
  const preStartLock = yield* Semaphore.make(1);
  const followLock = yield* Semaphore.make(1);
  const inlineWaitingFollows = new Set<FireDeliveryId>();
  const here = threads.environmentId;

  const candidate = Effect.fn("Fire.candidate")(function* ({
    environmentId = here,
    threadId,
  }: NonNullable<FireDeliverInput["candidates"]>[number]) {
    if (environmentId !== here) return yield* peers.destination(environmentId, threadId);
    const { title } = yield* threads.destination(threadId).pipe(Effect.mapError(failed));
    return { environmentId, threadId, title };
  });

  const pendingTitle = Effect.fn("Fire.pendingTitle")(
    function* ({ environmentId, to }: Attempt) {
      if (!("threadId" in to)) return to.title;
      if (environmentId !== here) return yield* peers.label(environmentId);
      return (yield* threads.destination(to.threadId)).title;
    },
    Effect.orElseSucceed(() => ""),
  );

  const sendToDestination = Effect.fn("Fire.sendToDestination")(function* (
    attempt: Attempt,
    source: Source,
    focus: string | undefined,
  ) {
    const { id, environmentId, to, note } = attempt;
    const fired = { by: source.by, deliveryId: id, ...(note && { note }) };
    if (environmentId === here)
      return yield* threads.deliver(to, fired, source, focus, attempt.screenshots);
    if (attempt.incarnation !== (yield* peers.incarnation(environmentId))) {
      return yield* refused(
        "This machine is no longer linked as it was when you sent the message.",
      );
    }
    if (attempt.protocol !== undefined) return yield* peers.deliver(attempt, source, fired, focus);
    const prepared = { ...attempt, protocol: yield* peers.protocol(environmentId) };
    yield* outbox.save(prepared);
    return yield* peers.deliver(prepared, source, fired, focus);
  });

  const retire = Effect.fn("Fire.retire")(function* (
    source: Source,
    previous: FireDelivery,
    movedTo: ThreadPlace,
  ) {
    const result = yield* (
      previous.to.environmentId === here
        ? threads.retire({ threadId: previous.to.threadId, deliveryId: previous.id, movedTo })
        : peers.retire(source.by, previous, movedTo)
    ).pipe(
      Effect.catchIf(
        (error) => error.reason === "not-found" || error.reason === "refused",
        (error) => Effect.succeed({ leftRunning: error.reason === "refused" }),
      ),
    );
    return result.leftRunning;
  });

  const finishMove = Effect.fn("Fire.finishMove")(function* (
    attempt: Attempt,
    source: Source,
    delivery: FireDelivery,
  ) {
    const previous = source.fired.deliveries.find((item) => item.id === attempt.replaces);
    const shouldRetire =
      previous !== undefined &&
      !previous.leftRunning &&
      attempt.retirePrevious !== false &&
      (previous.state === "sent" || previous.movedTo === delivery.id);
    if (shouldRetire) {
      const retired = yield* Effect.result(retire(source, previous, delivery.to));
      if (Result.isFailure(retired)) return;
      if (retired.success) yield* threads.record(attempt.source, delivery, previous.id, true);
    }
    yield* outbox.remove(delivery.id);
  });

  const complete = Effect.fn("Fire.complete")(function* (attempt: Attempt, source: Source) {
    const { id, replaces, dropHeld } = attempt;
    const current = source.fired.deliveries.find((item) => item.id === id);
    if (current && current.state !== "held") {
      if (attempt.received && replaces) yield* finishMove(attempt, source, current);
      else yield* outbox.remove(id);
      return current;
    }
    const focus = focusOf(attempt.focus, source.message);
    const received =
      attempt.received === undefined
        ? yield* Effect.result(sendToDestination(attempt, source, focus))
        : Result.succeed(attempt.received);
    if (Result.isFailure(received)) {
      const { failure } = received;
      if (failure.reason === "unavailable") {
        if (current) return current;
        const held = deliveryOf(attempt, focus, "held", yield* pendingTitle(attempt));
        yield* threads.record(attempt.source, held, undefined, undefined, dropHeld);
        return held;
      }
      if (current || failure.reason === "not-found" || failure.signedOnly || dropHeld) {
        const rejected = deliveryOf(attempt, focus, "failed", yield* pendingTitle(attempt));
        yield* threads.record(attempt.source, rejected, undefined, undefined, dropHeld);
      }
      yield* outbox.remove(id);
      return yield* failure;
    }
    const delivered = { ...attempt, received: received.success };
    const delivery = deliveryOf(delivered, focus, "sent");
    if (!attempt.received) yield* outbox.save(delivered);
    yield* threads.record(attempt.source, delivery, replaces, undefined, dropHeld);
    yield* finishMove(delivered, source, delivery);
    return delivery;
  });

  const retry = Effect.fn("Fire.retry")(function* (id: FireDeliveryId) {
    const row = yield* outbox.get(id);
    if (!row) return "all_arrived" as const;
    return yield* lock.withLock(
      row.source,
      Effect.gen(function* () {
        const attempt = yield* outbox.get(id);
        if (!attempt) return "all_arrived" as const;
        const source = yield* threads.source(attempt.source).pipe(
          Effect.catchIf(
            (error) => error.reason === "not-found" || error.reason === "refused",
            () => outbox.remove(id).pipe(Effect.as(null)),
          ),
        );
        if (!source) return "all_arrived" as const;
        yield* complete(attempt, source);
        return (yield* outbox.get(id)) ? ("held" as const) : ("all_arrived" as const);
      }),
    );
  });

  const start = Effect.fn("Fire.start")(function* (
    source: Source,
    input: FireDeliverInput,
    options?: {
      readonly replaces?: FireDeliveryId;
      readonly retirePrevious?: boolean;
      readonly dropHeld?: FireDeliveryId;
      readonly checkPreStart?: boolean;
    },
  ) {
    const { replaces, retirePrevious, dropHeld, checkPreStart } = options ?? {};
    const { to, focus, note, screenshots, show } = input;
    const count = yield* validateScreenshots(source.message, screenshots);
    const { threadId } = source.by;
    if ("sameAsFiredThreadId" in to)
      return yield* refused("Unexpected sameAsFiredThreadId in direct delivery.");
    const environmentId = to.environmentId ?? here;
    yield* checkFocus(source.message.text, focus);
    const id = FireDeliveryId.make(
      keyOf(
        here,
        threadId,
        source.message.id,
        environmentId,
        "threadId" in to ? ["thread", to.threadId] : ["project", to.projectId],
        focus,
        replaces,
      ),
    );
    const current = source.fired.deliveries.find((item) => item.id === id);
    if (current?.state === "failed")
      return yield* refused("This delivery failed. Choose another thread.");
    if (current) {
      if (
        dropHeld &&
        source.fired.deliveries.some((item) => item.id === dropHeld && item.state === "held")
      ) {
        yield* threads.record(threadId, current, undefined, undefined, dropHeld);
      }
      return current;
    }
    const pending = yield* outbox.get(id);
    if (pending) return yield* complete(pending, source);
    if (replaces && (yield* outbox.moving(replaces))) {
      return yield* refused("This message is already moving to another thread.");
    }
    const candidates = input.candidates && (yield* Effect.forEach(input.candidates, candidate));
    const remote = environmentId !== here;
    const incarnation = remote ? yield* peers.incarnation(environmentId) : undefined;
    const protocol =
      remote && !("threadId" in to) ? yield* peers.protocol(environmentId) : undefined;
    const attempt: Attempt = {
      id,
      source: threadId,
      environmentId,
      to,
      ...(note && { note }),
      ...(candidates && { candidates }),
      ...(replaces && { replaces }),
      ...(retirePrevious !== undefined && { retirePrevious }),
      ...(dropHeld && { dropHeld }),
      ...(screenshots && { screenshots: { passed: screenshots, of: count } }),
      ...(show && { show }),
      ...(focus && { focus: { start: source.message.text.indexOf(focus), length: focus.length } }),
      at: DateTime.formatIso(yield* DateTime.now),
      ...(incarnation && { incarnation }),
      ...(protocol && { protocol }),
    };

    if (checkPreStart && !("threadId" in to)) {
      const candidateKeys = new Set(
        (candidates ?? []).map((item) => `${item.environmentId}:${item.threadId}`),
      );
      const surfaced = yield* preStartLock.withPermits(1)(
        Effect.gen(function* () {
          const seen = yield* outbox.seenKeys(threadId);
          const committed = yield* recent.recentlyStarted(threadId);
          const inFlight = yield* outbox.startingNewThreads(threadId);
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const lines: string[] = [];
          const newSeenKeys: string[] = [];
          for (const item of committed) {
            const targetKey = `${item.target.environmentId}:${item.target.threadId}`;
            const seenKey = `thread:${targetKey}`;
            if (seen.has(seenKey) || candidateKeys.has(targetKey)) continue;
            newSeenKeys.push(seenKey);
            const envPart =
              item.target.environmentId !== here
                ? `, environmentId=${quoteString(item.target.environmentId)}`
                : "";
            lines.push(
              `- ${quoteString(item.target.title)} (threadId=${quoteString(item.target.threadId)}${envPart}), from recent fire ${quoteString(item.firedThreadId)} (${quoteString(item.firedWords)})`,
            );
          }
          for (const flight of inFlight) {
            if (!("title" in flight.to)) continue;
            const flightMs = Date.parse(flight.at);
            if (
              !Number.isFinite(flightMs) ||
              nowMs - flightMs > FireRecent.PRESTART_DEDUPE_WINDOW_MS
            ) {
              continue;
            }
            const seenKey = `starting:${flight.id}`;
            if (seen.has(seenKey)) continue;
            newSeenKeys.push(seenKey);
            const envPart =
              flight.environmentId !== here
                ? `, environmentId=${quoteString(flight.environmentId)}`
                : "";
            lines.push(
              `- ${quoteString(flight.to.title)} (still starting${envPart}), from recent fire ${quoteString(flight.source)}`,
            );
          }
          if (lines.length > 0) {
            yield* outbox.markSeen(threadId, newSeenKeys);
            return lines;
          }
          yield* outbox.save(attempt);
          return null;
        }),
      );
      if (surfaced !== null) {
        return yield* refused(
          `Another recent fire just started a thread:\n${surfaced.join("\n")}\nRead it with t3_thread_read if it might be the same subject and deliver there instead (or use sameAsFiredThreadId for a correction). If this is genuinely a distinct subject, call t3_fire_deliver again with the same new-thread target to create it.`,
        );
      }
    } else {
      yield* outbox.save(attempt);
    }
    return yield* complete(attempt, source);
  }, Effect.ensuring(outbox.wake));

  const inspectFollowTarget = Effect.fn("Fire.inspectFollowTarget")(function* (
    followThreadId: ThreadId,
  ) {
    const target = yield* threads.getShell(followThreadId);
    if (!target || target.deletedAt !== null) {
      return { status: "missing" as const };
    }
    if (!target.fired) {
      return { status: "not_fired" as const };
    }
    const pendingFollowIds = yield* outbox.pendingFollowIds(followThreadId);
    const active = activeDeliveriesOf(target.fired.deliveries, pendingFollowIds);
    if (active.length > 0) {
      return {
        status: "ready" as const,
        title: target.title,
        destinations: active.map((delivery) => ({
          environmentId: delivery.to.environmentId,
          threadId: delivery.to.threadId,
          title: delivery.to.title,
        })),
      };
    }
    const hasPendingFollow = pendingFollowIds.size > 0;
    if (isPlacingShell(target, hasPendingFollow)) {
      return { status: "placing" as const, title: target.title };
    }
    return { status: "empty" as const, title: target.title };
  });

  const failHeldPlaceholderIfPresent = Effect.fn("Fire.failHeldPlaceholderIfPresent")(function* (
    follow: FollowAttempt,
    title: string,
  ) {
    const freshSource = yield* threads.source(follow.source);
    if (
      !freshSource.fired.deliveries.some((item) => item.id === follow.id && item.state === "held")
    ) {
      return;
    }
    const focus = focusOf(follow.focus, freshSource.message);
    yield* threads.record(follow.source, followPlaceholderOf(follow, focus, here, title, "failed"));
  });

  const deliverToFollowTargets = Effect.fn("Fire.deliverToFollowTargets")(function* (
    follow: FollowAttempt,
    destinations: ReadonlyArray<{
      readonly environmentId: Attempt["environmentId"];
      readonly threadId: ThreadId;
      readonly title: string;
    }>,
    dropHeld?: FireDeliveryId,
  ) {
    const delivered: FireDelivery[] = [];
    const failedDestinations: Array<{
      readonly dest: (typeof destinations)[number];
      readonly id: FireDeliveryId;
      readonly focus: string | undefined;
    }> = [];
    let firstError: FireError | undefined;
    let remainingDrop = dropHeld;
    for (const dest of destinations) {
      const freshSource = yield* threads.source(follow.source);
      const focus = focusOf(follow.focus, freshSource.message);
      const destId = FireDeliveryId.make(
        keyOf(
          here,
          follow.source,
          freshSource.message.id,
          dest.environmentId,
          ["thread", dest.threadId],
          focus,
          undefined,
        ),
      );
      const outcome = yield* Effect.result(
        start(
          freshSource,
          {
            to: {
              ...(dest.environmentId !== here && { environmentId: dest.environmentId }),
              threadId: dest.threadId,
            },
            ...(focus && { focus }),
            ...(follow.note && { note: follow.note }),
            ...(follow.screenshots && { screenshots: follow.screenshots.passed }),
            ...(follow.show && { show: follow.show }),
          },
          remainingDrop ? { dropHeld: remainingDrop } : undefined,
        ),
      );
      if (Result.isSuccess(outcome)) {
        delivered.push(outcome.success);
        remainingDrop = undefined;
      } else {
        firstError ??= outcome.failure;
        failedDestinations.push({ dest, id: destId, focus });
        if (remainingDrop) {
          const freshAfter = yield* threads.source(follow.source);
          if (
            !freshAfter.fired.deliveries.some(
              (item) => item.id === remainingDrop && item.state === "held",
            )
          ) {
            remainingDrop = undefined;
          }
        }
      }
    }
    if (delivered.length === 0 && firstError) return yield* firstError;
    if (delivered.length > 0 && failedDestinations.length > 0) {
      const freshAfter = yield* threads.source(follow.source);
      const recordedIds = new Set(freshAfter.fired.deliveries.map((item) => item.id));
      for (const { dest, id, focus } of failedDestinations) {
        if (recordedIds.has(id)) continue;
        recordedIds.add(id);
        yield* threads.record(
          follow.source,
          {
            id,
            at: follow.at,
            state: "failed",
            to: {
              environmentId: dest.environmentId,
              threadId: dest.threadId,
              title: dest.title,
              messageId: deliveredMessageId(id),
            },
            started: false,
            ...(follow.note && { note: follow.note }),
            ...(focus && { focus }),
            ...(follow.screenshots && { screenshots: follow.screenshots }),
            ...(follow.show && { show: follow.show }),
          },
          undefined,
          undefined,
          remainingDrop,
        );
        remainingDrop = undefined;
      }
    }
    return delivered;
  });

  const retryFollow = Effect.fn("Fire.retryFollow")(function* (id: FireDeliveryId) {
    if (inlineWaitingFollows.has(id)) return "held" as const;
    const row = yield* outbox.getFollow(id);
    if (!row) return "all_arrived" as const;
    return yield* lock.withLock(
      row.source,
      Effect.gen(function* () {
        if (inlineWaitingFollows.has(id)) return "held" as const;
        const follow = yield* outbox.getFollow(id);
        if (!follow) return "all_arrived" as const;
        const source = yield* threads.source(follow.source).pipe(
          Effect.catchIf(
            (error) => error.reason === "not-found" || error.reason === "refused",
            () => outbox.removeFollow(id).pipe(Effect.as(null)),
          ),
        );
        if (!source) return "all_arrived" as const;
        const state = yield* inspectFollowTarget(follow.followThreadId);
        if (state.status === "ready") {
          const dropHeld = source.fired.deliveries.some(
            (item) => item.id === follow.id && item.state === "held",
          )
            ? follow.id
            : undefined;
          const result = yield* Effect.result(
            deliverToFollowTargets(follow, state.destinations, dropHeld),
          );
          if (Result.isFailure(result) && result.failure.reason === "unavailable") {
            return "held" as const;
          }
          if (Result.isFailure(result)) {
            yield* failHeldPlaceholderIfPresent(follow, state.title);
          }
          yield* outbox.removeFollow(id);
          return "all_arrived" as const;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const ageMs = nowMs - Date.parse(follow.at);
        const expired = Number.isFinite(ageMs) && ageMs >= followWait.maxMs;
        if (state.status === "placing" && !expired) {
          return "held" as const;
        }
        const title = state.status === "empty" || state.status === "placing" ? state.title : "";
        const hasHeld = source.fired.deliveries.some(
          (item) => item.id === follow.id && item.state === "held",
        );
        if (hasHeld || source.fired.deliveries.length === 0) {
          const focus = focusOf(follow.focus, source.message);
          yield* threads.record(
            follow.source,
            followPlaceholderOf(follow, focus, here, title, "failed"),
          );
        }
        yield* outbox.removeFollow(id);
        return "all_arrived" as const;
      }),
    );
  });

  const deliverFollow = Effect.fn("Fire.deliverFollow")(function* (
    threadId: ThreadId,
    input: FireDeliverInput,
    followThreadId: ThreadId,
  ) {
    if (input.candidates !== undefined) {
      return yield* refused("Omit `candidates` with `sameAsFiredThreadId`.");
    }
    if (followThreadId === threadId) {
      return yield* refused("A fired message cannot follow itself.");
    }
    const { focus, note, screenshots, show } = input;
    const prepared = yield* lock.withLock(
      threadId,
      Effect.gen(function* () {
        const source = yield* threads.source(threadId);
        const count = yield* validateScreenshots(source.message, screenshots);
        yield* checkFocus(source.message.text, focus);
        const followId = FireDeliveryId.make(
          keyOf(here, threadId, source.message.id, "follow", followThreadId, focus),
        );
        const followAttempt: FollowAttempt = {
          id: followId,
          source: threadId,
          followThreadId,
          ...(focus && {
            focus: { start: source.message.text.indexOf(focus), length: focus.length },
          }),
          ...(note && { note }),
          ...(screenshots && { screenshots: { passed: screenshots, of: count } }),
          ...(show && { show }),
          at: DateTime.formatIso(yield* DateTime.now),
        };
        const checked = yield* followLock.withPermits(1)(
          Effect.gen(function* () {
            const visited = new Set<ThreadId>();
            const queue: ThreadId[] = [followThreadId];
            while (queue.length > 0) {
              const next = queue.shift()!;
              if (next === threadId) {
                return yield* refused("Cannot follow a cycle of fired messages.");
              }
              if (visited.has(next)) continue;
              visited.add(next);
              const outgoing = yield* outbox.followsOf(next);
              queue.push(...outgoing);
            }
            const targetState = yield* inspectFollowTarget(followThreadId);
            if (targetState.status === "missing") {
              return { status: "missing" as const, follow: followAttempt };
            }
            if (targetState.status === "not_fired") {
              return yield* refused("`sameAsFiredThreadId` must name an earlier fired thread.");
            }
            if (targetState.status === "empty") {
              return { status: "empty" as const, follow: followAttempt, title: targetState.title };
            }
            const existing = yield* outbox.getFollow(followId);
            if (!existing) yield* outbox.saveFollow(followAttempt);
            if (targetState.status === "placing") {
              return {
                status: "placing" as const,
                follow: existing ?? followAttempt,
                title: targetState.title,
              };
            }
            return {
              status: "ready" as const,
              follow: existing ?? followAttempt,
              title: targetState.title,
              destinations: targetState.destinations,
            };
          }),
        );
        if (checked.status === "missing" || checked.status === "empty") {
          yield* failHeldPlaceholderIfPresent(
            checked.follow,
            checked.status === "empty" ? checked.title : "",
          );
          yield* outbox.removeFollow(followId);
          if (checked.status === "missing") {
            return yield* missing("That earlier fired thread no longer exists.");
          }
          return yield* refused("That earlier fire finished without delivering to any thread.");
        }
        if (checked.status === "ready") {
          const dropHeld = source.fired.deliveries.some(
            (item) => item.id === followId && item.state === "held",
          )
            ? followId
            : undefined;
          const delivered = yield* Effect.result(
            deliverToFollowTargets(checked.follow, checked.destinations, dropHeld),
          );
          if (Result.isFailure(delivered)) {
            yield* failHeldPlaceholderIfPresent(checked.follow, checked.title);
            yield* outbox.removeFollow(followId);
            return yield* delivered.failure;
          }
          yield* outbox.removeFollow(followId);
          return {
            done: true as const,
            result: {
              link: delivered.success.map((d) => formatThreadLink(d.to, d.to.title)).join(", "),
              state: delivered.success.some((d) => d.state === "held")
                ? ("held" as const)
                : ("sent" as const),
            },
          };
        }
        yield* outbox.wakeFollow;
        return { done: false as const, follow: checked.follow, title: checked.title };
      }),
    );
    if (prepared.done) return prepared.result;

    const { follow } = prepared;
    inlineWaitingFollows.add(follow.id);
    const settled =
      followWait.inlineMs <= 0
        ? Option.none()
        : yield* Effect.scoped(
            Effect.gen(function* () {
              const events = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.threadId === followThreadId &&
                    (event.type === "thread.metadata-updated" || event.type === "run.updated"),
                ),
                Stream.catchCause(() => Stream.empty),
                Stream.toQueue({ capacity: "unbounded" }),
              );
              while (true) {
                const state = yield* inspectFollowTarget(followThreadId);
                if (state.status !== "placing") return state;
                const next = yield* Queue.take(events).pipe(Effect.exit);
                if (next._tag === "Failure") return yield* inspectFollowTarget(followThreadId);
              }
            }),
          ).pipe(
            Effect.timeoutOption(Duration.millis(followWait.inlineMs)),
            Effect.ensuring(
              Effect.sync(() => {
                inlineWaitingFollows.delete(follow.id);
              }),
            ),
          );
    inlineWaitingFollows.delete(follow.id);

    return yield* lock.withLock(
      threadId,
      Effect.gen(function* () {
        const state =
          settled._tag === "Some" ? settled.value : yield* inspectFollowTarget(followThreadId);
        if (state.status === "ready") {
          const source = yield* threads.source(threadId);
          const dropHeld = source.fired.deliveries.some(
            (item) => item.id === follow.id && item.state === "held",
          )
            ? follow.id
            : undefined;
          const delivered = yield* Effect.result(
            deliverToFollowTargets(follow, state.destinations, dropHeld),
          );
          if (Result.isFailure(delivered)) {
            yield* failHeldPlaceholderIfPresent(follow, state.title);
            yield* outbox.removeFollow(follow.id);
            return yield* delivered.failure;
          }
          yield* outbox.removeFollow(follow.id);
          return {
            link: delivered.success.map((d) => formatThreadLink(d.to, d.to.title)).join(", "),
            state: delivered.success.some((d) => d.state === "held")
              ? ("held" as const)
              : ("sent" as const),
          };
        }
        if (state.status === "placing") {
          const source = yield* threads.source(threadId);
          const alreadyHeld = source.fired.deliveries.some((item) => item.id === follow.id);
          if (!alreadyHeld) {
            const focusText = focusOf(follow.focus, source.message);
            yield* threads.record(
              threadId,
              followPlaceholderOf(follow, focusText, here, state.title, "held"),
            );
          }
          yield* outbox.wakeFollow;
          return {
            link: formatThreadLink({ environmentId: here, threadId: followThreadId }, state.title),
            state: "held" as const,
          };
        }
        yield* failHeldPlaceholderIfPresent(follow, state.status === "empty" ? state.title : "");
        yield* outbox.removeFollow(follow.id);
        if (state.status === "missing") {
          return yield* missing("That earlier fired thread no longer exists.");
        }
        return yield* refused("That earlier fire finished without delivering to any thread.");
      }),
    );
  });

  yield* forkParked(
    keepDelivering({
      changes: outbox.changes,
      waiting: outbox.waiting.pipe(Effect.map((ready) => ({ ready, nextAt: null }))),
      deliverAll: retry,
      undelivered: "Couldn't finish delivering a fired message.",
    }),
  );

  yield* forkParked(
    keepDelivering({
      changes: outbox.followChanges,
      waiting: outbox.waitingFollows.pipe(Effect.map((ready) => ({ ready, nextAt: null }))),
      deliverAll: retryFollow,
      undelivered: "Couldn't finish delivering a follow-up fired message.",
    }),
  );

  const deliver = Effect.fn("Fire.deliver")(function* (
    threadId: ThreadId,
    input: FireDeliverInput,
  ) {
    if ("sameAsFiredThreadId" in input.to) {
      return yield* deliverFollow(threadId, input, input.to.sameAsFiredThreadId);
    }
    const delivery = yield* lock.withLock(
      threadId,
      threads
        .source(threadId)
        .pipe(Effect.flatMap((source) => start(source, input, { checkPreStart: true }))),
    );
    return {
      link: formatThreadLink(delivery.to, delivery.to.title),
      state: delivery.state === "held" ? ("held" as const) : ("sent" as const),
    };
  });

  const move = (input: FireMoveInput) =>
    lock.withLock(
      input.firedThreadId,
      Effect.gen(function* () {
        const source = yield* threads.source(input.firedThreadId);
        const previous = source.fired.deliveries.find(
          (delivery) => delivery.id === input.deliveryId,
        );
        if (!previous) return yield* missing("This delivery no longer exists.");
        const samePlace = (delivery: FireDelivery) =>
          delivery.to.environmentId === input.to.environmentId &&
          delivery.to.threadId === input.to.threadId;
        if (previous.movedTo) {
          const moved = source.fired.deliveries.find(
            (delivery) => delivery.id === previous.movedTo,
          );
          if (moved && samePlace(moved)) return moved;
          return yield* refused("This message has already moved. Move its latest delivery.");
        }
        if (samePlace(previous)) {
          if (previous.state === "failed")
            return yield* refused("This delivery failed. Choose another thread.");
          return previous;
        }
        if (previous.state === "held")
          return yield* refused("This message is still waiting for delivery.");
        return yield* start(
          source,
          {
            to: input.to,
            ...(previous.focus && { focus: previous.focus }),
            ...(previous.note && { note: previous.note }),
            ...(previous.screenshots && { screenshots: previous.screenshots.passed }),
          },
          {
            replaces: previous.id,
            retirePrevious: previous.state === "sent",
          },
        );
      }),
    );

  return Fire.of({
    send: threads.send,
    move,
    deliver,
    receive: threads.receive,
    retire: threads.retire,
  });
});

export const layer = Layer.effect(Fire, make).pipe(
  Layer.provide([PendingUploadOwners.layer, FetchHttpClient.layer]),
);
