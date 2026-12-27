import {
  type IsoDateTime,
  mailAgentName,
  type MailDesktopNotice,
  mailNeedsAttention,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";

import * as MailDevices from "./MailDevices.ts";
import * as MailPush from "./MailPush.ts";
import { stripNotificationMarkdown } from "./mailPushCrypto.ts";
import { agentMessagesOf, waitingOnAgent } from "./mailRecord.ts";
import * as MailStore from "./MailStore.ts";

const WEB_PUSH_LIFETIME = 60 * 60 * 1000;
const RECEIPT_WAIT = 30_000;
const BADGE_DELAY = 3_000;
const CLEARS_PER_PUSH = 64;

interface Pause {
  readonly at: number;
  readonly delay: number;
}

interface PhonePause extends Pause {
  readonly revision: number;
}

const refused: Pause = { at: Infinity, delay: 0 };

function pauseAfter(now: number, previous: Pause | undefined, quiet = false): Pause {
  const last = previous?.delay ?? 0;
  const delay =
    quiet && last < 4_000
      ? Math.max(1_000, last * 2)
      : Math.min(15 * 60_000, Math.max(60_000, last * 2));
  return { at: now + delay, delay };
}

interface Delivery {
  readonly desktops: Map<string, { visit: symbol; until: number; unable?: boolean }>;
  readonly phones: Map<string, PhonePause>;
  readonly cleared: Set<string>;
  web?: Pause;
}

const newDelivery = (): Delivery => ({
  desktops: new Map(),
  phones: new Map(),
  cleared: new Set(),
});

type Targets = Effect.Success<MailDevices.MailDevices["Service"]["current"]>;

function phonePause(delivery: Delivery, id: string, revision: number) {
  const pause = delivery.phones.get(id);
  return pause?.revision === revision ? pause : undefined;
}

function isDesktopUnable(
  targets: Targets,
  delivery: Delivery,
  eventId: number,
  id: string,
  visit: symbol,
) {
  const desktop = targets.desktops.get(id);
  if (desktop?.unable.has(eventId) || (desktop?.alertsBlocked && !desktop.focused)) return true;
  const attempt = delivery.desktops.get(id);
  return attempt?.visit === visit && attempt.unable === true;
}

function awaitingDesktop(targets: Targets, delivery: Delivery, eventId: number, now: number) {
  if (targets.reconnecting) return true;
  for (const [id, { active, visit }] of targets.desktops) {
    if (!active || isDesktopUnable(targets, delivery, eventId, id, visit)) continue;
    const attempt = delivery.desktops.get(id);
    if (attempt?.visit !== visit || attempt.until > now) return true;
  }
  return false;
}

function hasCapableDesktop(targets: Targets, delivery: Delivery, eventId: number) {
  for (const [id, { visit }] of targets.desktops) {
    if (!isDesktopUnable(targets, delivery, eventId, id, visit)) return true;
  }
  return false;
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
    if (
      !progress.retrying &&
      now.epochMilliseconds > Date.parse(notice.queuedAt) + WEB_PUSH_LIFETIME
    )
      return { reached: 0, retry: false };
    const record = yield* store
      .load(notice.mailId, DateTime.formatIso(now))
      .pipe(store.read("mailbox.notify"));
    if (record.opened || record.standing.state !== "open" || waitingOnAgent(record) !== undefined)
      return { reached: 0, retry: false };
    const { kind, title } = record.envelope.draft;
    const agentMessages = agentMessagesOf(record);
    const body =
      agentMessages.length === 1 && record.written !== null
        ? record.written.message
        : (agentMessages.at(-1)?.body ?? "");
    return yield* web.notify(
      {
        mailId: notice.mailId,
        kind,
        title: record.written?.title ?? title,
        message: stripNotificationMarkdown(body),
        openCount,
      },
      progress,
    );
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
    queuedAt: IsoDateTime,
  ) {
    const { mailId, eventId } = notice;
    const stillWanted = Effect.gen(function* () {
      if (!(yield* store.noticePending(eventId).pipe(store.read("mailbox.noticePending"))))
        return false;
      return (
        notice.reached.some((endpoint) => endpoint.startsWith("iphone:")) ||
        !awaitingDesktop(
          yield* devices.current,
          delivery,
          eventId,
          yield* MailDevices.monotonicMillis,
        )
      );
    });
    const previous = phonePause(delivery, id, revision);
    const outcome = yield* devices.send(
      id,
      { mailId, badge, sender, queuedAt },
      stillWanted,
      !!previous,
    );
    if (outcome === "sent") {
      yield* store.noticeReached(eventId, `iphone:${id}`).pipe(store.keep("mailbox.noticeReached"));
    } else if (outcome === "failed" || outcome === "retry") {
      const pause =
        outcome === "retry" ? pauseAfter(yield* MailDevices.monotonicMillis, previous) : refused;
      delivery.phones.set(id, { ...pause, revision });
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
      const now = yield* MailDevices.monotonicMillis;
      if (
        targets.reconnecting ||
        hasCapableDesktop(targets, delivery, eventId) ||
        (targets.notifications.hasApnsKey &&
          Array.from(targets.badges.keys()).some(
            (id) => (phonePause(delivery, id, targets.phoneRevision)?.at ?? 0) <= now,
          ))
      )
        return false;
      return yield* store.noticePending(eventId).pipe(store.read("mailbox.noticePending"));
    }).pipe(Effect.orElseSucceed(() => false));
    const result = yield* notifyBrowser(notice, openCount, {
      reached: notice.reached,
      retrying: !!delivery.web,
      onReached: (endpoint) =>
        store.noticeReached(eventId, endpoint).pipe(
          store.keep("mailbox.webReached"),
          Effect.catch(() => Effect.logWarning("Couldn't record a web push.")),
        ),
      stillWanted,
    });
    if (result.retry) {
      delivery.web = pauseAfter(yield* MailDevices.monotonicMillis, delivery.web);
    } else if (result.reached || notice.reached.length) {
      yield* store.noticeGiven(eventId).pipe(store.keep("mailbox.webGiven"));
    } else if (yield* stillWanted) delivery.web = refused;
  });

  const clearAt = new Map<string, PhonePause>();
  const scan = Effect.gen(function* () {
    const reserved = new Map(busy);
    const inFlight = new Set(reserved.values());
    const notices = yield* store.notices.pipe(store.read("mailbox.notices"));
    const targets = yield* devices.current;
    const { notifications, badges, desktops, phoneRevision } = targets;
    if (!notices.length && (!notifications.hasApnsKey || !badges.size)) {
      deliveries.clear();
      clearAt.clear();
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
      for (const [id, { visit, unable }] of desktops) {
        if (unable.has(eventId)) {
          delivery.desktops.set(id, { visit, until: 0, unable: true });
        }
      }
      const phoneReached = reached.some((target) => target.startsWith("iphone:"));
      const desktopReached = reached.some((target) => target.startsWith("desktop:"));
      const webReached = reached.some((target) => target.startsWith("https:"));
      const webId = `web:${eventId}`;
      if (reserved.has(webId)) continue;
      const offer = (id: string, visit: symbol) => {
        if (
          inFlight.has(eventId) ||
          reached.includes(`desktop:${id}`) ||
          isDesktopUnable(targets, delivery, eventId, id, visit)
        )
          return false;
        let attempt = delivery.desktops.get(id);
        if (attempt?.visit !== visit) {
          if (desktopReached) return false;
          attempt = { visit, until: now + RECEIPT_WAIT };
          delivery.desktops.set(id, attempt);
        }
        if (attempt.until <= now) return false;
        offers.push({ deviceId: id, mailId, eventId });
        next = Math.min(next, attempt.until);
        return true;
      };
      const phones: string[] = [];
      let phoneRetry = false;
      if (!webReached && notifications.hasApnsKey) {
        for (const id of badges.keys()) {
          if (reached.includes(`iphone:${id}`)) continue;
          const at = phonePause(delivery, id, phoneRevision)?.at ?? 0;
          if (at === Infinity) continue;
          phonesWaiting.add(id);
          if (at > now) {
            next = Math.min(next, at);
            phoneRetry = true;
          } else phones.push(id);
        }
      }
      if (!phoneReached && !webReached) {
        let waitingOnMac = false;
        for (const [id, { active, visit }] of desktops) {
          if (
            active &&
            !isDesktopUnable(targets, delivery, eventId, id, visit) &&
            (offer(id, visit) || desktopReached || inFlight.has(eventId))
          )
            waitingOnMac = true;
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
            sendPhone(
              id,
              notice,
              delivery,
              phoneRevision,
              mailAgentName(mail.origin),
              mails.size,
              mail.queuedAt ?? mail.sentAt,
            ),
          );
        }
        continue;
      }
      if (phoneReached) {
        if (!phoneRetry) yield* store.noticeSent(eventId).pipe(store.keep("mailbox.phoneGiven"));
      } else if (!desktopReached) {
        if (hasCapableDesktop(targets, delivery, eventId)) {
          if (webReached) yield* store.noticeGiven(eventId).pipe(store.keep("mailbox.webGiven"));
          else
            for (const [id, { active, visit }] of desktops) {
              if (!active && offer(id, visit)) break;
            }
        } else if (delivery.web && delivery.web.at > now) {
          next = Math.min(next, delivery.web.at);
        } else {
          yield* launch(webId, eventId, sendWeb(notice, delivery, mails.size));
        }
      }
    }
    yield* devices.offer(offers, pendingIds);

    const hold = new Set(inFlight);
    for (const id of clearAt.keys())
      if (!badges.has(id) || !notifications.hasApnsKey) clearAt.delete(id);
    if (notifications.hasApnsKey) {
      for (const [id, previous] of badges) {
        const unsent = clears.filter(
          ({ eventId, reached }) =>
            reached.includes(`iphone:${id}`) && !deliveries.get(eventId)?.cleared.has(id),
        );
        for (const notice of unsent) hold.add(notice.eventId);
        const badge = mails.size;
        if (!unsent.length && (previous === badge || (previous < badge && phonesWaiting.has(id)))) {
          clearAt.delete(id);
          continue;
        }
        const scheduled = clearAt.get(id);
        const due =
          scheduled?.revision === phoneRevision
            ? scheduled
            : { at: now + BADGE_DELAY, delay: 0, revision: phoneRevision };
        clearAt.set(id, due);
        if (now < due.at) {
          next = Math.min(next, due.at);
          continue;
        }
        if (reserved.has(id)) continue;
        clearAt.delete(id);
        const batch = unsent.slice(0, CLEARS_PER_PUSH);
        const clearedMailIds = batch.map(({ mailId }) => mailId);
        yield* launch(
          id,
          0,
          Effect.gen(function* () {
            const result = yield* devices.send(id, { badge, clearedMailIds }, Effect.succeed(true));
            if (result === "sent") {
              for (const { eventId } of batch) deliveries.get(eventId)?.cleared.add(id);
            } else if (result !== "cancelled") {
              const pause =
                result === "retry"
                  ? pauseAfter(yield* MailDevices.monotonicMillis, due, true)
                  : refused;
              clearAt.set(id, { ...pause, revision: phoneRevision });
            }
          }),
        );
      }
    }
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
