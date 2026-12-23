/**
 * Brings what somebody writes on a thread's page into that thread. The hosted command keeps the
 * feed; `--after <position>` tells it that everything up to there is saved here, and it stops
 * delivering for as long as this server keeps asking. So a position goes out only once it is
 * saved together with its messages, and a failing command is asked again within a minute.
 */
import {
  CommandId,
  MessageId,
  NonNegativeInt,
  type OrchestrationV2ThreadShell,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as HostedSiteMessages from "../persistence/HostedSiteMessages.ts";
import { forkParked } from "../serverActivation.ts";
import * as HostedCommand from "./HostedCommand.ts";

const WAIT_SECONDS = 25;
const EVENTS_TIMEOUT = Duration.seconds(60);
const LAST_CALL_TIMEOUT = Duration.seconds(30);
/** Keeps a command that ignores `--wait` from being started without a break. */
const PAUSE_BETWEEN_CALLS = Duration.seconds(1);
const MAX_ASK_PAUSE_MS = 60_000;

/** How often a held message looks whether its thread's question was answered. */
const HELD_CHECK = Duration.seconds(5);
const MAX_SEND_PAUSE_MS = 5 * 60_000;

const Feed = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      key: TrimmedNonEmptyString,
      site: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
      threads: Schema.Array(ThreadId),
      text: Schema.String,
    }),
  ),
  last: NonNegativeInt,
});

/** 1 s, 2 s, 4 s and so on, up to `maxMs`. */
const growingPause = (failures: number, maxMs: number) => Math.min(maxMs, 1_000 * 2 ** failures);

type Reception = "deliver" | "hold" | { readonly drop: string };

const receptionOf = (thread: OrchestrationV2ThreadShell | null): Reception => {
  if (thread === null) return { drop: "is not on this server" };
  if (thread.deletedAt !== null) return { drop: "is deleted" };
  if (thread.archivedAt !== null) return { drop: "is archived" };
  if (thread.handoff?.state === "departed") return { drop: "moved to another machine" };
  // The page must not take the place of the user's answer.
  if (thread.pendingRuntimeRequest !== null || thread.handoff?.state === "departing") return "hold";
  return "deliver";
};

const make = Effect.gen(function* () {
  const command = yield* HostedCommand.HostedCommand;
  const messages = yield* HostedSiteMessages.HostedSiteMessagesRepository;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const arrived = yield* Queue.sliding<void>(1);

  const ask = Effect.fn("HostedSiteComments.ask")(function* (prefix: HostedCommand.HostedPrefix) {
    const position = yield* messages.position;
    const answer = yield* command.call(Feed, {
      prefix,
      args:
        position === null
          ? ["events"]
          : ["events", "--after", String(position), "--wait", String(WAIT_SECONDS)],
      timeout: EVENTS_TIMEOUT,
    });
    yield* messages
      .save({
        // Without a position the answer only says where the feed is now.
        messages:
          position === null
            ? []
            : answer.messages.flatMap(({ threads: threadIds, ...message }) =>
                threadIds.map((threadId) => ({
                  ...message,
                  threadId,
                  text: message.text.slice(0, PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
                })),
              ),
        position: answer.last,
        nowMs: yield* Clock.currentTimeMillis,
      })
      .pipe(Effect.andThen(Queue.offer(arrived, undefined)), Effect.uninterruptible);
  });

  const keepAsking = Effect.fnUntraced(function* (prefix: HostedCommand.HostedPrefix) {
    let failures = 0;
    let lastFailure: string | null = null;
    while (true) {
      const failure = yield* ask(prefix).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      if (failure !== null && failure !== lastFailure) {
        yield* Effect.logWarning("page comments were not read", { detail: failure });
      }
      lastFailure = failure;
      yield* Effect.sleep(
        failure === null
          ? PAUSE_BETWEEN_CALLS
          : Duration.millis(growingPause(failures, MAX_ASK_PAUSE_MS)),
      );
      failures = failure === null ? 0 : failures + 1;
    }
  });

  /**
   * Says what is saved here, and that nobody asks after this. What its answer holds is left to
   * the command, which delivers it from here on.
   */
  const lastCall = Effect.fn("HostedSiteComments.lastCall")(
    function* (prefix: HostedCommand.HostedPrefix) {
      const position = yield* messages.position;
      if (position === null) return;
      yield* command.call(Feed, {
        prefix,
        args: ["events", "--after", String(position)],
        timeout: LAST_CALL_TIMEOUT,
      });
    },
    Effect.catch((error) =>
      Effect.logWarning("the last call for page comments failed", { detail: error.message }),
    ),
  );

  const receive = Effect.gen(function* () {
    let asking: {
      readonly prefix: HostedCommand.HostedPrefix;
      readonly fiber: Fiber.Fiber<never>;
    } | null = null;
    yield* command.prefixes.pipe(
      Stream.runForEach((prefix) =>
        Effect.gen(function* () {
          const before = asking;
          asking = null;
          if (before !== null) yield* Fiber.interrupt(before.fiber);
          if (prefix.length > 0) {
            asking = { prefix, fiber: yield* Effect.forkScoped(keepAsking(prefix)) };
          } else if (before !== null) {
            yield* lastCall(before.prefix);
          }
        }),
      ),
    );
  }).pipe(Effect.scoped);

  const deliver = Effect.fn("HostedSiteComments.deliver")(function* (
    message: HostedSiteMessages.WaitingMessage,
  ) {
    const reception = receptionOf(yield* threads.getThreadShell(message.threadId));
    if (reception === "hold") return false;
    if (reception !== "deliver") {
      yield* Effect.logInfo(`a page comment was dropped: its thread ${reception.drop}`, {
        threadId: message.threadId,
        site: message.site,
      });
      yield* messages.finish(message);
      return true;
    }
    const id = `hosted-page:${message.threadId}:${message.key}`;
    yield* threads
      .dispatch({
        type: "message.dispatch",
        // The same id again after a crash finds the first send's receipt, not a second message.
        commandId: CommandId.make(`server:${id}:${message.refusals}`),
        messageId: MessageId.make(`message:${id}`),
        threadId: message.threadId,
        createdBy: "agent",
        creationSource: "server",
        text: message.text,
        attachments: [],
        notification: {
          source: { kind: "hosted_page", site: message.site, url: message.url },
          outcome: "updated",
          summary: `Page input from ${message.site}`,
          detail: message.text,
        },
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(
        // A refusal is kept under its id, so the next try needs a new one.
        Effect.tapError((error) =>
          error._tag === "OrchestratorCommandPreviouslyRejectedError"
            ? messages.countRefusal(message)
            : Effect.void,
        ),
      );
    yield* messages.finish(message);
    return true;
  });

  const send = Effect.gen(function* () {
    const failing = new Map<ThreadId, { readonly failures: number; readonly retryAtMs: number }>();
    while (true) {
      const waiting = yield* messages.waiting.pipe(
        Effect.catch((error) =>
          Effect.logWarning("waiting page comments were not read", { detail: error.message }).pipe(
            Effect.as(null),
          ),
        ),
      );
      let left = waiting === null;
      // One thread's messages arrive in order, and never wait for another thread's.
      for (const [threadId, ofThread] of Map.groupBy(waiting ?? [], (each) => each.threadId)) {
        const failed = failing.get(threadId);
        if (failed !== undefined && failed.retryAtMs > (yield* Clock.currentTimeMillis)) {
          left = true;
          continue;
        }
        const allSent = yield* Effect.gen(function* () {
          for (const message of ofThread) {
            if (!(yield* deliver(message))) return false;
          }
          return true;
        }).pipe(
          Effect.tap(() => Effect.sync(() => failing.delete(threadId))),
          Effect.catch((error) =>
            Effect.gen(function* () {
              const failures = failed?.failures ?? 0;
              failing.set(threadId, {
                failures: failures + 1,
                retryAtMs:
                  (yield* Clock.currentTimeMillis) + growingPause(failures, MAX_SEND_PAUSE_MS),
              });
              if (failures === 0) {
                yield* Effect.logWarning("a page comment was not delivered yet", {
                  threadId,
                  detail: error.message,
                });
              }
              return false;
            }),
          ),
        );
        if (!allSent) left = true;
      }
      const nextArrival = Queue.take(arrived);
      yield* left ? nextArrival.pipe(Effect.timeoutOption(HELD_CHECK)) : nextArrival;
    }
  });

  yield* forkParked(send);
  yield* forkParked(receive);
});

export const layerWith = Layer.effectDiscard(make);

export const layer = layerWith.pipe(
  Layer.provide(HostedCommand.layer),
  Layer.provide(HostedSiteMessages.layer),
);
