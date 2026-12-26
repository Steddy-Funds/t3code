/**
 * Brings each registered thread's TalkTo messages into it. A page is saved together with its
 * position, and a turn's exact text before it is dispatched under an id of its own, so a crash at
 * any point neither loses a message nor delivers it twice.
 */
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  CommandId,
  managedCapabilityDenial,
  MessageId,
  type OrchestrationV2ThreadShell,
  type QuoteContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as QuoteResolver from "../identity/QuoteResolver.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as TalkToRegistrations from "../persistence/TalkToRegistrations.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TalkToClient from "./TalkToClient.ts";
import {
  deliveryDetail,
  deliverySummary,
  deliveryText,
  notedSenders,
  sendersOf,
} from "./talkToDelivery.ts";
import * as TalkToNotices from "./TalkToNotices.ts";

const WAIT_SECONDS = 20;
/** Keeps a server that answers at once from being asked without a break. */
const PAUSE_BETWEEN_READS_MS = 1_000;
const SETTLED_READ_EVERY_MS = Duration.toMillis(Duration.minutes(5));
/** How soon a settled thread that is opened again goes back to an open request. */
const SETTLED_CHECK_MS = 30_000;
const OFF_CHECK_MS = 10_000;
const MAX_SIGN_IN_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 60_000;

/** TalkTo has this participant no more, or its server is closed to the user: asking again won't help. */
const GONE = new Set([
  "participant_not_found",
  "participant_removed",
  "server_unavailable",
  "forbidden",
]);

/** How often a held message looks whether its thread can take it. */
const HELD_CHECK = Duration.seconds(5);
const MINUTE_MS = Duration.toMillis(Duration.minutes(1));
const THREADS_AT_ONCE = 8;
/** A sender's note is worth this much of a wait, and the message goes without it after that. */
const NOTE_TIMEOUT = Duration.seconds(2);

export class TalkToDeliveries extends Context.Service<
  TalkToDeliveries,
  {
    /** Starts reading for a thread that just registered. */
    readonly follow: (threadId: ThreadId) => Effect.Effect<void>;
    /** Stops reading for a thread that just left. */
    readonly unfollow: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/talkto/TalkToDeliveries") {}

/** Nothing that goes wrong, not even a defect, ends a loop. */
const recover = <B, R>(handle: (cause: Cause.Cause<unknown>) => Effect.Effect<B, never, R>) =>
  Effect.catchCause((cause: Cause.Cause<unknown>) =>
    Cause.hasInterruptsOnly(cause) ? Effect.interrupt : handle(cause),
  );

/** 1 s, 2 s, 4 s and so on, up to `maxMs`. */
const growingPause = (failures: number, maxMs: number) => Math.min(maxMs, 1_000 * 2 ** failures);

/** A message may have waited on TalkTo already, when the thread was settled or T3 was away. */
const waitingSinceMs = ({ message, receivedAtMs }: TalkToRegistrations.Waiting) =>
  Option.match(DateTime.make(message.createdAt), {
    onNone: () => receivedAtMs,
    onSome: (createdAt) => Math.min(receivedAtMs, DateTime.toEpochMillis(createdAt)),
  });

/** Whether the thread can still have a registration; one that was moved goes on elsewhere. */
export const isLive = (
  thread: OrchestrationV2ThreadShell | null,
): thread is OrchestrationV2ThreadShell =>
  thread !== null &&
  thread.deletedAt === null &&
  thread.archivedAt === null &&
  thread.handoff?.state !== "departed";

const isPutAside = (thread: OrchestrationV2ThreadShell, nowMs: number) =>
  thread.settledOverride === "settled" || thread.settledAt !== null || isSnoozed(thread, nowMs);

const make = Effect.gen(function* () {
  const registrations = yield* TalkToRegistrations.TalkToRegistrations;
  const client = yield* TalkToClient.TalkToClient;
  const notices = yield* TalkToNotices.TalkToNotices;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const quoteResolver = yield* QuoteResolver.QuoteResolver;
  const arrived = yield* Queue.sliding<void>(1);
  const followed = yield* FiberMap.make<ThreadId>();

  const readPage = Effect.fn("TalkToDeliveries.readPage")(function* (
    registration: TalkToRegistrations.Registration,
    waitSeconds: number,
  ) {
    const { threadId, serverId, participantId, catchingUp } = registration;
    const { data, included } = yield* client.updates(threadId, {
      serverId,
      participantId,
      checkpoint: registration.checkpoint,
      waitSeconds,
    });
    const people = new Map(included.participants.map((each) => [each.id, each]));
    const conversations = new Map(included.conversations.map((each) => [each.id, each]));
    const messages = data.messages
      .filter((message) => message.senderId !== participantId)
      .map((message): TalkToRegistrations.TalkToMessage => {
        const sender = people.get(message.senderId);
        const conversation = conversations.get(message.conversationId);
        const { confirm } = message;
        return {
          id: message.id,
          conversationId: message.conversationId,
          channel: conversation?.kind === "channel" ? conversation.name : null,
          senderId: message.senderId,
          senderName: sender?.name ?? message.senderId,
          senderType: sender?.agentType ?? "unknown",
          fromPerson: sender?.kind === "person",
          body: message.body,
          createdAt: message.createdAt,
          urgent: message.priority === "urgent" && conversation?.kind === "direct",
          asksToConfirm:
            confirm !== undefined &&
            confirm.asked.includes(participantId) &&
            !confirm.confirmed.some((each) => each.participantId === participantId),
          old: catchingUp,
        };
      });
    const more = data.nextCursor !== null;
    yield* registrations
      .savePage({
        threadId,
        participantId,
        name:
          data.renames?.findLast((rename) => rename.participantId === participantId)?.name ??
          registration.name,
        messages,
        checkpoint: data.checkpoint,
        catchingUp: catchingUp && more,
        nowMs: yield* Clock.currentTimeMillis,
      })
      .pipe(Effect.andThen(Queue.offer(arrived, undefined)), Effect.uninterruptible);
    return more;
  });

  /** Reads for one thread until its registration ends. */
  const receive = Effect.fnUntraced(function* (threadId: ThreadId) {
    let failures = 0;
    let outageLogged = false;
    let lastReadAtMs: number | null = null;

    const pauseAfter = Effect.fnUntraced(function* (
      registration: TalkToRegistrations.Registration,
      error: TalkToClient.TalkToError,
    ) {
      const { reason, detail } = error;
      const before = failures;
      switch (reason._tag) {
        case "Off":
          return OFF_CHECK_MS;
        case "SignedOut": {
          failures += 1;
          if (!registration.signInShown) {
            // One that couldn't be written is tried again with the next read.
            const told = yield* notices.signedOut(threadId, { card: reason.card, detail });
            if (told) yield* registrations.setSignInShown(threadId, true);
          }
          return growingPause(before + 3, MAX_SIGN_IN_PAUSE_MS);
        }
        case "Unreachable": {
          failures += 1;
          if (!outageLogged) {
            outageLogged = true;
            yield* Effect.logWarning("talkto.unreachable", { threadId, detail });
          }
          return Math.max(growingPause(before, MAX_PAUSE_MS), reason.retryAfterMs ?? 0);
        }
        case "Refused": {
          if (reason.code === "invalid_cursor" && registration.checkpoint !== null) {
            yield* registrations.startOver(threadId);
            return PAUSE_BETWEEN_READS_MS;
          }
          if (!GONE.has(reason.code)) {
            failures += 1;
            if (before === 0) {
              yield* Effect.logWarning("talkto.read-refused", {
                threadId,
                code: reason.code,
                detail,
              });
            }
            return growingPause(before, MAX_PAUSE_MS);
          }
          yield* registrations.end(threadId);
          yield* notices.ended(threadId, { name: registration.name, detail });
          return null;
        }
      }
    });

    /** How long to wait before the next look, or null when the thread is done with TalkTo. */
    const step = Effect.gen(function* () {
      const registration = yield* registrations.get(threadId);
      if (registration === null || !registration.active) return null;
      const thread = yield* threads.getThreadShell(threadId);
      if (thread === null || thread.deletedAt !== null) {
        yield* registrations.forget(threadId);
        return null;
      }
      if (!isLive(thread)) {
        yield* registrations.end(threadId);
        return null;
      }
      const startedAtMs = yield* Clock.currentTimeMillis;
      const putAside = isPutAside(thread, startedAtMs);
      if (
        putAside &&
        !registration.catchingUp &&
        lastReadAtMs !== null &&
        startedAtMs - lastReadAtMs < SETTLED_READ_EVERY_MS
      ) {
        return Math.min(SETTLED_CHECK_MS, lastReadAtMs + SETTLED_READ_EVERY_MS - startedAtMs);
      }
      const page = yield* readPage(
        registration,
        putAside || registration.catchingUp ? 0 : WAIT_SECONDS,
      ).pipe(
        Effect.map((more) => ({ more })),
        Effect.catchTags({ TalkToError: (error) => pauseAfter(registration, error) }),
      );
      if (page === null || typeof page === "number") return page;
      failures = 0;
      outageLogged = false;
      if (registration.signInShown) yield* registrations.setSignInShown(threadId, false);
      if (page.more) return 0;
      lastReadAtMs = startedAtMs;
      return PAUSE_BETWEEN_READS_MS;
    });

    while (true) {
      const pauseMs = yield* step.pipe(
        recover((cause) => {
          const pause = growingPause(failures, MAX_PAUSE_MS);
          failures += 1;
          return Effect.logWarning("talkto.read-failed", { threadId, cause }).pipe(
            Effect.as(pause),
          );
        }),
      );
      if (pauseMs === null) return;
      yield* Effect.sleep(Duration.millis(pauseMs));
    }
  });

  const dispatch = Effect.fn("TalkToDeliveries.dispatch")(function* (
    delivery: TalkToRegistrations.Delivery,
  ) {
    const { senders, count, urgent } = delivery;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        // The same id again after a crash finds the first send's receipt, not a second message.
        commandId: CommandId.make(`server:talkto:${delivery.id}`),
        messageId: MessageId.make(`message:talkto:${delivery.id}`),
        threadId: delivery.threadId,
        createdBy: "agent",
        creationSource: "server",
        text: delivery.text,
        ...(delivery.context === undefined ? {} : { context: delivery.context }),
        attachments: [],
        notification: {
          source: { kind: "talkto", senders, count, ...(urgent ? { urgent: true as const } : {}) },
          outcome: "updated",
          summary: deliverySummary({ senders, count }),
          detail: delivery.detail,
        },
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(
        Effect.tapError((error) =>
          error._tag === "OrchestratorCommandPreviouslyRejectedError"
            ? random
                .uuidV4()
                .pipe(Effect.flatMap((nextId) => registrations.renewDelivery(delivery.id, nextId)))
            : Effect.void,
        ),
      );
    yield* registrations.finishDelivery(delivery.id);
  });

  const notesOf = Effect.fn("TalkToDeliveries.notesOf")(function* (
    { threadId, serverId }: TalkToRegistrations.Registration,
    messages: ReadonlyArray<TalkToRegistrations.TalkToMessage>,
  ) {
    const found = yield* Effect.forEach(
      notedSenders(messages),
      (id) =>
        client.context(threadId, { serverId, participant: { id } }).pipe(
          Effect.timeoutOption(NOTE_TIMEOUT),
          Effect.map(Option.flatMap(({ data }) => Option.fromNullishOr(data.self?.joinedNote))),
          Effect.orElseSucceed(() => Option.none<string>()),
          Effect.map(Option.map((note) => [id, note] as const)),
        ),
      { concurrency: "unbounded" },
    );
    return new Map(found.flatMap(Option.toArray));
  });

  /** What the thread may have at this moment: null when it takes nothing at all now. */
  const choose = Effect.fn("TalkToDeliveries.choose")(function* (
    threadId: ThreadId,
    waiting: ReadonlyArray<TalkToRegistrations.Waiting>,
  ) {
    const registration = yield* registrations.get(threadId);
    // Its reader ends the registration of a thread that is gone.
    const thread = yield* threads.getThreadShell(threadId);
    if (registration === null || !registration.active || !isLive(thread)) return null;
    // A message must not take the place of the user's answer.
    if (thread.pendingRuntimeRequest !== null || thread.handoff?.state === "departing") return null;
    // TalkTo refused the sign-in, which this machine alone can't tell.
    if (registration.signInShown) return null;

    // What was urgent for whoever had this participant before isn't for this thread.
    const urgent = waiting.filter(({ message }) => message.urgent && !message.old);
    const { talkToWaitMinutes } = yield* settings.getSettings;
    const waited =
      waiting[0] !== undefined &&
      (yield* Clock.currentTimeMillis) - waitingSinceMs(waiting[0]) >=
        talkToWaitMinutes * MINUTE_MS;
    const chosen =
      thread.activeRunId !== null ? urgent : urgent.length > 0 || waited ? waiting : [];
    return {
      registration,
      messages: chosen.map(({ message }) => message),
      // Also with others along: a turn that starts meanwhile must not make the urgent one wait.
      urgent: urgent.length > 0,
    };
  });

  /** Hands a thread what it may have now. False when something is left for later. */
  const deliver = Effect.fn("TalkToDeliveries.deliver")(function* (
    threadId: ThreadId,
    unfinished: ReadonlyArray<TalkToRegistrations.Delivery>,
    waiting: ReadonlyArray<TalkToRegistrations.Waiting>,
  ) {
    const before = yield* choose(threadId, waiting);
    if (before === null) return false;
    // Off or signed out stops what is already here too.
    const ready = yield* client
      .ready(threadId)
      .pipe(Effect.as(true), Effect.catchTags({ TalkToError: () => Effect.succeed(false) }));
    if (!ready) return false;

    for (const delivery of unfinished) yield* dispatch(delivery);
    if (waiting.length === 0) return true;
    if (before.messages.length === 0) return false;

    const notes = yield* notesOf(
      before.registration,
      waiting.map(({ message }) => message),
    );
    // The user may have been asked something, or the thread have left, while the notes came.
    const now = yield* choose(threadId, waiting);
    if (now === null || now.messages.length === 0) return false;
    const { registration, messages, urgent } = now;
    const baseText = deliveryText({
      messages,
      notes,
      name: registration.name,
      serverName: registration.serverName,
    });
    const threadShell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const linkedEnvironments =
      managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") === undefined;
    const caller: QuoteResolver.QuoteCallerContext = {
      threadId,
      ...(threadShell?.linkOrigin === undefined
        ? {}
        : { linkOriginSessionId: threadShell.linkOrigin.sessionId }),
      linkedEnvironments,
      externalUntrusted: true,
    };
    const quoteRecords: QuoteContextRecord[] = [];
    for (const message of messages) {
      const remainingCapacity = COMPOSER_CONTEXT_MAX_RECORDS - quoteRecords.length;
      if (remainingCapacity <= 0) break;
      const scanned = yield* quoteResolver.fromText(message.body, caller).pipe(
        Effect.orElseSucceed(() => ({
          text: message.body,
          records: [] as ReadonlyArray<QuoteContextRecord>,
        })),
      );
      quoteRecords.push(...scanned.records.slice(0, remainingCapacity));
    }
    const quoted = QuoteResolver.appendQuoteReferences(baseText, quoteRecords);
    const delivery: TalkToRegistrations.Delivery = {
      id: yield* random.uuidV4(),
      threadId,
      text: quoted.text,
      ...(quoted.context === undefined ? {} : { context: quoted.context }),
      detail: deliveryDetail(messages),
      senders: sendersOf(messages),
      count: messages.length,
      urgent,
    };
    const claimed = yield* registrations.claim({
      participantId: before.registration.participantId,
      delivery,
      messageIds: messages.map((message) => message.id),
    });
    if (claimed) yield* dispatch(delivery);
    return claimed && messages.length === waiting.length;
  });

  const send = Effect.gen(function* () {
    const failing = new Map<ThreadId, { readonly failures: number; readonly retryAtMs: number }>();
    while (true) {
      const work = yield* Effect.all({
        unfinished: registrations.deliveries,
        waiting: registrations.waiting,
      }).pipe(
        recover((cause) =>
          Effect.logWarning("talkto.waiting-not-read", { cause }).pipe(Effect.as(null)),
        ),
      );
      const unfinished = Map.groupBy(work?.unfinished ?? [], (each) => each.threadId);
      const waiting = Map.groupBy(work?.waiting ?? [], (each) => each.threadId);
      const done = yield* Effect.forEach(
        new Set([...unfinished.keys(), ...waiting.keys()]),
        Effect.fnUntraced(function* (threadId) {
          const failed = failing.get(threadId);
          if (failed !== undefined && failed.retryAtMs > (yield* Clock.currentTimeMillis)) {
            return false;
          }
          return yield* deliver(
            threadId,
            unfinished.get(threadId) ?? [],
            waiting.get(threadId) ?? [],
          ).pipe(
            Effect.tap(() => Effect.sync(() => failing.delete(threadId))),
            recover(
              Effect.fnUntraced(function* (cause) {
                const failures = failed?.failures ?? 0;
                failing.set(threadId, {
                  failures: failures + 1,
                  retryAtMs:
                    (yield* Clock.currentTimeMillis) + growingPause(failures, MAX_PAUSE_MS),
                });
                if (failures === 0) {
                  yield* Effect.logWarning("talkto.not-delivered-yet", { threadId, cause });
                }
                return false;
              }),
            ),
          );
        }),
        { concurrency: THREADS_AT_ONCE },
      );
      const nextArrival = Queue.take(arrived);
      yield* work === null || done.includes(false)
        ? nextArrival.pipe(Effect.timeoutOption(HELD_CHECK))
        : nextArrival;
    }
  });

  const follow = Effect.fn("TalkToDeliveries.follow")((threadId: ThreadId) =>
    FiberMap.run(followed, threadId, withoutParentSpan(receive(threadId))).pipe(Effect.asVoid),
  );

  yield* forkParked(send);
  yield* forkParked(
    registrations.active.pipe(
      Effect.flatMap(Effect.forEach(({ threadId }) => follow(threadId), { discard: true })),
      Effect.tapCause((cause) => Effect.logWarning("talkto.registrations-not-read", { cause })),
      Effect.retry({ schedule: Schedule.spaced("30 seconds"), times: 20 }),
    ),
  );

  return TalkToDeliveries.of({
    follow,
    unfollow: Effect.fn("TalkToDeliveries.unfollow")((threadId) =>
      FiberMap.remove(followed, threadId),
    ),
  });
});

export const layer = Layer.effect(TalkToDeliveries, make);
