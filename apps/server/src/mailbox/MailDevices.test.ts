import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, AuthStandardClientScopes, type MailId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CLOUD_CONNECT_SUBJECT } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "../cloud/config.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as MailApns from "./MailApns.ts";
import type { Mailbox } from "./Mailbox.ts";
import {
  at,
  colour,
  envelopeOf,
  key,
  layerMachine,
  mailId,
  mailIdOf,
  messageIdOf,
  overLink,
  says,
  setTime,
  snapshotWhere,
  startMailboxWith,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";

const machine = AuthSessions.layer.pipe(Layer.provideMerge(layerMachine));
const desktop = { kind: "desktop", id: mailIdOf("desk"), name: "Office", active: true } as const;
const secondDesk = { ...desktop, id: mailIdOf("second desk"), name: "Studio" };
const phone = {
  kind: "iphone",
  id: mailIdOf("phone"),
  name: "Phone",
  environment: "sandbox",
  bundleId: "test.example",
  token: Redacted.make("ab".repeat(32)),
} as const;
const otherPhone = { ...phone, id: mailIdOf("other phone"), token: Redacted.make("cd".repeat(32)) };
const desktopSession = AuthSessionId.make("desk");
const phoneSession = AuthSessionId.make("phone");
const otherSession = AuthSessionId.make("other");
const secondMail = mailIdOf("second");
const letter = (id: MailId = mailId) => ({ envelope: envelopeOf(id), key, arrivedOver: overLink });
const opened = { mailId, surface: "desktop" as const };
const done = { mails: [{ mailId, lastSeen: 1 }] as const, surface: "web" as const };
const away = { id: desktop.id, active: false };

const issueSessions = Effect.fnUntraced(function* (...ids: AuthSessionId[]) {
  const repo = yield* AuthSessions.AuthSessionRepository;
  const now = yield* DateTime.now;
  for (const sessionId of ids) {
    yield* repo.create({
      sessionId,
      subject: "owner",
      method: "bearer-access-token",
      scopes: AuthStandardClientScopes,
      client: {
        deviceType: "unknown",
        browser: null,
        os: null,
        ipAddress: null,
        userAgent: null,
        label: null,
      },
      issuedAt: now,
      expiresAt: DateTime.addDuration(now, "1 day"),
    });
  }
  return repo;
});

const sessions = setTime("10:00:00").pipe(
  Effect.andThen(issueSessions(desktopSession, phoneSession, otherSession)),
);

const setup = Effect.gen(function* () {
  const repo = yield* sessions;
  const pushes = yield* Queue.unbounded<{
    id: string;
    token: string;
    notice: MailApns.PhoneNotice;
  }>();
  const web = yield* Queue.unbounded<MailId>();
  const start = (send?: MailApns.MailApns["Service"]["send"], subscribed = true) =>
    startMailboxWith({
      apns: Layer.succeed(MailApns.MailApns, {
        hasKey: Effect.succeed(true),
        setKey: () => Effect.void,
        send:
          send ??
          Effect.fnUntraced(function* (target, notice, stillWanted) {
            if (!(yield* stillWanted)) return "cancelled" as const;
            yield* Queue.offer(pushes, {
              id: target.id,
              token: Redacted.value(target.token),
              notice,
            });
            return "sent" as const;
          }),
      }),
      notify: ({ mailId }, progress) =>
        Effect.gen(function* () {
          if (!subscribed) return { reached: 0 };
          if (progress?.stillWanted && !(yield* progress.stillWanted)) return { reached: 0 };
          yield* Queue.offer(web, mailId);
          return { reached: 1 };
        }),
    });
  return { repo, pushes, web, start };
});

const registered = Effect.gen(function* () {
  const kit = yield* setup;
  const services = yield* kit.start();
  const { devices } = services;
  yield* devices.register(desktopSession, desktop);
  yield* devices.register(phoneSession, phone);
  return { ...kit, ...services };
});

const offers = Effect.fnUntraced(function* (mailbox: Mailbox["Service"]) {
  yield* TestClock.adjust(1);
  return (yield* snapshotWhere(mailbox, () => true)).notifications?.desktopNotices ?? [];
});

const showOnDesk = Effect.fnUntraced(function* (mailbox: Mailbox["Service"]) {
  const list = (yield* offers(mailbox)).filter(({ deviceId }) => deviceId === desktop.id);
  assert.isNotEmpty(list);
  yield* mailbox.devices.presence(desktopSession, {
    ...desktop,
    shown: list.map(({ eventId }) => eventId),
  });
});

describe("mail delivery through the apps", () => {
  it.effect("retries a phone after an outage without waiting for the app to reopen", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      let attempts = 0;
      const { mailbox, arrivals } = yield* start(
        (_, notice) =>
          Effect.sync(() =>
            "mailId" in notice && ++attempts < 7 ? ("retry" as const) : ("sent" as const),
          ),
        false,
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust(1);
      for (const [index, minutes] of [1, 2, 4, 8, 15, 15].entries()) {
        yield* TestClock.adjust(minutes * 60_000 - 2);
        assert.strictEqual(attempts, index + 1);
        yield* TestClock.adjust(2);
        assert.strictEqual(attempts, index + 2);
      }
      yield* TestClock.adjust("16 minutes");
      assert.strictEqual(attempts, 7);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps trying a busy browser service only while the mail waits", () =>
    Effect.gen(function* () {
      yield* sessions;
      let attempts = 0;
      const { mailbox, arrivals } = yield* startMailboxWith({
        notify: () =>
          Effect.sync(() => {
            attempts++;
            return { reached: 0, retry: true };
          }),
      });
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("59 seconds");
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(attempts, 2);
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("3 minutes");
      assert.strictEqual(attempts, 2);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("retries failed clears with the latest badge and only records Apple's acceptance", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const clears: MailApns.PhoneNotice[] = [];
      const { mailbox, arrivals } = yield* start((_, notice) =>
        Effect.sync(() => {
          if ("mailId" in notice) return "sent" as const;
          clears.push(notice);
          return clears.length < 3 ? ("retry" as const) : ("sent" as const);
        }),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust(1);
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(clears, [{ badge: 1, clearedMailIds: [mailId] }]);
      yield* mailbox.done(done);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(clears[1], { badge: 0, clearedMailIds: [mailId] });
      const badge = sql`SELECT badge FROM mailbox_device`;
      const pending = sql`SELECT phase FROM mailbox_notice`;
      assert.deepStrictEqual(yield* badge, [{ badge: 1 }]);
      assert.deepStrictEqual(yield* pending, [{ phase: "clear" }]);
      yield* TestClock.adjust("2 seconds");
      assert.deepStrictEqual(clears[2], { badge: 0, clearedMailIds: [mailId] });
      assert.deepStrictEqual(yield* badge, [{ badge: 0 }]);
      assert.isEmpty(yield* pending);
    }).pipe(Effect.provide(machine)),
  );

  it.effect.each(["unlink", "revoked", "replaced"] as const)(
    "drops Connect phones when the registering link ends (%s), even before a sweep",
    (reason) =>
      Effect.gen(function* () {
        const { start, pushes } = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const encode = (value: string) => new TextEncoder().encode(value);
        yield* sql`UPDATE auth_sessions SET subject = ${CLOUD_CONNECT_SUBJECT} WHERE session_id = ${phoneSession}`;
        yield* secrets.set(CLOUD_LINKED_USER_ID, encode("owner"));
        yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("initial link"));
        const { mailbox, devices, arrivals } = yield* start(undefined, false);
        yield* devices.register(phoneSession, phone);
        yield* devices.register(otherSession, otherPhone);
        assert.lengthOf((yield* devices.current).notifications.devices, 2);
        if (reason === "unlink") yield* secrets.remove(CLOUD_LINKED_USER_ID);
        if (reason === "revoked") yield* secrets.set(CLOUD_LINK_REVOKED, encode("true"));
        if (reason === "replaced")
          yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("new link"));
        assert.strictEqual(
          yield* devices.send(phone.id, { badge: 0, clearedMailIds: [] }, Effect.succeed(true)),
          "cancelled",
        );
        assert.deepStrictEqual(
          (yield* devices.current).notifications.devices.map((d) => d.id),
          [otherPhone.id],
        );
        if (reason !== "replaced") yield* Effect.flip(devices.register(phoneSession, phone));
        yield* devices.expire;
        yield* secrets.remove(CLOUD_LINK_REVOKED);
        yield* secrets.set(CLOUD_LINKED_USER_ID, encode("owner"));
        yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("new link"));
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(pushes), 1);
        assert.strictEqual((yield* Queue.take(pushes)).id, otherPhone.id);
        yield* devices.register(phoneSession, phone);
        assert.lengthOf((yield* devices.current).notifications.devices, 2);
      }).pipe(Effect.provide(machine)),
  );

  it.effect("does not offer an in-flight phone alert to a returning desktop", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const posted = yield* Deferred.make<void>();
      const accepted = yield* Deferred.make<void>();
      const { mailbox, arrivals } = yield* start(() =>
        Deferred.succeed(posted, undefined).pipe(
          Effect.andThen(Deferred.await(accepted)),
          Effect.as("sent" as const),
        ),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      yield* Deferred.await(posted);
      yield* mailbox.devices.register(desktopSession, desktop);
      yield* TestClock.adjust("1 second");
      assert.isEmpty(yield* offers(mailbox));
      yield* Deferred.succeed(accepted, undefined);
      yield* TestClock.adjust("1 second");
      assert.isEmpty(yield* offers(mailbox));
    }).pipe(Effect.provide(machine)),
  );

  it.effect("reoffers an unacknowledged mail when the desktop wakes on the same socket", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, devices } = yield* registered;
      yield* devices.setEnabled({ id: phone.id, enabled: false });
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      const first = yield* offers(mailbox);
      assert.lengthOf(first, 1);
      yield* TestClock.adjust("31 seconds");
      assert.isEmpty(yield* offers(mailbox));
      yield* devices.presence(desktopSession, away);
      yield* devices.presence(desktopSession, desktop);
      assert.deepStrictEqual(yield* offers(mailbox), first);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("does not extend presence or clear delays when the clock steps back", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* showOnDesk(mailbox);
      yield* TestClock.adjust("88 seconds");
      yield* setTime("09:00:00");
      yield* devices.register(otherSession, { ...secondDesk, active: false });
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("1 second");
      yield* setTime("08:00:00");
      yield* devices.register(otherSession, { ...secondDesk, active: false });
      yield* TestClock.adjust("2 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
        badge: 1,
        clearedMailIds: [mailId],
      });
    }).pipe(Effect.provide(machine)),
  );

  it.effect("clears another phone while the first is still waiting on Apple", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const received: MailApns.PhoneNotice[] = [];
      const { mailbox, arrivals } = yield* start((target, notice) =>
        target.id === phone.id
          ? Effect.never
          : Effect.sync(() => {
              received.push(notice);
              return "sent" as const;
            }),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* mailbox.devices.register(otherSession, otherPhone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("1 second");
      assert.lengthOf(received, 1);
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(received.slice(1), [{ badge: 1, clearedMailIds: [mailId] }]);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("coalesces badge changes behind a slow clear without delaying other phones", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const release = yield* Deferred.make<void>();
      const delivered: Array<{ id: string; badge: number }> = [];
      const { mailbox, arrivals } = yield* start((target, notice) =>
        Effect.gen(function* () {
          if (!("mailId" in notice)) {
            delivered.push({ id: target.id, badge: notice.badge });
            if (target.id === phone.id && notice.clearedMailIds.length)
              yield* Deferred.await(release);
          }
          return "sent" as const;
        }),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* mailbox.devices.register(otherSession, otherPhone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("1 second");
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("3 seconds");
      assert.lengthOf(delivered, 2);
      yield* mailbox.done(done);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(delivered.slice(2), [{ id: otherPhone.id, badge: 0 }]);
      yield* mailbox.undo({ mails: [{ mailId, messageId: null }] });
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual(delivered.slice(3), [{ id: otherPhone.id, badge: 1 }]);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("marks only the pending offer being read as opened along with its receipt", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, devices, pushes } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      const eventId = (yield* offers(mailbox))[0]!.eventId;
      yield* devices.register(otherSession, { ...secondDesk, active: false });
      yield* devices.presence(otherSession, {
        ...secondDesk,
        active: false,
        shown: [eventId],
        opened: [eventId],
      });
      const wasOpened = Effect.map(
        snapshotWhere(mailbox, () => true),
        ({ mails }) => mails[0]?.opened,
      );
      assert.isFalse(yield* wasOpened);
      yield* devices.presence(desktopSession, { ...desktop, shown: [eventId], opened: [eventId] });
      assert.isTrue(yield* wasOpened);
      yield* devices.presence(desktopSession, away);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, { badge: 1, clearedMailIds: [] });
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`
        SELECT type FROM mailbox_event WHERE type IN ('notified','opened') ORDER BY event_id
      `,
        [{ type: "notified" }, { type: "opened" }],
      );
    }).pipe(Effect.provide(machine)),
  );

  it.effect("receipts prove presentation only on an assigned desktop, and outlive a restart", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices, start, stop } = yield* registered;
      yield* devices.register(otherSession, { ...secondDesk, active: false });
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      const offered = yield* offers(mailbox);
      assert.deepStrictEqual(
        offered.map(({ deviceId }) => deviceId),
        [desktop.id],
      );
      const eventId = offered[0]!.eventId;
      const shown = [eventId, eventId + 10, eventId];
      yield* devices.presence(otherSession, { id: secondDesk.id, active: false, shown });
      assert.deepStrictEqual(yield* offers(mailbox), offered);
      yield* devices.presence(desktopSession, { ...desktop, shown });
      yield* devices.presence(desktopSession, { ...desktop, shown });
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(yield* sql`SELECT type FROM mailbox_event WHERE type = 'notified'`, 1);
      yield* stop;
      const fresh = yield* start();
      yield* fresh.mailbox.devices.register(desktopSession, desktop);
      yield* fresh.mailbox.devices.register(otherSession, { ...secondDesk, active: false });
      yield* TestClock.adjust("31 seconds");
      assert.isEmpty(yield* offers(fresh.mailbox));
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* fresh.mailbox.devices.presence(desktopSession, away);
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(yield* sql`SELECT type FROM mailbox_event WHERE type = 'notified'`, 1);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("tries the next connected desktop when the active one fails to acknowledge", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, devices, web } = yield* registered;
      yield* devices.setEnabled({ id: phone.id, enabled: false });
      yield* devices.register(otherSession, { ...secondDesk, active: false });
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      const offered = yield* offers(mailbox);
      assert.deepStrictEqual(
        offered.map(({ deviceId }) => deviceId),
        [desktop.id],
      );
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(
        (yield* offers(mailbox)).map(({ deviceId }) => deviceId),
        [secondDesk.id],
      );
      assert.strictEqual(yield* Queue.size(web), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps a dropped desktop active until its last heartbeat expires", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      const socket = Symbol();
      yield* devices.register(desktopSession, desktop, { socket });
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* showOnDesk(mailbox);
      yield* TestClock.adjust("40 seconds");
      yield* devices.disconnect(socket);
      yield* TestClock.adjust("49 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      assert.deepStrictEqual((yield* devices.current).notifications.devices[0], {
        ...desktop,
        connected: false,
        enabled: true,
      });
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.size(pushes), 1);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("holds even new mail through a dropped link and a reconnect", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      const first = Symbol();
      const next = Symbol();
      yield* devices.register(desktopSession, desktop, { socket: first });
      yield* devices.disconnect(first);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("45 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      assert.isEmpty(yield* offers(mailbox));
      yield* devices.register(desktopSession, desktop, { socket: next });
      yield* showOnDesk(mailbox);
      yield* devices.disconnect(first);
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* devices.presence(desktopSession, away, next);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Queue.size(pushes), 1);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("uses the socket for idle desktops and releases active mail on explicit quit", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      const socket = Symbol();
      yield* devices.register(desktopSession, { ...desktop, active: false }, { socket });
      yield* TestClock.adjust("2 minutes");
      const state = (yield* snapshotWhere(mailbox, () => true)).notifications;
      assert.deepStrictEqual(state?.devices[0], {
        ...desktop,
        active: false,
        enabled: true,
        connected: true,
      });
      yield* devices.presence(desktopSession, desktop, socket);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* showOnDesk(mailbox);
      yield* devices.presence(desktopSession, away, socket);
      yield* devices.disconnect(socket);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Queue.size(pushes), 1);
    }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "lets a manager re-register an existing phone token after reinstall, preserving its choice",
    () =>
      Effect.gen(function* () {
        const { devices } = yield* registered;
        yield* devices.setEnabled({ id: phone.id, enabled: false });
        const restored = { ...otherPhone, token: phone.token };
        yield* Effect.flip(devices.register(otherSession, restored));
        assert.deepStrictEqual(
          (yield* devices.current).notifications.devices.map((d) => d.id),
          [desktop.id, phone.id],
        );
        yield* devices.register(otherSession, restored, { canManage: true });
        assert.deepStrictEqual((yield* devices.current).notifications.devices.slice(1), [
          { kind: "iphone", id: restored.id, name: restored.name, enabled: false, hasToken: true },
        ]);
      }).pipe(Effect.provide(machine)),
  );

  it.effect("releases the token of a revoked install before the next sweep", () =>
    Effect.gen(function* () {
      const { repo, devices, mailbox } = yield* registered;
      yield* repo.revoke({ sessionId: phoneSession, revokedAt: yield* DateTime.now });
      yield* devices.register(otherSession, { ...otherPhone, token: phone.token });
      const state = (yield* snapshotWhere(mailbox, () => true)).notifications;
      assert.deepStrictEqual(
        state?.devices.map(({ id }) => id),
        [desktop.id, otherPhone.id],
      );
    }).pipe(Effect.provide(machine)),
  );

  it.effect("clears an earlier alert on the same phone after reinstall", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      yield* devices.presence(desktopSession, away);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust(1);
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* devices.register(phoneSession, { ...phone, id: otherPhone.id });
      yield* mailbox.opened(opened);
      yield* TestClock.adjust("4 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      const clear = yield* Queue.take(pushes);
      assert.strictEqual(clear.id, otherPhone.id);
      assert.deepStrictEqual(clear.notice, { badge: 1, clearedMailIds: [mailId] });
    }).pipe(Effect.provide(machine)),
  );

  it.effect("raises the phone badge again when Done is undone after the clear", () =>
    Effect.gen(function* () {
      const { pushes, start } = yield* setup;
      const { mailbox, arrivals } = yield* start();
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      yield* Queue.take(pushes);
      yield* mailbox.done(done);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
        badge: 0,
        clearedMailIds: [mailId],
      });
      yield* mailbox.undo({ mails: [{ mailId, messageId: null }] });
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, { badge: 1, clearedMailIds: [] });
    }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps an unopened alert for an idle desktop when nobody accepted it", () =>
    Effect.gen(function* () {
      yield* sessions;
      const first = yield* startMailboxWith({});
      yield* first.arrivals.deliver(letter());
      yield* untilMailIs(first.mailbox, "open");
      yield* TestClock.adjust("1 second");
      yield* first.stop;
      const { mailbox } = yield* startMailboxWith({});
      yield* mailbox.devices.register(desktopSession, { ...desktop, active: false });
      const list = yield* offers(mailbox);
      assert.deepStrictEqual(
        list.map((each) => each.mailId),
        [mailId],
      );
      yield* mailbox.devices.presence(desktopSession, { ...away, shown: [list[0]!.eventId] });
      yield* mailbox.devices.presence(desktopSession, desktop);
      assert.isEmpty(yield* offers(mailbox));
    }).pipe(Effect.provide(machine)),
  );

  it.effect("offers the mail to a connected idle desktop after Apple gives up", () =>
    Effect.gen(function* () {
      const { start, web } = yield* setup;
      const { mailbox, arrivals } = yield* start(() => Effect.succeed("failed"));
      yield* mailbox.devices.register(desktopSession, { ...desktop, active: false });
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      const state = yield* snapshotWhere(
        mailbox,
        ({ notifications }) => notifications?.desktopNotices?.length === 1,
      );
      assert.deepStrictEqual(
        state.notifications?.desktopNotices?.map((each) => each.mailId),
        [mailId],
      );
      assert.strictEqual(yield* Queue.size(web), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("gives an active desktop 30 seconds to report a successful presentation", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      assert.isEmpty(yield* offers(mailbox));
    }).pipe(Effect.provide(machine)),
  );

  it.effect("holds a new pending notice after restart until a known desktop reports", () =>
    Effect.gen(function* () {
      const { stop, start, pushes } = yield* registered;
      yield* stop;
      const { mailbox, arrivals } = yield* start();
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("89 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* setTime("09:00:00");
      yield* mailbox.devices.setEnabled({ id: phone.id, enabled: true });
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      yield* mailbox.devices.presence(desktopSession, desktop);
      assert.isEmpty(yield* offers(mailbox));
    }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps sending later mail to another phone when one stops answering", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const delivered: MailId[] = [];
      const { mailbox, arrivals } = yield* start((target, notice) =>
        target.id === phone.id
          ? Effect.never
          : Effect.sync(() => {
              if ("mailId" in notice) delivered.push(notice.mailId);
              return "sent" as const;
            }),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* mailbox.devices.register(otherSession, otherPhone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("1 second");
      yield* arrivals.deliver(letter(secondMail));
      yield* untilMailIs(mailbox, "open", secondMail);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(delivered, [mailId, secondMail]);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("hands unopened mail to each phone once, only after the last desktop goes away", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices, web } = yield* registered;
      yield* devices.register(otherSession, secondDesk);
      yield* devices.register(otherSession, otherPhone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      assert.sameMembers(
        (yield* offers(mailbox)).map(({ deviceId }) => deviceId),
        [desktop.id, secondDesk.id],
      );
      yield* showOnDesk(mailbox);
      yield* devices.presence(desktopSession, away);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* devices.presence(otherSession, { id: secondDesk.id, active: false });
      const first = yield* Queue.take(pushes);
      const second = yield* Queue.take(pushes);
      assert.sameMembers([first.id, second.id], [phone.id, otherPhone.id]);
      assert.deepStrictEqual(first.notice, {
        mailId,
        sender: letter().envelope.from.machine,
        badge: 1,
        queuedAt: at("10:00:00"),
      });
      yield* devices.presence(desktopSession, desktop);
      yield* devices.presence(desktopSession, away);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      assert.strictEqual(yield* Queue.size(web), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("a heartbeat buys another 90 seconds, and a dead desktop can't hold the phone", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* showOnDesk(mailbox);
      yield* TestClock.adjust("60 seconds");
      yield* devices.presence(desktopSession, desktop);
      yield* TestClock.adjust("89 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
    }).pipe(Effect.provide(machine)),
  );

  it.effect.each(["opened", "answered"] as const)(
    "doesn't hand off mail %s on another client",
    (action) =>
      Effect.gen(function* () {
        const { mailbox, arrivals, devices, pushes, stop, start } = yield* registered;
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        if (action === "opened") yield* mailbox.opened(opened);
        else yield* mailbox.done(done);
        yield* devices.presence(desktopSession, away);
        yield* stop;
        const fresh = yield* start();
        yield* fresh.mailbox.devices.presence(desktopSession, away);
        yield* fresh.arrivals.deliver(letter(secondMail));
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          mailId: secondMail,
          sender: letter().envelope.from.machine,
          badge: action === "opened" ? 2 : 1,
          queuedAt: at("10:00:00"),
        });
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* Queue.size(pushes), 0);
      }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps the handoff through restart, waits for present desktops and never resends", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, stop, start } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("1 second");
      yield* stop;
      const fresh = yield* start();
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* fresh.mailbox.devices.presence(desktopSession, desktop);
      yield* showOnDesk(fresh.mailbox);
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* fresh.mailbox.devices.presence(desktopSession, away);
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* TestClock.adjust("1 second");
      yield* fresh.stop;
      yield* start();
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(yield* Queue.size(pushes), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("resumes past a phone already reached before a restart", () =>
    Effect.gen(function* () {
      const { start, pushes } = yield* setup;
      const started = yield* Deferred.make<void>();
      const first = yield* start((target) =>
        target.id === phone.id
          ? Effect.succeed("sent")
          : Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      );
      yield* first.mailbox.devices.register(phoneSession, phone);
      yield* first.mailbox.devices.register(otherSession, otherPhone);
      yield* first.arrivals.deliver(letter());
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      yield* first.stop;
      yield* start();
      assert.strictEqual((yield* Queue.take(pushes)).id, otherPhone.id);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.size(pushes), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "coalesces notices opened elsewhere, sends a quiet count change, then stays quiet",
    () =>
      Effect.gen(function* () {
        const { start, pushes } = yield* setup;
        const { mailbox, arrivals } = yield* start();
        yield* mailbox.devices.register(phoneSession, phone);
        yield* arrivals.deliver(letter());
        yield* Queue.take(pushes);
        yield* arrivals.deliver(letter(secondMail));
        yield* Queue.take(pushes);
        yield* mailbox.opened(opened);
        yield* mailbox.opened({ ...opened, mailId: secondMail });
        yield* TestClock.adjust("3 seconds");
        const { notice } = yield* Queue.take(pushes);
        assert.deepStrictEqual(notice, { clearedMailIds: [mailId, secondMail], badge: 2 });
        yield* mailbox.done(done);
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          clearedMailIds: [],
          badge: 1,
        });
        yield* mailbox.opened({ ...opened, mailId: secondMail });
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* Queue.size(pushes), 0);
      }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "keeps identity and switches through token changes and refuses another session's updates",
    () =>
      Effect.gen(function* () {
        const { devices, arrivals, pushes, mailbox, web } = yield* registered;
        yield* Effect.flip(devices.presence(otherSession, away));
        yield* Effect.flip(devices.register(otherSession, phone));
        yield* devices.setEnabled({ id: phone.id, enabled: false });
        yield* devices.register(phoneSession, { ...phone, token: otherPhone.token });
        yield* devices.presence(desktopSession, away);
        const listed = (yield* snapshotWhere(mailbox, () => true)).notifications;
        assert.deepStrictEqual(listed, {
          hasApnsKey: true,
          devices: [
            { ...desktop, active: false, enabled: true, connected: true },
            { id: phone.id, name: phone.name, kind: "iphone", hasToken: true, enabled: false },
          ],
          desktopNotices: [],
        });
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(pushes), 0);
        assert.strictEqual(yield* Queue.size(web), 0);
        yield* mailbox.opened(opened);
        yield* devices.setEnabled({ id: phone.id, enabled: true });
        yield* arrivals.deliver(letter(secondMail));
        const delivered = yield* Queue.take(pushes);
        assert.strictEqual(delivered.id, phone.id);
        assert.strictEqual(delivered.token, Redacted.value(otherPhone.token));
        assert.deepStrictEqual(delivered.notice, {
          mailId: secondMail,
          sender: letter().envelope.from.machine,
          badge: 2,
          queuedAt: at("10:00:01"),
        });
      }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps an install switched off across sign-out, a day away and a server restart", () =>
    Effect.gen(function* () {
      const { devices, repo, stop, start } = yield* registered;
      for (const id of [desktop.id, phone.id]) yield* devices.setEnabled({ id, enabled: false });
      yield* stop;
      yield* repo.revoke({ sessionId: desktopSession, revokedAt: yield* DateTime.now });
      yield* repo.revoke({ sessionId: phoneSession, revokedAt: yield* DateTime.now });
      const interim = yield* start();
      yield* TestClock.adjust("1 second");
      yield* interim.stop;
      yield* TestClock.adjust("1 day");
      const { mailbox } = yield* start();
      yield* TestClock.adjust("1 second");
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* sql`SELECT id FROM mailbox_device`, []);
      const deskAgain = AuthSessionId.make("new desktop session");
      const phoneAgain = AuthSessionId.make("new phone session");
      yield* issueSessions(deskAgain, phoneAgain);
      yield* mailbox.devices.register(deskAgain, desktop);
      yield* mailbox.devices.register(phoneAgain, { ...phone, token: otherPhone.token });
      const listed = snapshotWhere(mailbox, () => true).pipe(
        Effect.map(({ notifications }) => notifications?.devices.map(({ enabled }) => enabled)),
      );
      assert.deepStrictEqual(yield* listed, [false, false]);
      yield* mailbox.devices.setEnabled({ id: desktop.id, enabled: true });
      yield* mailbox.devices.remove({ id: phone.id });
      yield* mailbox.devices.register(phoneAgain, phone);
      assert.deepStrictEqual(yield* listed, [true, true]);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("retires a rejected token only if the phone hasn't replaced it in flight", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const attempts = yield* Queue.unbounded<string>();
      const rejected = yield* Deferred.make<void>();
      const { mailbox, arrivals } = yield* start((target) =>
        Queue.offer(attempts, Redacted.value(target.token)).pipe(
          Effect.andThen(Deferred.await(rejected)),
          Effect.as("invalid" as const),
        ),
      );
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      assert.strictEqual(yield* Queue.take(attempts), Redacted.value(phone.token));
      yield* mailbox.devices.register(phoneSession, { ...phone, token: otherPhone.token });
      yield* Deferred.succeed(rejected, undefined);
      assert.strictEqual(yield* Queue.take(attempts), Redacted.value(otherPhone.token));
      yield* snapshotWhere(
        mailbox,
        ({ notifications }) =>
          notifications?.devices.some((device) => device.kind === "iphone" && !device.hasToken) ??
          false,
      );
      yield* arrivals.deliver(letter(secondMail));
      yield* untilMailIs(mailbox, "open", secondMail);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Queue.size(attempts), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps an expired phone until revocation or 60 days of silence", () =>
    Effect.gen(function* () {
      const { repo, stop, start, pushes } = yield* registered;
      yield* stop;
      yield* TestClock.adjust("14 days");
      const next = yield* start();
      yield* next.mailbox.devices.presence(desktopSession, away);
      yield* next.arrivals.deliver(letter());
      yield* untilMailIs(next.mailbox, "open");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.size(pushes), 1);
      yield* next.stop;
      yield* repo.revoke({ sessionId: desktopSession, revokedAt: yield* DateTime.now });
      yield* TestClock.adjust("46 days");
      const last = yield* start();
      assert.deepStrictEqual(
        (yield* snapshotWhere(last.mailbox, () => true)).notifications?.devices,
        [],
      );
    }).pipe(Effect.provide(machine)),
  );

  it.effect("only a device manager can transfer a live registration to a new session", () =>
    Effect.gen(function* () {
      const { devices } = yield* registered;
      yield* Effect.flip(devices.register(otherSession, desktop));
      yield* devices.register(otherSession, desktop, { canManage: true });
      yield* Effect.flip(devices.presence(desktopSession, away));
      yield* devices.presence(otherSession, away);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("drops revoked clients and restores web delivery when no device is connected", () =>
    Effect.gen(function* () {
      const { repo, mailbox, arrivals, devices, pushes, web } = yield* registered;
      const sql = yield* SqlClient.SqlClient;
      yield* repo.revoke({ sessionId: phoneSession, revokedAt: yield* DateTime.now });
      yield* repo.revoke({ sessionId: desktopSession, revokedAt: yield* DateTime.now });
      yield* TestClock.adjust("1 minute");
      yield* Effect.flip(devices.register(phoneSession, phone));
      yield* Effect.flip(devices.presence(desktopSession, desktop));
      yield* arrivals.deliver(letter());
      assert.strictEqual(yield* Queue.take(web), mailId);
      assert.deepStrictEqual(
        (yield* snapshotWhere(mailbox, () => true)).notifications?.devices,
        [],
      );
      assert.deepStrictEqual(yield* sql`SELECT id FROM mailbox_device`, []);
      assert.strictEqual(yield* Queue.size(pushes), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("falls back to subscribed browsers for a phone without a key and allows removal", () =>
    Effect.gen(function* () {
      yield* sessions;
      const web = yield* Queue.unbounded<MailId>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        notify: (notice, progress) =>
          Effect.gen(function* () {
            if (progress?.stillWanted && !(yield* progress.stillWanted)) return { reached: 0 };
            yield* Queue.offer(web, notice.mailId);
            return { reached: 1 };
          }),
      });
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      const state = yield* untilMailIs(mailbox, "open");
      assert.isFalse(state.notifications?.hasApnsKey);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Queue.size(web), 1);
      assert.strictEqual(yield* Queue.take(web), mailId);
      yield* mailbox.devices.remove({ id: phone.id });
      yield* arrivals.deliver(letter(secondMail));
      assert.strictEqual(yield* Queue.take(web), secondMail);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("does not hand off a pending alert after the user brings a timed reply back", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, devices, pushes } = yield* registered;
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("1 second");
      const id = messageIdOf("later");
      yield* arrivals.writeBack({
        mailId,
        key,
        message: {
          id,
          at: at("10:00:01"),
          deliverAt: at("10:02:00"),
          body: "One more question",
          questions: [colour],
        },
        files: [],
      });
      yield* mailbox.delay({ mailIds: [mailId], until: null, waitingReplyId: id });
      const detail = yield* mailbox.get({ mailId });
      assert.isUndefined(detail.broughtBack);
      assert.strictEqual(detail.messages.at(-1)?.id, id);
      yield* devices.presence(desktopSession, away);
      yield* setTime("10:02:01");
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, { badge: 1, clearedMailIds: [] });
      assert.strictEqual(yield* Queue.size(pushes), 0);
    }).pipe(Effect.provide(machine)),
  );

  it.effect("announces only when mail, timed replies and put-off mail actually come due", () =>
    Effect.gen(function* () {
      const { start, pushes } = yield* setup;
      const { mailbox, arrivals } = yield* start();
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver({
        ...letter(),
        envelope: envelopeOf(mailId, { deliverAt: at("10:02:00") }),
      });
      yield* setTime("10:01:59");
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* setTime("10:02:00");
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* mailbox.delay({ mailIds: [mailId], until: at("10:03:00") });
      yield* setTime("10:02:05");
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
        clearedMailIds: [mailId],
        badge: 0,
      });
      yield* setTime("10:03:00");
      assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
      yield* mailbox.done(done);
      const reply = (name: string, deliverAt?: string) =>
        arrivals.writeBack({
          mailId,
          key,
          message: {
            id: messageIdOf(name),
            at: at("10:03:01"),
            body: name,
            ...(deliverAt ? { deliverAt, questions: [colour] } : {}),
          },
          files: [],
        });
      yield* reply("thanks");
      yield* reply("please decide", at("10:04:00"));
      yield* setTime("10:03:59");
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
        clearedMailIds: [mailId],
        badge: 0,
      });
      assert.strictEqual(yield* Queue.size(pushes), 0);
      yield* setTime("10:04:00");
      assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
        mailId,
        badge: 1,
        sender: letter().envelope.from.machine,
        queuedAt: at("10:04:00"),
      });
    }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "clears alerts and stays quiet while a chat waits on its agent, then announces the reply",
    () =>
      Effect.gen(function* () {
        const { start, pushes, web } = yield* setup;
        const { mailbox, arrivals } = yield* start();
        yield* mailbox.devices.register(phoneSession, phone);
        yield* arrivals.deliver(letter());
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          mailId,
          badge: 1,
          sender: letter().envelope.from.machine,
          queuedAt: at("10:00:00"),
        });
        const [first] = says("chat", words("Could you check the fee?")).mails;
        yield* mailbox.reply({
          surface: "web",
          mails: [{ ...first, kind: { is: "chat", by: "user" } }],
        });
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          clearedMailIds: [mailId],
          badge: 0,
        });
        yield* mailbox.devices.register(desktopSession, desktop);
        yield* TestClock.adjust("1 minute");
        assert.isEmpty(yield* offers(mailbox));
        assert.strictEqual(yield* Queue.size(pushes), 0);
        assert.strictEqual(yield* Queue.size(web), 0);
        yield* mailbox.devices.presence(desktopSession, away);
        yield* arrivals.writeBack({
          mailId,
          key,
          message: {
            id: messageIdOf("agent-answer"),
            at: at("10:01:10"),
            body: "It is 2%.",
          },
          files: [],
        });
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          mailId,
          badge: 1,
          sender: letter().envelope.from.machine,
          queuedAt: DateTime.formatIso(yield* DateTime.now),
        });
      }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "hands off immediately to another desktop, phone, and web push when a desktop reports unable",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals, devices, pushes, web } = yield* registered;
        yield* devices.register(otherSession, secondDesk);
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        const firstOffers = yield* offers(mailbox);
        assert.sameMembers(
          firstOffers.map(({ deviceId }) => deviceId),
          [desktop.id, secondDesk.id],
        );
        const firstEventId = firstOffers[0]!.eventId;

        yield* devices.presence(desktopSession, {
          ...desktop,
          unable: [firstEventId],
          alertsBlocked: true,
        });
        yield* TestClock.adjust(1);
        assert.strictEqual(yield* Queue.size(pushes), 0);
        assert.deepStrictEqual(
          (yield* offers(mailbox)).map(({ deviceId }) => deviceId),
          [secondDesk.id],
        );
        const blockedList = (yield* snapshotWhere(mailbox, () => true)).notifications?.devices;
        const blockedDesktop = blockedList?.find((device) => device.id === desktop.id);
        assert.isTrue(blockedDesktop?.kind === "desktop" && blockedDesktop.alertsBlocked === true);

        yield* devices.presence(otherSession, {
          ...secondDesk,
          unable: [firstEventId],
          alertsBlocked: true,
        });
        yield* TestClock.adjust(1);
        assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);
        assert.isEmpty(yield* offers(mailbox));
        assert.strictEqual(yield* Queue.size(web), 0);

        yield* devices.setEnabled({ id: phone.id, enabled: false });
        yield* devices.presence(desktopSession, { ...desktop, alertsBlocked: false });
        yield* devices.presence(otherSession, {
          ...secondDesk,
          active: false,
          alertsBlocked: false,
        });
        yield* arrivals.deliver(letter(secondMail));
        yield* untilMailIs(mailbox, "open", secondMail);
        const secondOffers = yield* offers(mailbox);
        assert.deepStrictEqual(
          secondOffers.map(({ deviceId }) => deviceId),
          [desktop.id],
        );
        const secondEventId = secondOffers[0]!.eventId;

        yield* devices.presence(desktopSession, {
          ...desktop,
          unable: [secondEventId],
          alertsBlocked: true,
        });
        yield* TestClock.adjust(1);
        assert.deepStrictEqual(
          (yield* offers(mailbox)).map(({ deviceId }) => deviceId),
          [secondDesk.id],
        );
        assert.strictEqual(yield* Queue.size(web), 0);

        yield* devices.presence(otherSession, {
          ...secondDesk,
          active: false,
          unable: [secondEventId],
          alertsBlocked: true,
        });
        yield* TestClock.adjust(1);
        assert.strictEqual(yield* Queue.take(web), secondMail);
        assert.isEmpty(yield* offers(mailbox));

        yield* devices.presence(desktopSession, { ...desktop, alertsBlocked: false });
        const cleared = (yield* snapshotWhere(mailbox, () => true)).notifications?.devices.find(
          (device) => device.id === desktop.id,
        );
        assert.isTrue(cleared?.kind === "desktop" && cleared.alertsBlocked === undefined);
      }).pipe(Effect.provide(machine)),
  );

  it.effect(
    "fails over immediately for an unfocused blocked desktop while keeping foreground offers when focused",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals, devices, pushes, web } = yield* registered;
        const thirdMail = mailIdOf("third");
        const fourthMail = mailIdOf("fourth");

        yield* devices.presence(desktopSession, {
          ...desktop,
          alertsBlocked: true,
          focused: false,
        });
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        yield* TestClock.adjust(1);
        assert.isEmpty(yield* offers(mailbox));
        assert.strictEqual((yield* Queue.take(pushes)).id, phone.id);

        yield* devices.setEnabled({ id: phone.id, enabled: false });
        yield* arrivals.deliver(letter(secondMail));
        yield* untilMailIs(mailbox, "open", secondMail);
        yield* TestClock.adjust(1);
        assert.isEmpty(yield* offers(mailbox));
        assert.strictEqual(yield* Queue.take(web), secondMail);

        yield* devices.presence(desktopSession, {
          ...desktop,
          alertsBlocked: true,
          focused: true,
        });
        yield* arrivals.deliver(letter(thirdMail));
        yield* untilMailIs(mailbox, "open", thirdMail);
        assert.deepStrictEqual(
          (yield* offers(mailbox)).map(({ deviceId, mailId }) => ({ deviceId, mailId })),
          [{ deviceId: desktop.id, mailId: thirdMail }],
        );
        assert.strictEqual(yield* Queue.size(web), 0);

        yield* devices.presence(desktopSession, {
          ...desktop,
          alertsBlocked: true,
          focused: false,
        });
        yield* TestClock.adjust(1);
        assert.isEmpty(yield* offers(mailbox));
        assert.strictEqual(yield* Queue.take(web), thirdMail);

        yield* devices.setEnabled({ id: desktop.id, enabled: true });
        const afterToggle = (yield* snapshotWhere(mailbox, () => true)).notifications?.devices.find(
          (device) => device.id === desktop.id,
        );
        assert.isTrue(afterToggle?.kind === "desktop" && afterToggle.alertsBlocked === undefined);

        yield* arrivals.deliver(letter(fourthMail));
        yield* untilMailIs(mailbox, "open", fourthMail);
        assert.deepStrictEqual(
          (yield* offers(mailbox)).map(({ deviceId, mailId }) => ({ deviceId, mailId })),
          [{ deviceId: desktop.id, mailId: fourthMail }],
        );
      }).pipe(Effect.provide(machine)),
  );
});
