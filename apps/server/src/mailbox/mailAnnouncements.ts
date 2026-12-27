import { mailAgentName, mailDesktopActive, type MailSummary } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";

import * as MailDevices from "./MailDevices.ts";
import * as MailPush from "./MailPush.ts";
import { stripNotificationMarkdown } from "./mailPushCrypto.ts";
import { agentMessagesOf } from "./mailRecord.ts";
import * as MailStore from "./MailStore.ts";

const WEB_PUSH_LIFETIME = 60 * 60 * 1000;
const BADGE_DELAY = 3_000;
const CLEARS_PER_PUSH = 64;

export const waitsForUser = (mail: MailSummary) => mail.status.state === "open";

export const announceMail = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const devices = yield* MailDevices.MailDevices;
  const web = yield* MailPush.MailPush;
  const subscription = yield* store.changes;

  const waiting = store.inQueue.pipe(
    Effect.map(({ mails }) => new Map(mails.filter(waitsForUser).map((mail) => [mail.id, mail]))),
    store.read("mailbox.waiting"),
  );

  const notifyBrowser = Effect.fn("Mailbox.notifyBrowser")(function* (
    notice: MailStore.PendingNotice,
    openCount: number,
    progress: MailPush.MailNoticeProgress,
  ) {
    const now = yield* DateTime.now;
    if (now.epochMilliseconds > Date.parse(notice.queuedAt) + WEB_PUSH_LIFETIME) return false;
    const record = yield* store
      .load(notice.mailId, DateTime.formatIso(now))
      .pipe(store.read("mailbox.notify"));
    if (record.opened) return false;
    const { kind, title } = record.envelope.draft;
    const agentMessages = agentMessagesOf(record);
    const body =
      agentMessages.length === 1 && record.written !== null
        ? record.written.message
        : (agentMessages.at(-1)?.body ?? "");
    const { reached } = yield* web.notify(
      {
        mailId: notice.mailId,
        kind,
        title: record.written?.title ?? title,
        message: stripNotificationMarkdown(body),
        openCount,
      },
      progress,
    );
    return reached + notice.reached.length > 0;
  });

  const announce = Effect.fn("Mailbox.announce")(function* (
    notice: MailStore.PendingNotice,
    readWaiting: typeof waiting,
  ) {
    const { mailId, eventId, reached, phase } = notice;
    const { notifications, reconnecting, badges } = yield* devices.current;
    const active = mailDesktopActive(notifications);
    if (active || (phase === "desktop" && reconnecting)) {
      if (phase !== "desktop")
        yield* store.holdNotice(eventId, "desktop").pipe(store.keep("mailbox.holdNotice"));
      return;
    }

    const pending = store.noticePending(eventId).pipe(store.read("mailbox.noticePending"));
    const mails = yield* readWaiting;
    const mail = mails.get(mailId);
    if (!mail || mail.opened || !(yield* pending)) return;

    const noteReached = (endpoint: string) =>
      store.noticeReached(eventId, endpoint).pipe(store.keep("mailbox.noticeReached"));
    let sentToPhone = reached.some((id) => id.startsWith("iphone:"));
    let sentToBrowser = reached.some((id) => !id.startsWith("iphone:"));
    if (!sentToBrowser && notifications.hasApnsKey && badges.size > 0) {
      const stillWanted = Effect.gen(function* () {
        if (!(yield* pending)) return false;
        return !mailDesktopActive((yield* devices.current).notifications);
      });
      const outcomes = yield* Effect.forEach(
        [...badges.keys()].filter((id) => !reached.includes(`iphone:${id}`)),
        (id) =>
          devices
            .send(
              id,
              { mailId, badge: mails.size, sender: mailAgentName(mail.origin) },
              stillWanted,
            )
            .pipe(
              Effect.tap((result) =>
                result === "sent" ? noteReached(`iphone:${id}`) : Effect.void,
              ),
            ),
        { concurrency: 4 },
      );
      if (outcomes.includes("cancelled")) return;
      sentToPhone ||= outcomes.includes("sent");
    } else if (
      !sentToPhone &&
      phase === "pending" &&
      !notifications.devices.some((device) => device.enabled)
    ) {
      const noDevices = devices.current.pipe(
        Effect.map(({ notifications }) => !notifications.devices.some((device) => device.enabled)),
      );
      sentToBrowser = yield* notifyBrowser(notice, mails.size, {
        reached,
        onReached: (endpoint) =>
          noteReached(endpoint).pipe(
            Effect.catch(() => Effect.logWarning("Couldn't record a web push.")),
          ),
        stillWanted: pending.pipe(
          Effect.flatMap((wanted) => (wanted ? noDevices : Effect.succeed(false))),
          Effect.orElseSucceed(() => false),
        ),
      });
      if (!sentToBrowser && !(yield* noDevices)) return;
    }
    yield* Effect.gen(function* () {
      if (!(yield* store.noticePending(eventId))) return;
      if (sentToPhone || sentToBrowser)
        yield* store.event(mailId, "notified", DateTime.formatIso(yield* DateTime.now));
      if (sentToPhone) yield* store.holdNotice(eventId, "sent");
      else yield* store.noticeGiven(eventId);
    }).pipe(store.keep("mailbox.noticeGiven"));
  });

  let clearAt: number | null = null;
  const scan = Effect.gen(function* () {
    const notices = yield* store.notices.pipe(store.read("mailbox.notices"));
    const clears = notices.filter((notice) => notice.phase === "clear");
    const pending = notices.filter((notice) => notice.phase !== "clear");
    const { notifications, badges } = yield* devices.current;
    if (!mailDesktopActive(notifications) || pending.some(({ phase }) => phase !== "desktop")) {
      const readWaiting = yield* Effect.cached(waiting);
      yield* Effect.forEach(pending, (notice) => announce(notice, readWaiting), {
        discard: true,
        concurrency: 4,
      });
    }

    const forgetClears = Effect.forEach(clears, ({ eventId }) => store.noticeGiven(eventId), {
      discard: true,
    }).pipe(store.keep("mailbox.clearNotices"));
    if (notifications.hasApnsKey && badges.size > 0) {
      const badge = (yield* waiting).size;
      const targets = [...badges].flatMap(([id, prior]) => {
        const clearedMailIds = clears
          .filter(({ reached }) => reached.includes(`iphone:${id}`))
          .map(({ mailId }) => mailId);
        return clearedMailIds.length || prior > badge ? [{ id, clearedMailIds }] : [];
      });
      if (targets.length) {
        const now = yield* Clock.currentTimeMillis;
        clearAt ??= now + BADGE_DELAY;
        if (now < clearAt) return clearAt - now;
        for (const { id, clearedMailIds } of targets) {
          const batches = clearedMailIds.length
            ? Arr.chunksOf(clearedMailIds, CLEARS_PER_PUSH)
            : [[]];
          for (const batch of batches) {
            yield* devices.send(id, { badge, clearedMailIds: batch }, Effect.succeed(true));
          }
        }
      }
    }
    clearAt = null;
    if (clears.length) yield* forgetClears;
    return null;
  });
  return yield* scan.pipe(
    Effect.flatMap((delay) =>
      delay === null
        ? PubSub.take(subscription)
        : PubSub.take(subscription).pipe(Effect.timeoutOption(delay), Effect.asVoid),
    ),
    Effect.catchCause(() =>
      Effect.logWarning("The mailbox couldn't announce a mail.").pipe(
        Effect.andThen(Effect.sleep("5 seconds")),
      ),
    ),
    Effect.forever,
  );
});
