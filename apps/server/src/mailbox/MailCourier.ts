import {
  type EnvironmentId,
  MAIL_ANSWERS_WAIT_MAX_SECONDS,
  type MailAnswersRequest,
  type MailAnswersResponse,
  type MailFileProgress,
  type MailId,
  MailMessageId,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

import { forkParked } from "../serverActivation.ts";
import type { MailCarrier, MailRefusedError } from "./mailCarrier.ts";
import * as MailCarriers from "./MailCarriers.ts";
import * as OutboxFiles from "./OutboxFiles.ts";
import * as OutboxStore from "./OutboxStore.ts";

const ASKS_PER_REQUEST = 500;
const LONGEST_PAUSE_MS = 60_000;
const PAUSE_BETWEEN_ASKS = Duration.seconds(1);
const REFUSED_MAIL_PAUSE = Duration.minutes(5);
const FILE_HELD_BACK_PAUSE = Duration.minutes(5);

type Next = "again" | "until_change" | Duration.Duration;

const growingPause = (failures: number) =>
  Duration.millis(Math.min(LONGEST_PAUSE_MS, 1_000 * 2 ** failures));

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const whatIsAsked = (asks: MailAnswersRequest["asks"]) =>
  asks.slice(0, ASKS_PER_REQUEST).map(({ mailId, after, closedAt, waitingReplyId }) => ({
    mailId,
    after,
    closedAt,
    waitingReplyId,
  }));

interface FileOnItsWay {
  readonly offset: number;
  readonly failures: number;
  readonly notBefore: number;
}

const NOT_STARTED: FileOnItsWay = { offset: 0, failures: 0, notBefore: 0 };

const make = Effect.gen(function* () {
  const store = yield* OutboxStore.OutboxStore;
  const files = yield* OutboxFiles.OutboxFiles;
  const carriers = yield* MailCarriers.MailCarriers;

  const keepGoing = Effect.fn("MailCourier.keepGoing")(function* <E>(
    what: string,
    once: Effect.Effect<Next, E>,
  ) {
    const changes = yield* store.changes;
    let failures = 0;
    while (true) {
      const next = yield* once.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          const log = failures === 0 ? Effect.logWarning : Effect.logDebug;
          return log(`the mail courier will try again: ${what}`, cause).pipe(Effect.as(null));
        }),
      );
      if (next === null) {
        yield* Effect.sleep(growingPause(failures));
        failures++;
        continue;
      }
      failures = 0;
      if (next === "again") continue;
      const change = PubSub.take(changes);
      yield* next === "until_change" ? change : Effect.timeoutOption(change, next);
    }
  }, Effect.scoped);

  const lost = Effect.fn("MailCourier.lost")(function* (
    mailbox: EnvironmentId,
    mailIds: ReadonlyArray<MailId>,
  ) {
    const now = yield* nowIso;
    yield* Effect.logWarning("the mailbox no longer has mail it had taken", { mailIds });
    yield* store.lost(mailbox, mailIds, now).pipe(store.change("courier.lost"));
  });

  const sending = new Set<MailMessageId>();
  const send = Effect.fn("MailCourier.send")(function* (
    carrier: MailCarrier,
    { id: messageId, mailId, message }: OutboxStore.OutgoingSaid,
  ) {
    const now = yield* nowIso;
    const mail = yield* store
      .startSending(mailId, messageId, now)
      .pipe(store.keep("courier.startSending"));
    if (mail === null) return null;
    const { envelope, key } = mail;
    const { by: _, files: attached, ...said } = message;
    return messageId === MailMessageId.make(mailId)
      ? { ...(yield* carrier.deliver({ envelope, key })), seq: 1 }
      : yield* carrier.writeBack({ mailId, key, message: said, files: attached });
  });

  const sayOne = Effect.fn("MailCourier.sayOne")(function* (
    carrier: MailCarrier,
    said: OutboxStore.OutgoingSaid,
  ) {
    const messageId = said.id;
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => sending.add(messageId)),
      () => send(carrier, said),
      () => Effect.sync(() => sending.delete(messageId)),
    );
    if (result === null) return;
    yield* store
      .delivered(messageId, result, yield* nowIso)
      .pipe(store.change("courier.delivered"));
    if ("disposition" in result && result.disposition === "cancelled") yield* files.drop(messageId);
  });

  const afterRefusal = Effect.fn("MailCourier.afterRefusal")(function* (
    mailbox: EnvironmentId,
    { id: messageId, mailId }: OutboxStore.OutgoingSaid,
    { refused, replyRefused }: MailRefusedError,
  ) {
    if (refused === "mail_not_found") {
      yield* lost(mailbox, [mailId]);
      return "next_mail" as const;
    }
    if (
      refused === "mail_closed" ||
      refused === "message_id_reused" ||
      (refused === "invalid_mail" && replyRefused)
    ) {
      yield* store.refused(messageId, yield* nowIso).pipe(store.change("courier.refused"));
      yield* files.drop(messageId);
      return "next_message" as const;
    }
    yield* Effect.logWarning("the mailbox can't take this message", { mailId, refused });
    return "too_old" as const;
  });

  const say = Effect.fn("MailCourier.say")(
    function* (mailbox: EnvironmentId) {
      const carrier = carriers.to(mailbox);
      const waiting = yield* store.toSay(mailbox).pipe(store.read("courier.toSay"));
      let isTooOld = false;
      for (const [mailId, ofMail] of Map.groupBy(waiting, (said) => said.mailId)) {
        for (const said of ofMail) {
          const went = yield* sayOne(carrier, said).pipe(
            Effect.as("next_message" as const),
            Effect.catchTags({
              MailRefusedError: (error) => afterRefusal(mailbox, said, error),
              MailboxAwayError: (error) =>
                error.reason === "mailbox_too_old" && said.message.deliverAt !== undefined
                  ? Effect.succeed("too_old" as const)
                  : Effect.fail(error),
            }),
            (saying) => store.alone(mailId, saying),
          );
          if (went === "too_old") isTooOld = true;
          if (went !== "next_message") break;
        }
      }
      const closing = yield* store.pendingDone(mailbox).pipe(store.read("courier.pendingDone"));
      for (const { id: mailId } of closing) {
        yield* Effect.gen(function* () {
          const mail = yield* store.mail(mailId).pipe(store.read("courier.pendingDoneMail"));
          if (
            mail === null ||
            mail.lostAt !== null ||
            mail.closing !== null ||
            mail.agentDone?.state !== "pending"
          ) {
            return;
          }
          const { after } = mail.agentDone;
          const result = yield* carrier.done({ mailId, key: mail.key, after }).pipe(
            Effect.catchTags({
              MailRefusedError: ({ refused }) =>
                refused === "mail_not_found"
                  ? lost(mailbox, [mailId]).pipe(Effect.as(null))
                  : store
                      .clearAgentDone(mailId)
                      .pipe(store.change("courier.doneRefused"), Effect.as(null)),
              MailboxAwayError: (error) =>
                error.reason === "mailbox_too_old"
                  ? Effect.logWarning("the mailbox is too old to close mail with done", {
                      mailId,
                    }).pipe(
                      Effect.andThen(
                        store.clearAgentDone(mailId).pipe(store.change("courier.doneTooOld")),
                      ),
                      Effect.as(null),
                    )
                  : Effect.fail(error),
            }),
          );
          if (result === null) return;
          if (result.outcome === "done") {
            yield* store
              .finishAgentDone(mailId, after, result.closedAt)
              .pipe(store.change("courier.done"));
          } else {
            yield* Effect.logInfo("the mailbox refused a queued done", {
              mailId,
              reason: result.reason,
            });
            yield* store.clearAgentDone(mailId).pipe(store.change("courier.doneRefused"));
          }
        }).pipe((running) => store.alone(mailId, running));
      }
      const arrivals = yield* store.arrivals(mailbox).pipe(store.read("courier.arrivals"));
      for (const some of Arr.chunksOf(arrivals, ASKS_PER_REQUEST)) {
        yield* carrier.answers({ asks: [], arrivals: some, waitSeconds: 0 });
        yield* store
          .arrivalsReported(
            some.map(({ messageId }) => messageId),
            yield* nowIso,
          )
          .pipe(store.keep("courier.arrivalsReported"));
      }
      const waits = yield* store.waits(mailbox).pipe(store.read("courier.waits"));
      let ignoresWaits = false;
      for (const some of Arr.chunksOf(waits, ASKS_PER_REQUEST)) {
        const { tookWaits } = yield* carrier.answers({
          asks: [],
          arrivals: [],
          waits: some,
          waitSeconds: 0,
        });
        if (tookWaits !== true) {
          ignoresWaits = true;
          break;
        }
        yield* store.waitsReported(some, yield* nowIso).pipe(store.keep("courier.waitsReported"));
      }
      yield* store.reached(mailbox, isTooOld ? "mailbox_too_old" : null);
      return isTooOld || ignoresWaits ? REFUSED_MAIL_PAUSE : ("until_change" as const);
    },
    (saying, mailbox) =>
      Effect.tapErrorTag(saying, "MailboxAwayError", ({ reason }) =>
        store.reached(mailbox, reason),
      ),
  );

  const fileIsThere = Effect.fn("MailCourier.fileIsThere")(function* ({
    mailId,
    sha256,
  }: OutboxStore.WaitingFile) {
    const whole = yield* store
      .fileDone(mailId, sha256, yield* nowIso)
      .pipe(store.change("courier.fileDone"));
    yield* Effect.forEach(whole, files.drop, { discard: true });
  });

  const filesTo = (mailbox: EnvironmentId) => {
    const carrier = carriers.to(mailbox);
    const onTheirWay = new Map<string, FileOnItsWay>();
    const keyOf = ({ mailId, sha256 }: OutboxStore.WaitingFile) => `${mailId}/${sha256}`;
    const wayOf = (file: OutboxStore.WaitingFile) => onTheirWay.get(keyOf(file)) ?? NOT_STARTED;

    const goOn = Effect.fn("MailCourier.fileWentOn")(function* (
      file: OutboxStore.WaitingFile,
      { state, receivedBytes }: Pick<MailFileProgress, "state" | "receivedBytes">,
    ) {
      if (state === "here") {
        onTheirWay.delete(keyOf(file));
        return yield* fileIsThere(file);
      }
      const now = yield* Clock.currentTimeMillis;
      const before = wayOf(file);
      const failures = receivedBytes > before.offset ? 0 : before.failures + 1;
      const pause =
        state === "left_with_sender"
          ? FILE_HELD_BACK_PAUSE
          : failures === 0
            ? Duration.zero
            : growingPause(failures);
      onTheirWay.set(keyOf(file), {
        offset: receivedBytes,
        failures,
        notBefore: now + Duration.toMillis(pause),
      });
    });

    const sendNext = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const waiting = yield* store.filesToSend(mailbox).pipe(store.read("courier.filesToSend"));
      const file = waiting.find((each) => wayOf(each).notBefore <= now);
      if (file === undefined) {
        if (waiting.length === 0) return "until_change" as const;
        const soonest = Math.min(...waiting.map((each) => wayOf(each).notBefore));
        return Duration.millis(soonest - now);
      }
      const { mailId, key, sha256, messageId } = file;
      const { offset } = wayOf(file);
      const path = files.pathOf(messageId, sha256);
      yield* carrier.sendFile({ mailId, key, sha256, path, offset }).pipe(
        Effect.flatMap((progress) => goOn(file, progress)),
        Effect.catchTags({
          MailRefusedError: ({ refused, file: progress }) =>
            refused === "mail_not_found"
              ? lost(mailbox, [mailId])
              : goOn(file, progress ?? { state: "arriving", receivedBytes: 0 }),
        }),
      );
      return "again" as const;
    }).pipe(Effect.withSpan("MailCourier.sendFiles"));
    return { sendNext };
  };

  const ask = (mailbox: EnvironmentId) => {
    const carrier = carriers.to(mailbox);
    let turn = 0;

    const takeNews = Effect.fn("MailCourier.takeNews")(function* ({
      mails,
      notFound,
    }: MailAnswersResponse) {
      if (mails.length > 0) {
        const cancelled = yield* store
          .takeNews(mailbox, mails, yield* nowIso)
          .pipe(store.change("courier.takeNews"));
        yield* Effect.forEach(cancelled, files.drop, { discard: true });
      }
      if (notFound.length > 0) yield* lost(mailbox, notFound);
      return mails.length > 0 || notFound.length > 0;
    });

    return Effect.gen(function* () {
      const changes = yield* store.changes;
      const readAsks = store.asks(mailbox, sending).pipe(store.read("courier.asks"));
      const [moving, ...others] = Arr.chunksOf(yield* readAsks, ASKS_PER_REQUEST);
      if (moving === undefined) return "until_change" as const;
      const other = others[turn++ % Math.max(1, others.length)];
      if (other !== undefined) {
        yield* takeNews(
          yield* carrier.answers({
            takesSignatures: true,
            asks: other,
            arrivals: [],
            waitSeconds: 0,
          }),
        );
      }
      const asked = whatIsAsked(moving);
      const asksChanged = Effect.gen(function* () {
        while (Equal.equals(whatIsAsked(yield* readAsks), asked)) yield* PubSub.take(changes);
        return null;
      });
      const news = yield* Effect.raceFirst(
        carrier.answers({
          takesSignatures: true,
          asks: moving,
          arrivals: [],
          waitSeconds: MAIL_ANSWERS_WAIT_MAX_SECONDS,
        }),
        asksChanged,
      );
      if (news === null) return "again" as const;
      return (yield* takeNews(news)) ? ("again" as const) : PAUSE_BETWEEN_ASKS;
    }).pipe(Effect.scoped, Effect.withSpan("MailCourier.ask"));
  };

  const carrying = yield* FiberMap.make<string>();
  const carryToEveryMailbox = Effect.gen(function* () {
    const mailboxes = yield* store.mailboxes.pipe(store.read("courier.mailboxes"));
    for (const mailbox of mailboxes) {
      for (const [what, once] of [
        ["say", say(mailbox)],
        ["files", filesTo(mailbox).sendNext],
        ["ask", ask(mailbox)],
      ] as const) {
        const key = `${what} ${mailbox}`;
        yield* FiberMap.run(carrying, key, keepGoing(key, once), { onlyIfMissing: true });
      }
    }
    return "until_change" as const;
  });

  yield* forkParked(keepGoing("mailboxes", carryToEveryMailbox));
});

export const layer = Layer.effectDiscard(make);
