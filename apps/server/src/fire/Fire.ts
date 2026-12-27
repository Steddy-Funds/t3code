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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { keepDelivering } from "../mailbox/deliveryLoop.ts";
import type { FireRetireInput } from "../mcp/toolkits/fire/tools.ts";
import { forkParked } from "../serverActivation.ts";
import * as DeliveryOutbox from "./DeliveryOutbox.ts";
import type { Attempt } from "./DeliveryOutbox.ts";
import * as FirePeers from "./FirePeers.ts";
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

const focusOf = (attempt: Attempt, message: Source["message"]) =>
  attempt.focus &&
  message.text.slice(attempt.focus.start, attempt.focus.start + attempt.focus.length);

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

const make = Effect.gen(function* () {
  const threads = yield* FireThreads.make;
  const peers = yield* FirePeers.make(threads);
  const outbox = yield* DeliveryOutbox.make;
  const lock = yield* KeyedLock.make<ThreadId>();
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
        () => Effect.succeed({ leftRunning: true }),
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
    if (
      previous?.started &&
      !previous.leftRunning &&
      (previous.state === "sent" || previous.movedTo === delivery.id)
    ) {
      const retired = yield* Effect.result(retire(source, previous, delivery.to));
      if (Result.isFailure(retired)) return;
      if (retired.success) yield* threads.record(attempt.source, delivery, previous.id, true);
    }
    yield* outbox.remove(delivery.id);
  });

  const complete = Effect.fn("Fire.complete")(function* (attempt: Attempt, source: Source) {
    const { id, replaces } = attempt;
    const current = source.fired.deliveries.find((item) => item.id === id);
    if (current && current.state !== "held") {
      if (attempt.received && replaces) yield* finishMove(attempt, source, current);
      else yield* outbox.remove(id);
      return current;
    }
    const focus = focusOf(attempt, source.message);
    const received =
      attempt.received === undefined
        ? yield* Effect.result(sendToDestination(attempt, source, focus))
        : Result.succeed(attempt.received);
    if (Result.isFailure(received)) {
      const { failure } = received;
      if (failure.reason === "unavailable") {
        if (current) return current;
        const held = deliveryOf(attempt, focus, "held", yield* pendingTitle(attempt));
        yield* threads.record(attempt.source, held);
        return held;
      }
      if (current || failure.reason === "not-found" || failure.signedOnly) {
        const rejected = deliveryOf(attempt, focus, "failed", yield* pendingTitle(attempt));
        yield* threads.record(attempt.source, rejected);
      }
      yield* outbox.remove(id);
      return yield* failure;
    }
    const delivered = { ...attempt, received: received.success };
    const delivery = deliveryOf(delivered, focus, "sent");
    if (!attempt.received) yield* outbox.save(delivered);
    yield* threads.record(attempt.source, delivery, replaces);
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

  yield* forkParked(
    keepDelivering({
      changes: outbox.changes,
      waiting: outbox.waiting.pipe(Effect.map((ready) => ({ ready, nextAt: null }))),
      deliverAll: retry,
      undelivered: "Couldn't finish delivering a fired message.",
    }),
  );

  const start = Effect.fn("Fire.start")(function* (
    source: Source,
    input: FireDeliverInput,
    replaces?: FireDeliveryId,
  ) {
    const { to, focus, note, screenshots, show } = input;
    const count = firedScreenshots(source.message).length;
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
    const { threadId } = source.by;
    if ("sameAsFiredThreadId" in to)
      return yield* refused("Same-target follow is not implemented yet.");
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
    if (current) return current;
    const pending = yield* outbox.get(id);
    if (pending) return yield* complete(pending, source);
    if (replaces && (yield* outbox.moving(replaces))) {
      return yield* refused("This message is already moving to another thread.");
    }
    const candidates = input.candidates && (yield* Effect.forEach(input.candidates, candidate));
    const remote = environmentId !== here;
    const attempt: Attempt = {
      id,
      source: threadId,
      environmentId,
      to,
      ...(note && { note }),
      ...(candidates && { candidates }),
      ...(replaces && { replaces }),
      ...(screenshots && { screenshots: { passed: screenshots, of: count } }),
      ...(show && { show }),
      ...(focus && { focus: { start: source.message.text.indexOf(focus), length: focus.length } }),
      at: DateTime.formatIso(yield* DateTime.now),
      ...(remote && { incarnation: yield* peers.incarnation(environmentId) }),
      ...(remote && !("threadId" in to) && { protocol: yield* peers.protocol(environmentId) }),
    };
    yield* outbox.save(attempt);
    return yield* complete(attempt, source);
  }, Effect.ensuring(outbox.wake));

  const deliver = Effect.fn("Fire.deliver")(function* (
    threadId: ThreadId,
    input: FireDeliverInput,
  ) {
    const delivery = yield* lock.withLock(
      threadId,
      threads.source(threadId).pipe(Effect.flatMap((source) => start(source, input))),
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
          previous.id,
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
