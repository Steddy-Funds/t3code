import { mailAgentName, type MailDesktopNotice, mailNeedsAttention } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";

import * as MailDevices from "./MailDevices.ts";
import * as MailPush from "./MailPush.ts";
import { stripNotificationMarkdown } from "./mailPushCrypto.ts";
import { agentMessagesOf } from "./mailRecord.ts";
import * as MailStore from "./MailStore.ts";

const WEB_PUSH_LIFETIME = 60 * 60 * 1000;
const RECEIPT_WAIT = 30_000;
const BADGE_DELAY = 3_000;
const CLEARS_PER_PUSH = 64;

interface Delivery {
  readonly desktops: Map<string, { socket: symbol; until: number; active: boolean }>;
  readonly failed: Map<string, number>;
  readonly cleared: Set<string>;
  attemptedWeb: boolean;
}

const newDelivery = (): Delivery => ({
  desktops: new Map(),
  failed: new Map(),
  cleared: new Set(),
  attemptedWeb: false,
});

type Targets = Effect.Success<MailDevices.MailDevices["Service"]["current"]>;

function availablePhones({ notifications, badges, phoneRevision }: Targets, delivery: Delivery) {
  return notifications.hasApnsKey
    ? [...badges.keys()].filter((id) => delivery.failed.get(id) !== phoneRevision)
    : [];
}

function awaitingDesktop(targets: Targets, delivery: Delivery, now: number) {
  return targets.notifications.devices.some((device) => {
    if (device.kind !== "desktop" || !device.enabled || !device.active) return false;
    const attempt = delivery.desktops.get(device.id);
    return !attempt || attempt.socket !== targets.sockets.get(device.id) || attempt.until > now;
  });
}

export const announceMail = Effect.gen(function* () {
  const store = yield* MailStore.MailStore;
  const devices = yield* MailDevices.MailDevices;
  const web = yield* MailPush.MailPush;
  const subscription = yield* store.changes;

  const waiting = store.inQueue.pipe(
    Effect.map(
      ({ mails }) => new Map(mails.filter(mailNeedsAttention).map((mail) => [mail.id, mail])),
    ),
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

  const scope = yield* Effect.scope;
  const deliveries = new Map<number, Delivery>();
  const busy = new Map<string, number>();
  const finished = yield* Queue.sliding<void>(1);

  const launch = Effect.fnUntraced(function* <E>(
    id: string,
    eventId: number,
    send: Effect.Effect<void, E>,
  ) {
    busy.set(id, eventId);
    yield* send.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("The mailbox couldn't send a notification.").pipe(
              Effect.andThen(Effect.sleep("5 seconds")),
            ),
      ),
      Effect.ensuring(
        Effect.suspend(() => {
          busy.delete(id);
          return Queue.offer(finished, undefined);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const sendPhone = Effect.fn("Mailbox.announcePhone")(function* (
    id: string,
    notice: MailStore.PendingNotice,
    delivery: Delivery,
    revision: number,
    sender: string,
    badge: number,
  ) {
    const { mailId, eventId } = notice;
    const stillWanted = Effect.gen(function* () {
      if (!(yield* store.noticePending(eventId).pipe(store.read("mailbox.noticePending"))))
        return false;
      return (
        notice.reached.some((endpoint) => endpoint.startsWith("iphone:")) ||
        !awaitingDesktop(yield* devices.current, delivery, yield* MailDevices.monotonicMillis)
      );
    });
    const outcome = yield* devices.send(id, { mailId, badge, sender }, stillWanted);
    if (outcome === "sent") {
      yield* store.noticeReached(eventId, `iphone:${id}`).pipe(store.keep("mailbox.noticeReached"));
    } else if (outcome === "failed") {
      delivery.failed.set(id, revision);
    }
  });

  const sendWeb = Effect.fn("Mailbox.announceBrowser")(function* (
    notice: MailStore.PendingNotice,
    delivery: Delivery,
    openCount: number,
  ) {
    const { eventId } = notice;
    const stillWanted = Effect.gen(function* () {
      const targets = yield* devices.current;
      if (targets.reconnecting || targets.sockets.size || availablePhones(targets, delivery).length)
        return false;
      return yield* store.noticePending(eventId).pipe(store.read("mailbox.noticePending"));
    }).pipe(Effect.orElseSucceed(() => false));
    const sent = yield* notifyBrowser(notice, openCount, {
      reached: notice.reached,
      onReached: (endpoint) =>
        store.noticeReached(eventId, endpoint).pipe(
          store.keep("mailbox.webReached"),
          Effect.catch(() => Effect.logWarning("Couldn't record a web push.")),
        ),
      stillWanted,
    });
    if (sent) yield* store.noticeGiven(eventId).pipe(store.keep("mailbox.webGiven"));
    else delivery.attemptedWeb = yield* stillWanted;
  });

  let clearAt: number | null = null;
  const scan = Effect.gen(function* () {
    const reserved = new Map(busy);
    const notices = yield* store.notices.pipe(store.read("mailbox.notices"));
    const targets = yield* devices.current;
    const { notifications, badges, sockets, phoneRevision } = targets;
    if (!notices.length && (!notifications.hasApnsKey || !badges.size)) {
      deliveries.clear();
      clearAt = null;
      yield* devices.offer([]);
      return null;
    }
    const mails = yield* waiting;
    const now = yield* MailDevices.monotonicMillis;
    const offers: MailDesktopNotice[] = [];
    const pendingIds = new Set(notices.map(({ eventId }) => eventId));
    for (const eventId of deliveries.keys())
      if (!pendingIds.has(eventId)) deliveries.delete(eventId);
    let next = Infinity;
    const clears: MailStore.PendingNotice[] = [];
    const phonesWaiting = new Set<string>();
    const desktops = notifications.devices.filter(
      (device) => device.kind === "desktop" && device.enabled && device.connected,
    );
    for (const notice of notices) {
      const { eventId, mailId, reached } = notice;
      const delivery = deliveries.get(eventId) ?? newDelivery();
      deliveries.set(eventId, delivery);
      if (notice.phase === "clear") {
        clears.push(notice);
        continue;
      }
      const mail = mails.get(mailId);
      if (!mail || mail.opened || mail.broughtBack) continue;
      const phoneReached = reached.some((target) => target.startsWith("iphone:"));
      const desktopReached = reached.some((target) => target.startsWith("desktop:"));
      const webReached = reached.some((target) => target.startsWith("https:"));
      const webId = `web:${eventId}`;
      if (reserved.has(webId)) continue;
      const offer = (id: string, active: boolean) => {
        const socket = sockets.get(id);
        if (!socket || reached.includes(`desktop:${id}`)) return false;
        let attempt = delivery.desktops.get(id);
        if (!attempt || attempt.socket !== socket || (active && !attempt.active)) {
          if (desktopReached) return false;
          attempt = { socket, active, until: now + RECEIPT_WAIT };
          delivery.desktops.set(id, attempt);
        }
        if (attempt.until <= now) return false;
        offers.push({ deviceId: id, mailId, eventId });
        next = Math.min(next, attempt.until);
        return true;
      };
      const phones = availablePhones(targets, delivery).filter(
        (id) => !reached.includes(`iphone:${id}`),
      );
      for (const id of phones) phonesWaiting.add(id);
      if (!phoneReached && !webReached) {
        let waitingOnMac = false;
        for (const desktop of desktops) {
          if (desktop.kind !== "desktop" || !desktop.active) continue;
          if (offer(desktop.id, true) || desktopReached) waitingOnMac = true;
        }
        if (waitingOnMac || targets.reconnecting) continue;
      }
      if (phones.length && !webReached) {
        for (const id of phones) {
          if (reserved.has(id)) continue;
          reserved.set(id, eventId);
          yield* launch(
            id,
            eventId,
            sendPhone(id, notice, delivery, phoneRevision, mailAgentName(mail.origin), mails.size),
          );
        }
        continue;
      }
      if (phoneReached) {
        yield* store.noticeSent(eventId).pipe(store.keep("mailbox.phoneGiven"));
      } else if (!desktopReached) {
        if (sockets.size) {
          if (webReached) yield* store.noticeGiven(eventId).pipe(store.keep("mailbox.webGiven"));
          else
            for (const desktop of desktops) {
              if (desktop.kind === "desktop" && !desktop.active && offer(desktop.id, false)) break;
            }
        } else if (!delivery.attemptedWeb) {
          yield* launch(webId, eventId, sendWeb(notice, delivery, mails.size));
        }
      }
    }
    yield* devices.offer(offers);

    const hold = new Set(reserved.values());
    let needBadge = false;
    if (notifications.hasApnsKey) {
      for (const [id, previous] of badges) {
        const unsent = clears.filter(
          ({ eventId, reached }) =>
            reached.includes(`iphone:${id}`) && !deliveries.get(eventId)?.cleared.has(id),
        );
        for (const notice of unsent) hold.add(notice.eventId);
        const badge = mails.size;
        if (!unsent.length && (previous === badge || (previous < badge && phonesWaiting.has(id))))
          continue;
        needBadge = true;
        clearAt ??= now + BADGE_DELAY;
        if (now < clearAt) {
          next = Math.min(next, clearAt);
          continue;
        }
        if (reserved.has(id)) continue;
        const batch = unsent.slice(0, CLEARS_PER_PUSH);
        const clearedMailIds = batch.map(({ mailId }) => mailId);
        yield* launch(
          id,
          0,
          Effect.gen(function* () {
            const result = yield* devices.send(id, { badge, clearedMailIds }, Effect.succeed(true));
            if (result !== "cancelled")
              for (const { eventId } of batch) deliveries.get(eventId)?.cleared.add(id);
          }),
        );
      }
    }
    if (!needBadge) clearAt = null;
    const done = clears.filter(({ eventId }) => !hold.has(eventId));
    if (done.length)
      yield* Effect.forEach(done, ({ eventId }) => store.noticeGiven(eventId), {
        discard: true,
      }).pipe(store.keep("mailbox.clearNotices"));
    return next === Infinity ? null : Math.max(0, next - (yield* MailDevices.monotonicMillis));
  });

  while (true) {
    const pause = yield* scan.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("The mailbox couldn't announce a mail.").pipe(Effect.as(5_000)),
      ),
    );
    const news = Effect.raceFirst(PubSub.take(subscription), Queue.take(finished));
    yield* pause === null ? news : Effect.timeoutOption(news, pause);
  }
});
