import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { AuthSessionId, type FireRemindInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { linkedMachines, senderMachine } from "../mailbox/LinkedMachines.testkit.ts";
import { MailFromT3 } from "../mailbox/MailOutbox.ts";
import {
  at,
  envelopeOf,
  key,
  mailIdOf,
  overLink,
  says,
  setTime,
  snapshotWhere,
  untilMailIs,
  words,
} from "../mailbox/Mailbox.testkit.ts";
import { makeRemind } from "./FireReminders.ts";

const draft = { id: "logo", rev: 1, text: "Darken the crust", pictures: 0, apps: [] };
const today: FireRemindInput = {
  device: "Laptop",
  day: "2026-12-26",
  at: at("18:00:00"),
  drafts: [draft],
};
const tomorrow = { ...today, day: "2026-12-27", at: "2026-12-27T18:00:00.000Z" };

const start = Effect.fn("test.start")(function* (
  machine: Effect.Success<ReturnType<typeof senderMachine>>,
) {
  const services = yield* machine.start;
  const { fromT3, store, until } = services;
  const remind = yield* makeRemind.pipe(Effect.provideService(MailFromT3, fromT3));
  const scheduled = ({ device, day }: FireRemindInput) =>
    store.scheduled({ series: `fire:${device}`, day }).pipe(store.read("test"));
  const atMailbox = (input: FireRemindInput) =>
    until(scheduled(input), (mail) => mail?.deliveredAt != null).pipe(Effect.map((mail) => mail!));
  return { ...services, remind, scheduled, atMailbox };
});

const run = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(setTime("17:59:59"), body)).pipe(
    Effect.provide(NodeHttpServer.layerTest),
  );

it.effect(
  "replaces only this device's pending reminder, preserving the revision and no picture data",
  () =>
    run(
      Effect.gen(function* () {
        const { remind, atMailbox, fromT3, mailbox, scheduled } = yield* start(
          yield* senderMachine(),
        );
        const other = { ...today, device: "Another" };
        yield* remind(today);
        const original = yield* atMailbox(today);
        expect(original.envelope.draft.title).toBe("1 draft you didn't send");
        yield* remind(other);
        yield* atMailbox(other);
        const pictures = {
          id: "shots",
          rev: 3,
          text: " ",
          pictures: 2,
          apps: ["Browser", "Editor"],
          accessibleText: "never copied",
          image: "never copied",
        };
        const both = {
          id: "header",
          rev: 1,
          text: "Tighten the header",
          pictures: 1,
          apps: ["Safari"],
        };
        const edited = {
          ...today,
          drafts: [{ ...draft, rev: 2, text: "Darker logo" }, pictures, both],
        };
        yield* Effect.all([remind(edited), remind(edited)], { concurrency: "unbounded" });
        const current = yield* atMailbox(today);
        expect(current.id).not.toBe(original.id);
        expect(current.envelope.draft).toMatchObject({
          kind: "reminder",
          title: "3 drafts you didn't send",
          deliverAt: today.at,
          questions: [
            {
              id: JSON.stringify(["fire", today.device, draft.id, 2]),
              header: "Darker logo",
              question: "Darker logo",
              options: [{ label: "Fire" }, { label: "Keep" }, { label: "Delete" }],
            },
            {
              header: "2 pictures · Browser, Editor",
              question: "2 pictures · Browser, Editor",
              options: [{ label: "Open" }, { label: "Keep" }, { label: "Delete" }],
            },
            {
              header: "1 picture · Safari",
              question: "Tighten the header",
              options: [{ label: "Fire" }, { label: "Keep" }, { label: "Delete" }],
            },
          ],
        });
        expect(current.envelope.draft.questions.map((item) => item.header)).not.toContain(
          "Draft 1",
        );
        expect(current.envelope.draft.questions.map((item) => item.header)).not.toContain(
          "Draft 2",
        );
        expect(current.envelope.files).toEqual([]);
        expect(JSON.stringify(current.envelope)).not.toContain("never copied");
        expect(yield* fromT3.open).toHaveLength(2);
        yield* remind({ ...other, drafts: [] });
        expect(yield* scheduled(other)).toBeNull();
        yield* TestClock.adjust("1 second");
        const { mails } = yield* untilMailIs(mailbox, "open", current.id);
        expect(mails.map((mail) => mail.id)).toEqual([current.id]);
        yield* remind(today);
        yield* remind({ ...today, at: at("19:00:00") });
        expect((yield* scheduled(today))?.id).toBe(current.id);
        expect(yield* fromT3.open).toHaveLength(1);
      }),
    ),
);

it.effect(
  "a scheduled replacement takes back yesterday's unanswered reminder only when due, even across restart",
  () =>
    run(
      Effect.gen(function* () {
        const machine = yield* senderMachine();
        const first = yield* start(machine);
        yield* first.remind(today);
        const previous = yield* first.atMailbox(today);
        yield* TestClock.adjust("1 second");
        yield* untilMailIs(first.mailbox, "open", previous.id);
        yield* first.remind(tomorrow);
        const next = yield* first.atMailbox(tomorrow);
        expect(yield* first.fromT3.open).toHaveLength(2);
        yield* first.stop;
        yield* TestClock.setTime(Date.parse(tomorrow.at));
        const second = yield* start(machine);
        yield* second.until(second.fromT3.open, (rows) => rows.length === 1);
        const { mails } = yield* snapshotWhere(
          second.mailbox,
          ({ mails }) => mails.length === 1 && mails[0]?.id === next.id,
        );
        expect(mails[0]?.id).toBe(next.id);
        expect((yield* second.scheduled(today))?.closing?.outcome).toBe("withdrawn");
      }),
    ),
);

it.effect(
  "a late sync cannot send another reminder after an answer or resurrect a missed one",
  () =>
    run(
      Effect.gen(function* () {
        const { remind, mailbox, fromT3, until, atMailbox, scheduled } = yield* start(
          yield* senderMachine(),
        );
        yield* remind(today);
        const mail = yield* atMailbox(today);
        yield* TestClock.adjust("1 second");
        yield* untilMailIs(mailbox, "open", mail.id);
        const question = mail.envelope.draft.questions[0]!;
        yield* mailbox.reply(
          says(
            "answer",
            words("", { answers: { [question.id]: { picked: ["Keep"] } } }),
            1,
            mail.id,
          ),
        );
        yield* TestClock.adjust("10 seconds");
        yield* until(fromT3.open, (rows) => rows.length === 0);
        yield* remind({ ...today, at: at("18:30:00") });
        yield* remind({ ...today, device: "Late" });
        expect(yield* fromT3.open).toEqual([]);
        expect((yield* scheduled(today))?.id).toBe(mail.id);
        expect((yield* Effect.flip(remind({ ...today, at: "bad" }))).reason).toBe("refused");
      }),
    ),
);

it.effect("a linked mailbox retires yesterday's reminder while the sending laptop sleeps", () =>
  run(
    Effect.gen(function* () {
      const { desk, laptop } = yield* linkedMachines;
      const first = yield* start(laptop);
      yield* first.remind(today);
      const previous = yield* first.atMailbox(today);
      yield* TestClock.adjust("1 second");
      yield* untilMailIs(desk.mailbox, "open", previous.id);
      yield* first.remind(tomorrow);
      const next = yield* first.atMailbox(tomorrow);
      yield* first.stop;
      yield* TestClock.setTime(Date.parse(tomorrow.at));
      const { mails } = yield* untilMailIs(desk.mailbox, "open", next.id);
      expect(mails.map((mail) => mail.id)).toEqual([next.id]);
    }),
  ),
);

it.effect(
  "a replacement waiting for the original mail's lock never withdraws an open reminder",
  () =>
    run(
      Effect.gen(function* () {
        const { store, remind, atMailbox, mailbox } = yield* start(yield* senderMachine());
        yield* remind(today);
        const original = yield* atMailbox(today);
        const editing = yield* store.alone(
          original.id,
          Effect.gen(function* () {
            const fiber = yield* remind({ ...today, drafts: [{ ...draft, rev: 2 }] }).pipe(
              Effect.forkScoped,
            );
            yield* TestClock.adjust("1 second");
            yield* untilMailIs(mailbox, "open", original.id);
            return fiber;
          }),
        );
        yield* Fiber.join(editing);
        expect((yield* atMailbox(today)).closing).toBeNull();
      }),
    ),
);

it.effect("a lost future reminder can be scheduled again with the same drafts", () =>
  run(
    Effect.gen(function* () {
      const { store, remind, atMailbox } = yield* start(yield* senderMachine());
      yield* remind(today);
      const original = yield* atMailbox(today);
      yield* store.lost(original.mailbox, [original.id], at("17:59:59")).pipe(store.change("test"));
      yield* remind(today);
      const restored = yield* atMailbox(today);
      expect(restored.id).not.toBe(original.id);
      expect(restored.lostAt).toBeNull();
    }),
  ),
);

it.effect("a linked mailbox ignores scheduled-only withdrawals received after the deadline", () =>
  run(
    Effect.gen(function* () {
      const { desk, laptop } = yield* linkedMachines;
      const { remind, atMailbox } = yield* start(laptop);
      yield* remind(today);
      const original = yield* atMailbox(today);
      yield* TestClock.adjust("1 second");
      yield* untilMailIs(desk.mailbox, "open", original.id);
      const response = yield* desk.arrivals.withdraw({
        mailId: original.id,
        key: original.key,
        onlyIfNotDue: true,
      });
      expect(response.outcome).toBe("already_due");
    }),
  ),
);

it.effect("two links with identical labels and claims cannot retire each other's reminders", () =>
  run(
    Effect.gen(function* () {
      const { arrivals, mailbox } = yield* start(yield* senderMachine());
      const deliver = (name: string, session: string, deliverAt: string) => {
        const id = mailIdOf(name);
        const envelope = envelopeOf(id, { kind: "reminder", deliverAt });
        return arrivals.deliver({
          key,
          arrivedOver: overLink,
          sessionId: AuthSessionId.make(session),
          envelope: {
            ...envelope,
            series: "fire:Laptop",
            from: { origin: "t3", machine: "Laptop", environmentId: envelope.from.environmentId },
          },
        });
      };
      yield* deliver("first", "one", at("17:59:57"));
      yield* untilMailIs(mailbox, "open", mailIdOf("first"));
      yield* deliver("other", "two", at("17:59:58"));
      yield* untilMailIs(mailbox, "open", mailIdOf("other"));
      yield* deliver("new", "one", at("17:59:59"));
      const { mails } = yield* untilMailIs(mailbox, "open", mailIdOf("new"));
      expect(mails.map((mail) => mail.id).sort()).toEqual(
        [mailIdOf("other"), mailIdOf("new")].sort(),
      );
    }),
  ),
);
