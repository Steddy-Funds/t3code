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

import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as MailApns from "./MailApns.ts";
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
  setTime,
  snapshotWhere,
  startMailboxWith,
  untilMailIs,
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
  const start = (send?: MailApns.MailApns["Service"]["send"]) =>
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
      notify: ({ mailId }) => Queue.offer(web, mailId).pipe(Effect.as({ reached: 1 })),
    });
  return { repo, pushes, web, start };
});

const registered = Effect.gen(function* () {
  const kit = yield* setup;
  const services = yield* kit.start();
  const { devices } = services.mailbox;
  yield* devices.register(desktopSession, desktop);
  yield* devices.register(phoneSession, phone);
  return { ...kit, ...services, devices };
});

describe("mail delivery through the apps", () => {
  it.effect("hands unopened mail to each phone once, only after the last desktop goes away", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals, pushes, devices, web } = yield* registered;
      yield* devices.register(otherSession, secondDesk);
      yield* devices.register(otherSession, otherPhone);
      yield* arrivals.deliver(letter());
      yield* untilMailIs(mailbox, "open");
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
        yield* fresh.arrivals.deliver(letter(secondMail));
        assert.deepStrictEqual((yield* Queue.take(pushes)).notice, {
          mailId: secondMail,
          sender: letter().envelope.from.machine,
          badge: action === "opened" ? 2 : 1,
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
            { ...desktop, active: false, enabled: true },
            { id: phone.id, name: phone.name, kind: "iphone", hasToken: true, enabled: false },
          ],
        });
        yield* arrivals.deliver(letter());
        yield* untilMailIs(mailbox, "open");
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(pushes), 0);
        assert.strictEqual(yield* Queue.size(web), 0);
        yield* devices.setEnabled({ id: phone.id, enabled: true });
        yield* arrivals.deliver(letter(secondMail));
        const delivered = yield* Queue.take(pushes);
        assert.strictEqual(delivered.id, phone.id);
        assert.strictEqual(delivered.token, Redacted.value(otherPhone.token));
        assert.deepStrictEqual(delivered.notice, {
          mailId: secondMail,
          sender: letter().envelope.from.machine,
          badge: 2,
        });
      }).pipe(Effect.provide(machine)),
  );

  it.effect("keeps an install switched off across sign-out, a day away and a server restart", () =>
    Effect.gen(function* () {
      const { devices, repo, stop, start } = yield* registered;
      for (const id of [desktop.id, phone.id]) yield* devices.setEnabled({ id, enabled: false });
      yield* stop;
      yield* repo.revoke({ sessionId: desktopSession, revokedAt: yield* DateTime.now });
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

  it.effect(
    "drops revoked and expired sessions and restores web delivery when no device is enabled",
    () =>
      Effect.gen(function* () {
        const { repo, mailbox, arrivals, devices, pushes, web } = yield* registered;
        const sql = yield* SqlClient.SqlClient;
        yield* repo.revoke({ sessionId: phoneSession, revokedAt: yield* DateTime.now });
        yield* sql`UPDATE auth_sessions SET expires_at = ${at("10:00:01")} WHERE session_id = ${desktopSession}`;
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

  it.effect("lists phones without a key, suppresses web delivery, and allows removal", () =>
    Effect.gen(function* () {
      yield* sessions;
      const web = yield* Queue.unbounded<MailId>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        notify: (notice) => Queue.offer(web, notice.mailId).pipe(Effect.as({ reached: 1 })),
      });
      yield* mailbox.devices.register(phoneSession, phone);
      yield* arrivals.deliver(letter());
      const state = yield* untilMailIs(mailbox, "open");
      assert.isFalse(state.notifications?.hasApnsKey);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Queue.size(web), 0);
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
      assert.isTrue((yield* mailbox.get({ mailId })).broughtBack);
      yield* devices.presence(desktopSession, away);
      yield* setTime("10:02:01");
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
      });
    }).pipe(Effect.provide(machine)),
  );
});
