import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type MailFile,
  MailFileHash,
  MailFileName,
  type MailId,
  MailNotYourTurnError,
  type MailReplyKind,
  type MailSaid,
  type MailWritten,
  ThreadId,
} from "@t3tools/contracts";
import { buildMailReplyStatement } from "@t3tools/shared/mailReplySignedText";
import { computeRosterFromLog, verifyMessageSignature } from "@t3tools/shared/signatureVerify";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { key as testSigningKey } from "../identity/signing.testkit.ts";
import {
  at,
  colour,
  envelopeOf,
  key,
  keyOf,
  layerMachine,
  mailId,
  mailIdOf,
  messageIdOf,
  overLink,
  says,
  setTime,
  signedReply,
  snapshotWhere,
  startMailbox,
  startMailboxWith,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";
import type { Mailbox } from "./Mailbox.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const undone = (id: string | null) => ({
  mails: [{ mailId, messageId: id === null ? null : messageIdOf(id) }] as const,
});
const asked = (after = 0, closedAt: string | null = null) => ({
  asks: [{ mailId, key, after, closedAt }],
  arrivals: [],
  waitSeconds: 0,
});
const writesBack = (id: string, said: Partial<MailSaid> = {}, time = "10:05:00") => ({
  mailId,
  key,
  message: { id: messageIdOf(id), at: at(time), body: `the agent's ${id}`, ...said },
  files: [],
});
const eventsOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly type: string }>`
    SELECT type FROM mailbox_event ORDER BY event_id
  `;
  return rows.map(({ type }) => type);
});

const started = Effect.gen(function* () {
  yield* setTime("10:00:00");
  return yield* startMailbox;
});
const withOpenMail = Effect.gen(function* () {
  const services = yield* started;
  yield* services.arrivals.deliver({
    envelope: envelopeOf(mailId, { questions: [colour] }),
    key,
    arrivedOver: overLink,
  });
  yield* untilMailIs(services.mailbox, "open");
  return services;
});

describe("mail that arrives", () => {
  it.effect("is there once, under its own key and the link's name", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const sent = envelopeOf(mailId, { questions: [{ ...colour, predicted: "Blue" }] });
      const base64 = Buffer.from("<script>alert(1)</script>").toString("base64");
      const icon = { kind: "image", mimeType: "image/png", base64 } as const;
      const envelope = { ...sent, from: { ...sent.from, project: { title: "House", icon } } };
      yield* arrivals.deliver({ envelope, key, arrivedOver: overLink });
      yield* arrivals.deliver({ envelope, key, arrivedOver: overLink });
      const stranger = yield* arrivals
        .deliver({ envelope, key: keyOf("x"), arrivedOver: overLink })
        .pipe(Effect.flip);
      assert.strictEqual(stranger._tag, "MailNotFoundError");

      const snapshot = yield* untilMailIs(mailbox, "open");
      assert.strictEqual(snapshot.mails.length, 1);
      assert.deepStrictEqual(snapshot.mails[0]!.origin.arrivedOver, overLink);
      const detail = yield* mailbox.get({ mailId });
      assert.notInclude(encodeJson([snapshot, detail]), "predicted");
      assert.deepStrictEqual(detail.predictions, {});
      assert.deepStrictEqual([snapshot.newIcons, detail.icon], [{}, undefined]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("waits for the writer when only a linked machine says it is T3's own", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const toWrite = yield* Queue.unbounded<MailId>();
      const { arrivals } = yield* startMailboxWith({
        write: ({ id }) => Effect.andThen(Queue.offer(toWrite, id), Effect.never),
      });
      const { from, ...envelope } = envelopeOf();
      yield* arrivals.deliver({
        envelope: { ...envelope, from: { ...from, origin: "t3" } },
        key,
        arrivedOver: overLink,
      });
      assert.strictEqual(yield* Queue.take(toWrite), mailId);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("never waits for the writer when it is T3's own, however busy that one is", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const toWrite = yield* Queue.unbounded<MailId>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        write: ({ id }) => Effect.andThen(Queue.offer(toWrite, id), Effect.never),
      });
      const fromAgents = ["one", "two", "three", "four", "five"].map(mailIdOf);
      yield* Effect.forEach(fromAgents, (id) =>
        arrivals.deliver({ envelope: envelopeOf(id), key, arrivedOver: overLink }),
      );
      const beingWritten = yield* Queue.takeN(toWrite, 4);
      const { from, ...envelope } = envelopeOf(mailId, { kind: "today" });
      yield* arrivals.deliver({
        envelope: { ...envelope, from: { ...from, origin: "t3" } },
        key,
        arrivedOver: { via: "this_machine", machine: "Laptop" },
      });
      const { mails } = yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual(
        mails.flatMap(({ id, status }) => (status.state === "open" ? [id] : [])),
        [mailId],
      );
      assert.notInclude(beingWritten, mailId);
      assert.strictEqual(yield* Queue.size(toWrite), 0);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("waits unseen for its time, also over a restart", () =>
    Effect.gen(function* () {
      const first = yield* started;
      const later = mailIdOf("mail-withdrawn");
      const due = { deliverAt: at("12:00:00") };
      yield* first.arrivals.deliver({
        envelope: envelopeOf(mailId, due),
        key,
        arrivedOver: overLink,
      });
      yield* first.arrivals.deliver({
        envelope: envelopeOf(later, due),
        key,
        arrivedOver: overLink,
      });
      const early = yield* snapshotWhere(first.mailbox, () => true);
      assert.deepStrictEqual([early.mails, early.counts], [[], { open: 0, incoming: 0 }]);
      assert.strictEqual(
        (yield* first.mailbox.get({ mailId }).pipe(Effect.flip))._tag,
        "MailNotFoundError",
      );
      assert.strictEqual(
        (yield* first.arrivals.withdraw({ mailId: later, key })).outcome,
        "withdrawn",
      );
      yield* first.stop;

      const { mailbox } = yield* startMailbox;
      yield* setTime("12:00:00");
      const { mails } = yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual(
        mails.map(({ id, queuedAt }) => [id, queuedAt]),
        [[mailId, at("12:00:00")]],
      );
      assert.deepStrictEqual((yield* mailbox.closed({})).mails, []);
      assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 1);
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("mail waiting on the writer", () => {
  const sampleWritten: MailWritten = {
    title: "Door paint colour",
    message: "Pick a colour for the door.",
    writtenBy: "antigravity/gemini-4-neon",
  };

  it.effect("opens once in the agent's own words when 90 seconds pass", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<MailWritten | null>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        write: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      });
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* Deferred.await(started);
      const incoming = yield* untilMailIs(mailbox, "incoming");
      assert.deepStrictEqual(incoming.mails[0]?.status, { state: "incoming", waitsFor: "writer" });

      yield* TestClock.adjust("90 seconds");
      yield* untilMailIs(mailbox, "open");
      const detail = yield* mailbox.get({ mailId });
      assert.isNull(detail.written);
      assert.strictEqual(detail.title, "Pick a colour");
      const events = yield* eventsOf;
      assert.strictEqual(events.filter((type) => type === "queued").length, 1);
      assert.strictEqual(events.filter((type) => type === "written").length, 0);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("drops the late written version when the mail is opened first", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<MailWritten | null>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        write: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      });
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* Deferred.await(started);
      yield* mailbox.opened({ mailId, surface: "web" });

      yield* Deferred.succeed(gate, sampleWritten);
      yield* untilMailIs(mailbox, "open");
      const detail = yield* mailbox.get({ mailId });
      assert.isNull(detail.written);
      assert.strictEqual(detail.title, "Pick a colour");
      const events = yield* eventsOf;
      assert.strictEqual(events.filter((type) => type === "queued").length, 1);
      assert.strictEqual(events.filter((type) => type === "written").length, 0);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("queues once when the server restarts while the writer is running", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<MailWritten | null>();
      const first = yield* startMailboxWith({
        write: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      });
      yield* first.arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* Deferred.await(started);
      yield* first.stop;

      const { mailbox } = yield* startMailboxWith({
        write: () => Effect.succeed(sampleWritten),
      });
      yield* untilMailIs(mailbox, "open");
      const detail = yield* mailbox.get({ mailId });
      assert.deepStrictEqual(detail.written, sampleWritten);
      const events = yield* eventsOf;
      assert.strictEqual(events.filter((type) => type === "queued").length, 1);
      assert.strictEqual(events.filter((type) => type === "written").length, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("stays closed when withdrawn while the writer is running", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<MailWritten | null>();
      const { mailbox, arrivals } = yield* startMailboxWith({
        write: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      });
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* Deferred.await(started);
      assert.strictEqual((yield* arrivals.withdraw({ mailId, key })).outcome, "withdrawn");

      yield* Deferred.succeed(gate, sampleWritten);
      yield* TestClock.adjust("90 seconds");
      const detail = yield* mailbox.get({ mailId });
      assert.strictEqual(detail.status.state, "closed");
      assert.strictEqual(detail.closing?.outcome, "withdrawn");
      assert.isNull(detail.written);
      const events = yield* eventsOf;
      assert.strictEqual(events.filter((type) => type === "queued").length, 0);
      assert.strictEqual(events.filter((type) => type === "written").length, 0);
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("announcing a mail across a restart", () => {
  type BeforeStop = (mailbox: Mailbox["Service"]) => ReturnType<Mailbox["Service"]["opened"]>;
  const phone = "https://push.example/phone";
  const secondMail = mailIdOf("second");

  const stoppedWhileAnnouncing = Effect.fnUntraced(function* (
    beforeStop: BeforeStop = () => Effect.void,
  ) {
    yield* setTime("10:00:00");
    const announcing = yield* Deferred.make<void>();
    const { mailbox, arrivals, stop } = yield* startMailboxWith({
      notify: (_, progress) =>
        (progress?.onReached(phone) ?? Effect.void).pipe(
          Effect.andThen(Deferred.succeed(announcing, undefined)),
          Effect.andThen(Effect.never),
        ),
    });
    yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
    yield* Deferred.await(announcing);
    yield* beforeStop(mailbox);
    yield* stop;
  });

  const startAnnouncing = Effect.gen(function* () {
    const announced = yield* Queue.unbounded<{
      readonly mailId: MailId;
      readonly reached: ReadonlyArray<string>;
    }>();
    const services = yield* startMailboxWith({
      notify: (notice, { reached } = { reached: [], onReached: () => Effect.void }) =>
        Queue.offer(announced, { mailId: notice.mailId, reached }).pipe(Effect.as({ reached: 1 })),
    });
    return { ...services, announced };
  });

  const announcesOnlyTheNextMail = Effect.gen(function* () {
    const { arrivals, announced } = yield* startAnnouncing;
    yield* arrivals.deliver({
      envelope: envelopeOf(secondMail),
      key: keyOf("s"),
      arrivedOver: overLink,
    });
    assert.deepStrictEqual(yield* Queue.take(announced), { mailId: secondMail, reached: [] });
  });

  it.effect("goes on after the start, past the devices it had reached, and then never again", () =>
    Effect.gen(function* () {
      yield* stoppedWhileAnnouncing();

      const { announced, stop } = yield* startAnnouncing;
      assert.deepStrictEqual(yield* Queue.take(announced), { mailId, reached: [phone] });
      yield* TestClock.adjust("1 second");
      yield* stop;

      yield* announcesOnlyTheNextMail;
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each<[string, BeforeStop]>([
    ["is more than an hour old by then", () => setTime("11:00:01")],
    ["was opened before the stop", (mailbox) => mailbox.opened({ mailId, surface: "web" })],
  ])("stays quiet about a mail that %s", ([, beforeStop]) =>
    Effect.gen(function* () {
      yield* stoppedWhileAnnouncing(beforeStop);
      yield* announcesOnlyTheNextMail;
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("an answer or a chat", () => {
  const chat = { is: "chat", by: "user" } as const;
  const guess = { is: "chat", by: "t3" } as const;
  const answer = { is: "answer", by: "user" } as const;
  const waiting = { state: "open", waitingOnAgent: at("10:00:00") } as const;
  const pick = words("Does it come in gloss?", { answers: { colour: { picked: ["Blue"] } } });
  const send = (id: string, kind: MailReplyKind, reply = pick) => {
    const [mail] = says(id, reply).mails;
    return { surface: "web", mails: [{ ...mail, kind }] } as const;
  };
  const done = { mails: [{ mailId, lastSeen: 1 }] as const, surface: "web" as const };
  const open = Effect.fnUntraced(function* (helpers: Parameters<typeof startMailboxWith>[0]) {
    yield* setTime("10:00:00");
    const services = yield* startMailboxWith(helpers);
    yield* services.arrivals.deliver({
      envelope: envelopeOf(mailId, { questions: [colour] }),
      key,
      arrivedOver: overLink,
    });
    yield* untilMailIs(services.mailbox, "open");
    return services;
  });

  it.effect(
    "keeps a chat in the queue across a restart, counts the pick and announces the answer",
    () =>
      Effect.gen(function* () {
        const first = yield* withOpenMail;
        yield* first.mailbox.reply(send("chat", chat));
        const snapshot = yield* untilMailIs(first.mailbox, "open");
        assert.strictEqual(snapshot.counts.open, 0);
        assert.deepInclude(snapshot.mails[0], { status: waiting, questionCount: 0 });
        assert.deepStrictEqual((yield* first.arrivals.answers(asked())).mails, []);
        yield* first.stop;
        yield* TestClock.adjust("10 seconds");
        const { mailbox, arrivals } = yield* startMailbox;
        const detail = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(detail.status, waiting);
        assert.deepInclude(detail.messages.at(-1), { kind: chat, reply: pick });
        assert.deepInclude((yield* arrivals.answers(asked())).mails[0]?.messages[0], {
          kind: chat,
          reply: pick,
        });
        yield* mailbox.reply(send("also", chat, words("And matte?")));
        yield* mailbox.undo(undone("also"));
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
        yield* arrivals.writeBack(writesBack("yes"));
        const back = yield* untilMailIs(mailbox, "open");
        assert.strictEqual(back.counts.open, 1);
        assert.deepInclude(back.mails[0], {
          status: { state: "open" },
          opened: false,
          queuedAt: at("10:00:10"),
        });
        assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 2);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "keeps a chat waiting while an outside client fetches it, and announces its reply",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        const original = envelopeOf(mailId, { questions: [colour] });
        const { environmentId, machine } = original.from;
        yield* arrivals.deliver({
          envelope: { ...original, from: { environmentId, machine, origin: "external" } },
          key,
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open");
        yield* mailbox.reply(send("chat", chat));
        yield* TestClock.adjust("10 seconds");
        yield* arrivals.answers(asked());
        yield* arrivals.answers({
          ...asked(),
          asks: [],
          arrivals: [
            {
              mailId,
              key,
              messageId: messageIdOf("chat"),
              arrival: { reached: "nobody", reason: "outside_client", at: at("10:00:10") },
            },
          ],
        });
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
        assert.strictEqual((yield* untilMailIs(mailbox, "open")).counts.open, 0);
        yield* arrivals.writeBack(writesBack("yes"));
        assert.strictEqual((yield* untilMailIs(mailbox, "open")).counts.open, 1);
        assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 2);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("closes a chat as answered when its thread has moved, preserving the user's kind", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.reply(send("chat", chat));
      yield* TestClock.adjust("10 seconds");
      yield* arrivals.answers(asked());
      yield* arrivals.answers({
        ...asked(),
        asks: [],
        arrivals: [
          {
            mailId,
            key,
            messageId: messageIdOf("chat"),
            arrival: {
              reached: "moved_thread",
              at: at("10:00:10"),
              thread: {
                environmentId: EnvironmentId.make("other"),
                threadId: ThreadId.make("moved"),
              },
            },
          },
        ],
      });
      const detail = yield* mailbox.get({ mailId });
      assert.deepInclude(detail.status, { state: "closed", outcome: "answered" });
      assert.deepInclude(detail.messages.at(-1), { kind: chat });
      assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("reopens a late answer for another chat and restores the answer on Undo", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* open({ classify: () => Effect.succeed("answer") });
      yield* mailbox.reply(send("quick", guess, words("Sure")));
      yield* untilMailIs(mailbox, "held");
      yield* mailbox.reply(send("more", chat, words("When?")));
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
      yield* mailbox.undo(undone("more"));
      assert.deepInclude((yield* mailbox.get({ mailId })).status, {
        state: "held",
        outcome: "answered",
      });
      yield* TestClock.adjust("10 seconds");
      yield* mailbox.reply(send("after", chat, words("What time?")));
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, {
        state: "open",
        waitingOnAgent: at("10:00:10"),
      });
      yield* mailbox.undo(undone("after"));
      assert.deepInclude((yield* mailbox.get({ mailId })).status, {
        state: "closed",
        outcome: "answered",
      });
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "ends the delay on chat, announces an agent's reply and restores the delay on Undo",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* withOpenMail;
        const until = at("10:30:00");
        yield* mailbox.delay({ mailIds: [mailId], until });
        yield* mailbox.reply(send("chat", chat));
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
        yield* TestClock.adjust("1 second");
        yield* arrivals.writeBack(writesBack("yes"));
        assert.strictEqual((yield* untilMailIs(mailbox, "open")).counts.open, 1);
        assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 2);
        yield* mailbox.undo(undone("chat"));
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, {
          state: "delayed",
          until,
        });
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each([2, 6])("undoes a late answer on delayed mail after %i seconds", (seconds) =>
    Effect.gen(function* () {
      const { mailbox } = yield* open({
        classify: () => Effect.sleep("1 second").pipe(Effect.as("answer" as const)),
      });
      const until = at("10:00:05");
      yield* mailbox.delay({ mailIds: [mailId], until });
      yield* mailbox.reply(send("quick", guess));
      yield* TestClock.adjust(seconds * 1_000);
      assert.deepInclude((yield* mailbox.get({ mailId })).status, {
        state: "held",
        outcome: "answered",
      });
      yield* mailbox.undo(undone("quick"));
      assert.deepStrictEqual(
        (yield* mailbox.get({ mailId })).status,
        seconds < 5 ? { state: "delayed", until } : { state: "open" },
      );
      assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "advertises the word but keeps an old client's draft and message free of a verdict",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const { mailbox, arrivals } = yield* open({
          classify: () => {
            calls++;
            return Effect.succeed("chat");
          },
        });
        assert.strictEqual((yield* mailbox.get({ mailId })).supportsReplyKind, true);
        yield* mailbox.saveDraft({ mailId, newest: 1, reply: pick });
        yield* mailbox.reply(says("old", pick));
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(calls, 0);
        assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "closed");
        assert.isUndefined((yield* arrivals.answers(asked())).mails[0]?.messages[0]?.kind);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "saves through a hanging model, cancels replaced drafts and stops after three seconds",
    () =>
      Effect.gen(function* () {
        const active: string[] = [];
        const started = yield* Queue.unbounded<string>();
        const { mailbox } = yield* open({
          classify: ({ reply }) =>
            Effect.gen(function* () {
              active.push(reply.text);
              yield* Queue.offer(started, active.join(","));
              return yield* Effect.never;
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  active.splice(active.indexOf(reply.text), 1);
                }),
              ),
            ),
        });
        const save = (text: string) =>
          mailbox.saveDraft({ mailId, newest: 1, reply: words(text), predictKind: true });
        const first = yield* save("One").pipe(Effect.forkChild);
        assert.strictEqual(yield* Queue.take(started), "One");
        yield* TestClock.adjust("1 second");
        assert.isDefined(first.pollUnsafe());
        const second = yield* save("Two");
        assert.strictEqual(yield* Queue.take(started), "Two");
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).draft?.reply, words("Two"));
        assert.isNull(
          yield* mailbox.draftVerdict({
            mailId,
            savedAt: (yield* Fiber.join(first)).draft!.savedAt,
          }),
        );
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual(active, []);
        assert.isNull(yield* mailbox.draftVerdict({ mailId, savedAt: second.draft!.savedAt }));
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "undoes either kind, rejects a changed kind on retry and never revises a user flip",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const { mailbox, arrivals } = yield* open({
          classify: () => {
            calls++;
            return Effect.succeed("answer");
          },
        });
        yield* mailbox.reply(send("first", chat));
        assert.strictEqual(
          (yield* mailbox.reply(send("first", guess)).pipe(Effect.flip))._tag,
          "MailMessageIdReusedError",
        );
        yield* mailbox.undo(undone("first"));
        assert.strictEqual((yield* untilMailIs(mailbox, "open")).counts.open, 1);
        yield* mailbox.reply(send("second", answer));
        assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "held");
        yield* mailbox.undo(undone("second"));
        const restored = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(restored.draft?.reply, pick);
        assert.strictEqual(restored.questionCount, 1);
        yield* mailbox.reply(send("last", chat));
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(calls, 0);
        assert.deepStrictEqual(
          (yield* arrivals.answers(asked())).mails[0]?.messages.map(({ kind }) => kind),
          [chat],
        );
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("keeps a signed guess valid when it becomes an answer during Undo", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* open({ classify: () => Effect.succeed("answer") });
      const detail = yield* mailbox.get({ mailId });
      const signer = yield* testSigningKey("jordan");
      const row = yield* signedReply(signer, detail, pick, "quick", guess);
      const request = { surface: "web", mails: [row] } as const;
      const receipt = yield* mailbox.reply(request);
      yield* untilMailIs(mailbox, "held");
      assert.deepStrictEqual(yield* mailbox.reply(request), receipt);
      for (const changed of [
        { ...row, kind: { by: "t3", is: "answer" } as const },
        { ...row, kind: chat },
        { ...row, lastSeen: 2 },
        { ...row, signature: { ...row.signature!, armored: "different proof" } },
      ]) {
        const refusal = yield* mailbox
          .reply({ surface: "web", mails: [changed] })
          .pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "MailMessageIdReusedError");
      }
      yield* TestClock.adjust("10 seconds");
      const news = yield* arrivals.answers({ ...asked(), takesSignatures: true });
      const message = news.mails[0]!.messages[0]!;
      assert.deepStrictEqual(message.kind, { is: "answer", by: "t3" });
      assert.deepStrictEqual(message.signature, row.signature);
      const signature = message.signature!;
      const { signers, to, date } = signature.statement;
      const { statement, text } = buildMailReplyStatement({
        ...message,
        signers,
        to,
        date,
        scope: "sender",
        mailId,
        messageId: message.id,
        title: detail.originalTitle,
        messages: detail.messages,
      });
      assert.deepStrictEqual(statement, signature.statement);
      assert.notInclude(text, "Kind:");
      const verified = yield* Effect.promise(async () => {
        const roster = await computeRosterFromLog([
          {
            kind: "key-add",
            pinned: true,
            person: signer.person,
            github: signer.github,
            role: "person",
            publicKey: signer.publicKey,
            signedBy: null,
            armored: null,
            createdAt: at("09:00:00"),
          },
        ]);
        return verifyMessageSignature(signature, text, roster.snapshot);
      });
      assert.strictEqual(verified.verdict.is, "valid");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "shares the saved draft's call without holding Send, and remembers the submitted kind on retry",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let calls = 0;
        const { mailbox, arrivals } = yield* open({
          classify: () =>
            Effect.gen(function* () {
              calls++;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(finish);
              return "answer" as const;
            }),
        });
        const saved = yield* mailbox
          .saveDraft({ mailId, newest: 1, reply: pick, predictKind: true })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).draft?.reply, pick);
        const request = send("quick", guess);
        const receipt = yield* mailbox.reply(request);
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(saved);
        yield* untilMailIs(mailbox, "held");
        assert.strictEqual(calls, 1);
        assert.strictEqual((yield* mailbox.reply(request)).undoUntil, receipt.undoUntil);
        assert.strictEqual(
          (yield* mailbox.reply(send("quick", { is: "answer", by: "t3" })).pipe(Effect.flip))._tag,
          "MailMessageIdReusedError",
        );
        yield* TestClock.adjust("8 seconds");
        const message = (yield* arrivals.answers(asked())).mails[0]?.messages[0];
        assert.deepStrictEqual(message?.kind, { is: "answer", by: "t3" });
        assert.notProperty(message!, "submittedKind");
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "asks again on an edit, and delivers the final words as chat when the model fails",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const { mailbox, arrivals } = yield* open({
          classify: ({ reply }) => {
            seen.push(reply.text);
            return reply.text === "Yes" ? Effect.succeed("answer") : Effect.die("model failed");
          },
        });
        const saved = yield* mailbox.saveDraft({
          mailId,
          newest: 1,
          reply: words("Yes"),
          predictKind: true,
        });
        assert.strictEqual(
          yield* mailbox.draftVerdict({ mailId, savedAt: saved.draft!.savedAt }),
          "answer",
        );
        yield* mailbox.reply(send("edited", guess, words("Yes, but how much?")));
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(seen, ["Yes", "Yes, but how much?"]);
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
        assert.deepStrictEqual(
          (yield* arrivals.answers(asked())).mails[0]?.messages[0]?.kind,
          guess,
        );
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("ignores a verdict past Undo and a verdict for a message already undone", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* open({
        classify: ({ reply }) =>
          Effect.sleep(reply.text === "Later" ? "11 seconds" : "2 seconds").pipe(
            Effect.as("answer" as const),
          ),
      });
      yield* mailbox.reply(send("retracted", guess));
      yield* mailbox.undo(undone("retracted"));
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, { state: "open" });
      yield* mailbox.reply(send("late", guess, words("Later")));
      yield* TestClock.adjust("12 seconds");
      assert.deepStrictEqual(
        (yield* arrivals.answers(asked())).mails[0]?.messages.map(({ kind }) => kind),
        [guess],
      );
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, {
        state: "open",
        waitingOnAgent: at("10:00:03"),
      });
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("keeps a scheduled reply and a delay, and restores the chat on Undo Done", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.reply(send("chat", chat));
      const later = writesBack("later");
      yield* arrivals.writeBack({
        ...later,
        message: { ...later.message, deliverAt: at("10:30:00") },
      });
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
      yield* mailbox.done(done);
      yield* mailbox.undo(undone(null));
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, waiting);
      yield* mailbox.delay({ mailIds: [mailId], until: at("10:20:00") });
      yield* setTime("10:20:00");
      const before = yield* untilMailIs(mailbox, "open");
      assert.strictEqual(before.counts.open, 0);
      assert.deepStrictEqual(before.mails[0]?.status, waiting);
      assert.strictEqual(before.mails[0]?.waitingReply?.id, messageIdOf("later"));
      yield* setTime("10:30:00");
      const after = yield* snapshotWhere(mailbox, ({ counts }) => counts.open === 1);
      assert.isUndefined(after.mails[0]?.waitingReply);
      assert.strictEqual((yield* eventsOf).filter((type) => type === "queued").length, 2);
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("what the user sends", () => {
  it.effect("stops legacy couriers at a signed row and compares both proofs on retry", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const row = says("signed", words("Signed")).mails[0];
      const signature = {
        statement: {
          version: 1,
          kind: "mail-reply",
          signers: ["github:reader"],
          to: { environmentId: EnvironmentId.make("sender"), threadId: ThreadId.make("original") },
          id: MessageId.make(`mail-reply:${row.messageId}`),
          date: at("10:00:00"),
          files: [],
        },
        armored: "opaque proof",
      } as const;
      const proof = {
        ...row,
        signature,
        policySignature: { ...signature, armored: "private proof" },
      };
      const send = (input: typeof row) => mailbox.reply({ surface: "web", mails: [input] });
      yield* mailbox.reply(says("one", words("One")));
      const held = yield* send(proof);
      assert.deepStrictEqual(yield* send(proof), held);
      for (const changed of [
        row,
        { ...proof, signature: proof.policySignature },
        { ...proof, policySignature: signature },
      ]) {
        assert.equal((yield* send(changed).pipe(Effect.flip))._tag, "MailMessageIdReusedError");
      }
      yield* mailbox.reply(says("three", words("Three")));
      yield* TestClock.adjust("10 seconds");
      const first = (yield* arrivals.answers(asked())).mails[0]!.messages;
      assert.deepStrictEqual(
        first.map((message) => message.reply.text),
        ["One"],
      );
      const next = asked(first[0]!.seq);
      assert.deepStrictEqual((yield* arrivals.answers(next)).mails, []);
      const news = (yield* arrivals.answers({ ...next, takesSignatures: true })).mails[0]!.messages;
      assert.deepStrictEqual(
        news.map((message) => message.reply.text),
        ["Signed", "Three"],
      );
      assert.deepStrictEqual(news[0]!.signature, signature);
      assert.isFalse(Object.hasOwn(news[0]!, "policySignature"));
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("leaves after the ten seconds of Undo, to the key's holder only", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const reply = words("", { answers: { colour: { picked: ["Blue"] } } });
      const waiting = yield* arrivals
        .answers({ ...asked(), waitSeconds: 25 })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const { undoUntil } = yield* mailbox.reply(says("answer", reply));
      assert.strictEqual(undoUntil, at("10:00:10"));
      assert.deepStrictEqual((yield* arrivals.answers(asked())).mails, []);

      yield* TestClock.adjust("10 seconds");
      const { mails } = yield* Fiber.join(waiting);
      const isTheReply = (all: typeof mails) =>
        assert.deepStrictEqual(
          all.map(({ messages, closing }) => [messages.map((said) => said.reply), closing]),
          [[[reply], null]],
        );
      isTheReply(mails);
      const [ask] = asked().asks;
      const twice = yield* arrivals.answers({
        ...asked(),
        asks: [ask!, ask!, { ...ask!, key: keyOf("x") }],
      });
      isTheReply(twice.mails);
      const stranger = yield* arrivals.answers({
        ...asked(),
        asks: [{ mailId, key: keyOf("x"), after: 0, closedAt: null }],
      });
      assert.deepStrictEqual(stranger, { mails: [], notFound: [mailId] });
      assert.strictEqual(
        (yield* mailbox.undo(undone("answer")).pipe(Effect.flip))._tag,
        "MailUndoTooLateError",
      );
      yield* untilMailIs(mailbox, "open").pipe(
        Effect.raceFirst(snapshotWhere(mailbox, ({ mails }) => mails.length === 0)),
      );
      assert.strictEqual((yield* mailbox.closed({})).mails.length, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("comes back as the draft when it is undone, the newest first", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const answer = words("", { answers: { colour: { picked: ["Red"] } } });
      yield* mailbox.reply(says("first", answer));
      yield* mailbox.saveDraft({ mailId, newest: 1, reply: answer });
      assert.isNull((yield* mailbox.get({ mailId })).draft);
      yield* mailbox.reply(says("second", words("and soon")));
      assert.strictEqual(
        (yield* mailbox.undo(undone("first")).pipe(Effect.flip))._tag,
        "MailUndoNotNewestError",
      );
      yield* mailbox.undo(undone("second"));
      yield* mailbox.undo(undone("second"));
      const once = yield* mailbox.get({ mailId });
      assert.deepStrictEqual([once.status.state, once.draft?.reply], ["held", words("and soon")]);
      yield* mailbox.saveDraft({ mailId, newest: 2, reply: words("") });
      yield* mailbox.undo(undone("first"));
      const twice = yield* mailbox.get({ mailId });
      assert.deepStrictEqual([twice.status.state, twice.draft?.reply], ["open", answer]);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual((yield* arrivals.answers(asked())).mails, []);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("keeps its words when it is undone or drafted, never its click", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const action = { id: "ship", label: "Ship it" };
      yield* arrivals.deliver({
        envelope: envelopeOf(mailId, { actions: [action] }),
        key,
        arrivedOver: overLink,
      });
      yield* untilMailIs(mailbox, "open");
      const draft = Effect.map(mailbox.get({ mailId }), (detail) => detail.draft?.reply);
      yield* mailbox.reply(says("clicked", words("but only the first", { action })));
      yield* mailbox.undo(undone("clicked"));
      const back = yield* draft;
      assert.deepStrictEqual(back, words("but only the first"));
      yield* mailbox.reply(says("words", back!));
      yield* TestClock.adjust("10 seconds");
      const { mails } = yield* arrivals.answers(asked());
      assert.deepStrictEqual(
        mails.flatMap(({ messages }) => messages.map(({ reply }) => reply)),
        [words("but only the first")],
      );
      yield* mailbox.saveDraft({ mailId, newest: 3, reply: words("later", { action }) });
      assert.deepStrictEqual(yield* draft, words("later"));
      yield* mailbox.saveDraft({ mailId, newest: 3, reply: words("", { action }) });
      assert.isUndefined(yield* draft);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("isn't drafted over a newer draft the client hadn't seen", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* withOpenMail;
      const save = (text: string, basedOn?: string | null, newest = 1) =>
        mailbox.saveDraft({
          mailId,
          newest,
          reply: words(text),
          ...(basedOn === undefined ? {} : { basedOn }),
        });
      const kept = Effect.map(mailbox.get({ mailId }), ({ draft }) => draft);

      const first = yield* save("from the laptop", null);
      assert.deepStrictEqual(first, { outcome: "saved", draft: yield* kept });
      yield* TestClock.adjust("1 second");
      const second = yield* save("from the phone", first.draft!.savedAt);
      assert.strictEqual(second.outcome, "saved");
      for (const basedOn of [null, first.draft!.savedAt]) {
        assert.deepStrictEqual(yield* save("late", basedOn), {
          outcome: "newer_draft",
          draft: second.draft,
        });
      }
      assert.deepStrictEqual(yield* kept, second.draft);
      assert.strictEqual((yield* save("from an older app")).outcome, "saved");
      assert.deepStrictEqual((yield* kept)?.reply, words("from an older app"));

      yield* save("");
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* save("again", first.draft!.savedAt)).outcome, "saved");
      yield* mailbox.reply(says("sent", words("sent")));
      assert.deepStrictEqual(yield* save("typed before that", null), {
        outcome: "already_sent",
        draft: null,
      });
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "only deletes the draft named by basedOn or matching what was sent, keeping a newer draft while still sending",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* withOpenMail;

        const firstDraft = yield* mailbox.saveDraft({
          mailId,
          newest: 1,
          reply: words("Web draft"),
        });
        assert.strictEqual(firstDraft.outcome, "saved");
        const firstSavedAt = firstDraft.draft!.savedAt;

        yield* TestClock.adjust("1 second");
        const newerDraft = yield* mailbox.saveDraft({
          mailId,
          newest: 1,
          reply: words("Phone edit"),
          basedOn: firstSavedAt,
        });
        assert.strictEqual(newerDraft.outcome, "saved");
        const newerSavedAt = newerDraft.draft!.savedAt;

        const staleRequest = {
          surface: "web",
          mails: [
            {
              mailId,
              messageId: messageIdOf("stale-based-on"),
              lastSeen: 1,
              reply: words("Web draft"),
              basedOn: firstSavedAt,
            },
          ],
        } as const;
        const staleReceipt = yield* mailbox.reply(staleRequest);
        for (const repeated of [
          staleRequest.mails[0],
          { ...staleRequest.mails[0], basedOn: newerSavedAt },
          { ...staleRequest.mails[0], basedOn: null },
          {
            mailId,
            messageId: messageIdOf("stale-based-on"),
            lastSeen: 1,
            reply: words("Web draft"),
          },
        ]) {
          assert.deepStrictEqual(
            yield* mailbox.reply({ surface: "web", mails: [repeated] }),
            staleReceipt,
          );
        }
        assert.strictEqual(
          (yield* mailbox
            .reply({
              surface: "web",
              mails: [{ ...staleRequest.mails[0], reply: words("Different words") }],
            })
            .pipe(Effect.flip))._tag,
          "MailMessageIdReusedError",
        );
        const afterStale = yield* mailbox.get({ mailId });
        assert.strictEqual(afterStale.messages.length, 2);
        assert.strictEqual(afterStale.draft?.savedAt, newerSavedAt);
        assert.strictEqual(afterStale.draft?.reply.text, "Phone edit");

        yield* TestClock.adjust("10 seconds");
        const [delivered] = (yield* arrivals.answers(asked())).mails;
        assert.strictEqual(delivered?.messages[0]?.reply.text, "Web draft");

        yield* arrivals.writeBack(writesBack("follow-up", { body: "Anything else?" }));
        yield* untilMailIs(mailbox, "open");

        const nullRequest = {
          surface: "web",
          mails: [
            {
              mailId,
              messageId: messageIdOf("null-based-on"),
              lastSeen: 3,
              reply: words("Sent without seeing phone draft"),
              basedOn: null,
            },
          ],
        } as const;
        const nullReceipt = yield* mailbox.reply(nullRequest);
        assert.deepStrictEqual(yield* mailbox.reply(nullRequest), nullReceipt);
        const afterNull = yield* mailbox.get({ mailId });
        assert.strictEqual(afterNull.draft?.savedAt, newerSavedAt);
        assert.strictEqual(afterNull.draft?.reply.text, "Phone edit");

        yield* TestClock.adjust("10 seconds");
        yield* arrivals.writeBack(writesBack("exact-match-follow-up", { body: "Still same?" }));
        yield* untilMailIs(mailbox, "open");

        yield* mailbox.reply({
          surface: "web",
          mails: [
            {
              mailId,
              messageId: messageIdOf("lost-ack-exact-match"),
              lastSeen: 5,
              reply: words("Phone edit"),
              basedOn: null,
            },
          ],
        });
        assert.isNull((yield* mailbox.get({ mailId })).draft);

        yield* TestClock.adjust("10 seconds");
        yield* arrivals.writeBack(writesBack("second-follow-up", { body: "And now?" }));
        yield* untilMailIs(mailbox, "open");

        const savedThird = yield* mailbox.saveDraft({
          mailId,
          newest: 7,
          reply: words("Matched basis"),
        });
        assert.strictEqual(savedThird.outcome, "saved");
        yield* mailbox.reply({
          surface: "web",
          mails: [
            {
              mailId,
              messageId: messageIdOf("matching-based-on"),
              lastSeen: 7,
              reply: words("Edited before send"),
              basedOn: savedThird.draft!.savedAt,
            },
          ],
        });
        assert.isNull((yield* mailbox.get({ mailId })).draft);

        yield* TestClock.adjust("10 seconds");
        yield* arrivals.writeBack(writesBack("legacy-follow-up", { body: "Legacy check?" }));
        yield* untilMailIs(mailbox, "open");

        yield* mailbox.saveDraft({
          mailId,
          newest: 9,
          reply: words("Legacy draft"),
        });
        const legacyRequest = says("legacy-client", words("Legacy reply"), 9);
        const legacyReceipt = yield* mailbox.reply(legacyRequest);
        assert.deepStrictEqual(yield* mailbox.reply(legacyRequest), legacyReceipt);
        assert.isNull((yield* mailbox.get({ mailId })).draft);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "accepts a basedOn retry across a server update or restart without touching a newer draft and keeps signed replies valid",
    () =>
      Effect.gen(function* () {
        const first = yield* withOpenMail;
        const firstDraft = yield* first.mailbox.saveDraft({
          mailId,
          newest: 1,
          reply: words("Signed web draft"),
        });
        assert.strictEqual(firstDraft.outcome, "saved");
        const firstSavedAt = firstDraft.draft!.savedAt;

        const detail = yield* first.mailbox.get({ mailId });
        const signer = yield* testSigningKey("jordan");
        const row = yield* signedReply(
          signer,
          detail,
          words("Signed web draft"),
          "signed-based-on",
        );
        const receipt = yield* first.mailbox.reply({ surface: "web", mails: [row] });

        yield* TestClock.adjust("1 second");
        const newerDraft = yield* first.mailbox.saveDraft({
          mailId,
          newest: 2,
          reply: words("Phone follow-up"),
        });
        assert.strictEqual(newerDraft.outcome, "saved");
        const newerSavedAt = newerDraft.draft!.savedAt;

        yield* first.stop;
        const { mailbox, arrivals } = yield* startMailbox;
        for (const repeated of [
          { ...row, basedOn: firstSavedAt },
          { ...row, basedOn: null },
          { ...row, basedOn: newerSavedAt },
          row,
        ]) {
          assert.strictEqual(
            (yield* mailbox.reply({ surface: "web", mails: [repeated] })).undoUntil,
            receipt.undoUntil,
          );
          assert.strictEqual((yield* mailbox.get({ mailId })).draft?.savedAt, newerSavedAt);
        }
        assert.strictEqual(
          (yield* mailbox
            .reply({
              surface: "web",
              mails: [{ ...row, basedOn: firstSavedAt, reply: words("Changed") }],
            })
            .pipe(Effect.flip))._tag,
          "MailMessageIdReusedError",
        );

        yield* TestClock.adjust("10 seconds");
        const news = yield* arrivals.answers({ ...asked(), takesSignatures: true });
        const message = news.mails[0]!.messages[0]!;
        assert.deepStrictEqual(message.signature, row.signature);
        const signature = message.signature!;
        const { signers, to, date } = signature.statement;
        const { statement, text } = buildMailReplyStatement({
          ...message,
          signers,
          to,
          date,
          scope: "sender",
          mailId,
          messageId: message.id,
          title: detail.originalTitle,
          messages: detail.messages,
        });
        assert.deepStrictEqual(statement, signature.statement);
        assert.notInclude(text, firstSavedAt);
        const verified = yield* Effect.promise(async () => {
          const roster = await computeRosterFromLog([
            {
              kind: "key-add",
              pinned: true,
              person: signer.person,
              github: signer.github,
              role: "person",
              publicKey: signer.publicKey,
              signedBy: null,
              armored: null,
              createdAt: at("09:00:00"),
            },
          ]);
          return verifyMessageSignature(signature, text, roster.snapshot);
        });
        assert.strictEqual(verified.verdict.is, "valid");
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "deletes only the matching draft in a bundle of two when one mail has a newer draft",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        const sql = yield* SqlClient.SqlClient;
        const mailA = mailIdOf("bundle-based-on-a");
        const mailB = mailIdOf("bundle-based-on-b");
        yield* arrivals.deliver({
          envelope: envelopeOf(mailA, { title: "Bundle A" }),
          key: keyOf("a"),
          arrivedOver: overLink,
        });
        yield* arrivals.deliver({
          envelope: envelopeOf(mailB, { title: "Bundle B" }),
          key: keyOf("b"),
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open", mailA);
        yield* untilMailIs(mailbox, "open", mailB);
        yield* sql`
          UPDATE mailbox_mail SET summary_json =
            json_set(summary_json, '$.bundle', json('{"id":"bundle-draft-check","title":"Bundle"}'))
          WHERE mail_id IN (${mailA}, ${mailB})
        `;

        const draftA = yield* mailbox.saveDraft({
          mailId: mailA,
          newest: 1,
          reply: words("Reply A"),
        });
        const draftB = yield* mailbox.saveDraft({
          mailId: mailB,
          newest: 1,
          reply: words("Reply B"),
        });
        assert.strictEqual(draftA.outcome, "saved");
        assert.strictEqual(draftB.outcome, "saved");

        yield* TestClock.adjust("1 second");
        const newerB = yield* mailbox.saveDraft({
          mailId: mailB,
          newest: 1,
          reply: words("Phone edit on B"),
          basedOn: draftB.draft!.savedAt,
        });
        assert.strictEqual(newerB.outcome, "saved");

        yield* mailbox.reply({
          surface: "web",
          mails: [
            {
              mailId: mailA,
              messageId: messageIdOf("bundle-a-reply"),
              lastSeen: 1,
              reply: words("Reply A"),
              basedOn: draftA.draft!.savedAt,
            },
            {
              mailId: mailB,
              messageId: messageIdOf("bundle-b-reply"),
              lastSeen: 1,
              reply: words("Reply B"),
              basedOn: draftB.draft!.savedAt,
            },
          ],
        });

        assert.isNull((yield* mailbox.get({ mailId: mailA })).draft);
        const afterB = yield* mailbox.get({ mailId: mailB });
        assert.strictEqual(afterB.draft?.savedAt, newerB.draft!.savedAt);
        assert.strictEqual(afterB.draft?.reply.text, "Phone edit on B");
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("is held over a restart, once however often it is sent", () =>
    Effect.gen(function* () {
      const first = yield* withOpenMail;
      yield* first.mailbox.reply(says("words", words("hello")));
      yield* first.stop;
      const { mailbox, arrivals } = yield* startMailbox;
      yield* mailbox.reply(says("words", words("hello")));
      assert.strictEqual(
        (yield* mailbox.reply(says("words", words("other"))).pipe(Effect.flip))._tag,
        "MailMessageIdReusedError",
      );
      assert.deepStrictEqual((yield* arrivals.answers(asked())).mails, []);
      yield* TestClock.adjust("10 seconds");
      const { mails } = yield* arrivals.answers(asked());
      assert.deepStrictEqual(
        mails.map(({ messages }) => messages.map(({ seq }) => seq)),
        [[2]],
      );
      assert.deepStrictEqual((yield* arrivals.answers(asked(2))).mails, []);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("is refused when the agent wrote meanwhile, and the draft stays", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.saveDraft({ mailId, newest: 1, reply: words("my draft") });
      yield* arrivals.writeBack(writesBack("news"));
      const before = yield* eventsOf;
      const refused = yield* mailbox.reply(says("to-first", words("yes"))).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "MailMovedOnError", mailId, newest: 2 });
      assert.deepStrictEqual(yield* eventsOf, before);
      assert.deepStrictEqual((yield* mailbox.get({ mailId })).draft?.reply, words("my draft"));
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("may be words, but no second answer, while it is the agent's turn", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* withOpenMail;
      const answer = words("", { answers: { colour: { picked: ["Red"] } } });
      yield* mailbox.reply(says("answer", answer));
      yield* TestClock.adjust("10 seconds");
      const again = yield* mailbox.reply(says("again", answer)).pipe(Effect.flip);
      assert.strictEqual(again._tag, "MailNotYourTurnError");
      yield* mailbox.reply(says("words", words("one more thing")));
      assert.strictEqual((yield* mailbox.get({ mailId })).messages.length, 3);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("carries only files added to this mail, and only its sender gets them", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = createPendingAttachmentId("txt");
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(attachmentsDir, `${attachmentId}.txt`), "notes");
      const file = yield* mailbox.addFile({ mailId, attachmentId, name: "notes.txt" });
      assert.deepStrictEqual(
        yield* mailbox.addFile({ mailId, attachmentId, name: "notes.txt" }),
        file,
      );

      const other = mailIdOf("mail-2");
      const otherKey = keyOf("o");
      yield* arrivals.deliver({
        envelope: envelopeOf(other),
        key: otherKey,
        arrivedOver: overLink,
      });
      const reply = words("", { files: [file] });
      const elsewhere = yield* mailbox.reply(says("elsewhere", reply, 1, other)).pipe(Effect.flip);
      assert.strictEqual(elsewhere._tag, "MailReplyRefusedError");

      yield* mailbox.reply(says("with-file", reply));
      const fetched = arrivals.userFile({ mailId, key, sha256: file.sha256 });
      assert.isNull(yield* fetched);
      yield* TestClock.adjust("10 seconds");
      yield* arrivals.answers(asked());
      const stored = yield* fetched;
      assert.strictEqual(yield* fileSystem.readFileString(stored!.path), "notes");
      assert.isNull(
        yield* arrivals.userFile({ mailId: other, key: otherKey, sha256: file.sha256 }),
      );
      const wrongKey = arrivals.userFile({ mailId, key: otherKey, sha256: file.sha256 });
      assert.strictEqual((yield* wrongKey.pipe(Effect.flip))._tag, "MailNotFoundError");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("has its agent's pages drawn once all of its files are here, and only those", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const drawn: Array<string> = [];
      const { mailbox, arrivals } = yield* startMailboxWith({
        draw: (path) => Effect.sync(() => void drawn.push(path)),
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const source = (yield* Path.Path).join(stateDir, "source.html");
      yield* fileSystem.writeFileString(source, "<!doctype html><p>Revenue</p>");
      const html = (letter: string, more: Partial<MailFile> = {}): MailFile => ({
        sha256: MailFileHash.make(letter.repeat(64)),
        bytes: 29,
        name: MailFileName.make(`${letter}.html`),
        mimeType: "text/html",
        ...more,
      });
      const page = html("a", { page: { title: "Revenue", height: 200 } });
      const attached = html("b");
      yield* arrivals.deliver({
        envelope: envelopeOf(mailId, {}, [page, attached]),
        key,
        arrivedOver: overLink,
      });
      yield* untilMailIs(mailbox, "open");
      yield* arrivals.adoptFile({ mailId, key, sha256: page.sha256, path: source });
      assert.deepStrictEqual(drawn, []);
      yield* arrivals.adoptFile({ mailId, key, sha256: attached.sha256, path: source });
      const stored = yield* mailbox.file({ mailId, sha256: page.sha256 });
      assert.deepStrictEqual(drawn, [stored.path]);
      assert.isTrue(stored.page);
      assert.isUndefined((yield* mailbox.file({ mailId, sha256: attached.sha256 })).page);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("has its pages drawn on arrival, but not before a look if it is from outside", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const drawn: Array<string> = [];
      const { mailbox, arrivals } = yield* startMailboxWith({
        draw: (path) => Effect.sync(() => void drawn.push(path)),
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const source = (yield* Path.Path).join(stateDir, "source.html");
      yield* fileSystem.writeFileString(source, "<!doctype html><p>Revenue</p>");
      const arrives = Effect.fnUntraced(function* (origin: "internal" | "external") {
        const id = mailIdOf(origin);
        const sha256 = MailFileHash.make((origin === "internal" ? "a" : "b").repeat(64));
        const page = { title: "Revenue", height: 200 };
        const name = MailFileName.make("page.html");
        const envelope = envelopeOf(id, {}, [
          { sha256, bytes: 29, name, mimeType: "text/html", page },
        ]);
        yield* arrivals.deliver({
          envelope: { ...envelope, from: { ...envelope.from, origin } },
          key,
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open", id);
        yield* arrivals.adoptFile({ mailId: id, key, sha256, path: source });
        return yield* mailbox.file({ mailId: id, sha256 });
      });
      const outside = yield* arrives("external");
      assert.isTrue(outside.page);
      assert.deepStrictEqual(drawn, []);
      const own = yield* arrives("internal");
      assert.deepStrictEqual(drawn, [own.path]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("has its pages and its panel drawn, each as what it is, and no other file", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const drawn: Array<readonly [path: string, origin: string | undefined]> = [];
      const { mailbox, arrivals } = yield* startMailboxWith({
        draw: (path, origin) => Effect.sync(() => void drawn.push([path, origin])),
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const source = (yield* Path.Path).join(stateDir, "source.html");
      yield* fileSystem.writeFileString(source, "<!doctype html><p>Revenue</p>");
      const file = (letter: string, name: string, mimeType = "text/html"): MailFile => ({
        sha256: MailFileHash.make(letter.repeat(64)),
        bytes: 29,
        name: MailFileName.make(name),
        mimeType,
      });
      const full = file("a", "full.html");
      const preview = file("b", "preview.html");
      const panel = {
        ...file("f", "panel.html"),
        page: { title: "Pick", height: 200 },
      };
      const read = file("c", "read.html");
      const attached = file("d", "attached.html");
      const notHtml = file("e", "notes.txt", "text/plain");
      const sent = [full, preview, panel, read, attached, notHtml];
      const bullets = { show: "bullets", bullets: ["Up"] } as const;
      const cards = {
        page: { title: "Page", preview: bullets, full: { preset: "html", file: full.name } },
        source: {
          title: "Source",
          preview: { show: "drawing", html: preview.name },
          full: { preset: "document", file: read.name },
        },
        notes: { title: "Notes", preview: bullets, full: { preset: "html", file: notHtml.name } },
      } as const;
      yield* arrivals.deliver({
        envelope: envelopeOf(
          mailId,
          { cards, panel: { title: "Pick", height: 200, page: { file: panel.name } } },
          sent,
        ),
        key,
        arrivedOver: overLink,
      });
      yield* untilMailIs(mailbox, "open");
      yield* Effect.forEach(sent, ({ sha256 }) =>
        arrivals.adoptFile({ mailId, key, sha256, path: source }),
      );
      const stored = yield* Effect.forEach(sent, ({ sha256 }) => mailbox.file({ mailId, sha256 }));
      assert.deepStrictEqual(
        stored.map(({ page }) => page ?? false),
        [true, true, true, false, false, false],
      );
      assert.deepStrictEqual(
        stored.map(({ composerPanel }) => composerPanel ?? false),
        [false, false, true, false, false, false],
      );
      assert.deepStrictEqual(
        drawn,
        stored
          .slice(0, 3)
          .map(({ path, composerPanel }) => [path, composerPanel ? "mail-panel" : "mail"]),
      );
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("a mail over its life", () => {
  it.effect("comes back on top once for each message of the agent", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.reply(says("answer", words("", { answers: { colour: { picked: ["Red"] } } })));
      yield* TestClock.adjust("5 minutes");
      yield* arrivals.answers(asked());
      const written = yield* arrivals.writeBack(writesBack("one"));
      yield* arrivals.writeBack(writesBack("two"));
      assert.strictEqual(written.seq, 3);
      assert.strictEqual((yield* arrivals.writeBack(writesBack("one"))).seq, 3);
      const reused = yield* arrivals
        .writeBack(writesBack("one", { body: "else" }))
        .pipe(Effect.flip);
      assert.strictEqual(reused._tag, "MailMessageIdReusedError");
      const { mails } = yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual(
        mails.map(({ queuedAt }) => queuedAt),
        [at("10:05:00")],
      );
      assert.strictEqual((yield* mailbox.get({ mailId })).messages.length, 4);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("adds a plain reply under Done without taking Undo or sending another notice", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const actions = [{ id: "go", label: "Go" }];
      yield* arrivals.deliver({
        envelope: envelopeOf(mailId, { actions }),
        key,
        arrivedOver: overLink,
      });
      yield* untilMailIs(mailbox, "open");
      const done = (lastSeen: number) =>
        mailbox.done({ mails: [{ mailId, lastSeen }], surface: "web" });
      yield* done(1);
      yield* TestClock.adjust("2 seconds");
      yield* arrivals.writeBack(writesBack("quiet"));
      assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "held");
      yield* mailbox.undo(undone(null));
      yield* untilMailIs(mailbox, "open");
      yield* done(2);
      yield* TestClock.adjust("10 seconds");
      yield* arrivals.writeBack(writesBack("quiet again", { questions: [], actions: [] }));
      const detail = yield* mailbox.get({ mailId });
      assert.deepInclude(detail.status, { state: "closed", outcome: "done" });
      assert.strictEqual(detail.messages.length, 3);
      assert.strictEqual((yield* eventsOf).filter((event) => event === "queued").length, 1);
      yield* arrivals.writeBack(writesBack("question", { questions: [colour] }));
      const back = yield* untilMailIs(mailbox, "open");
      assert.strictEqual(back.mails[0]?.questionCount, 1);
      assert.strictEqual((yield* eventsOf).filter((event) => event === "queued").length, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("closes with Done, which Undo opens again and the sender hears of", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open");
      const done = { mails: [{ mailId, lastSeen: 1 }] as const, surface: "web" as const };
      yield* mailbox.done(done);
      yield* mailbox.undo(undone(null));
      yield* untilMailIs(mailbox, "open");
      yield* mailbox.done(done);
      yield* TestClock.adjust("10 seconds");
      const { mails } = yield* arrivals.answers(asked());
      const closing = { outcome: "done", closedAt: at("10:00:00"), surface: "web" } as const;
      assert.deepStrictEqual(mails, [{ mailId, messages: [], closing }]);
      assert.deepStrictEqual((yield* arrivals.answers(asked(0, closing.closedAt))).mails, []);
      assert.strictEqual(
        (yield* mailbox.undo(undone(null)).pipe(Effect.flip))._tag,
        "MailUndoTooLateError",
      );
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("comes back once with the user's words when its thread is gone", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const gone = (id: string) => ({
        ...asked(),
        asks: [],
        arrivals: [
          {
            mailId,
            key,
            messageId: messageIdOf(id),
            arrival: { reached: "nobody", at: at("10:01:00"), reason: "thread_deleted" } as const,
          },
        ],
      });
      yield* mailbox.reply(says("answer", words("", { answers: { colour: { picked: ["Red"] } } })));
      yield* TestClock.adjust("10 seconds");
      yield* arrivals.answers(asked());
      yield* arrivals.answers(gone("answer"));
      yield* untilMailIs(mailbox, "open");
      yield* mailbox.reply(says("words", words("anyone there?")));
      yield* TestClock.adjust("10 seconds");
      yield* arrivals.answers(asked());
      yield* arrivals.answers(gone("words"));
      yield* arrivals.answers(gone("answer"));
      const detail = yield* mailbox.get({ mailId });
      assert.strictEqual(detail.status.state, "closed");
      assert.deepStrictEqual(
        detail.messages.flatMap((said) => (said.by === "user" ? [said.delivery.reached] : [])),
        ["nobody", "nobody"],
      );
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("stays closed once its sender withdrew it", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      assert.strictEqual((yield* arrivals.withdraw({ mailId, key })).outcome, "withdrawn");
      const late = yield* arrivals.writeBack(writesBack("late")).pipe(Effect.flip);
      assert.strictEqual(late._tag, "MailAlreadyClosedError");
      yield* mailbox.reply(says("words", words("why?")));
      assert.strictEqual((yield* mailbox.get({ mailId })).closing?.outcome, "withdrawn");
      yield* TestClock.adjust("10 seconds");
      const { mails } = yield* arrivals.answers(asked());
      assert.deepStrictEqual(
        mails[0]?.messages.map(({ reply }) => reply.text),
        ["why?"],
      );
    }).pipe(Effect.provide(layerMachine)),
  );
});

describe("a reply that waits at the mailbox", () => {
  const later = (id: string, time = "10:30:00") => {
    const request = writesBack(id);
    return { ...request, message: { ...request.message, deliverAt: at(time) } };
  };
  const queued = Effect.map(
    eventsOf,
    (events) => events.filter((type) => type === "queued").length,
  );
  const answer = says("answer", words("Ask me later."));
  const done = { mails: [{ mailId, lastSeen: 1 }] as const, surface: "web" as const };
  const askAbout = (id: string) => ({
    ...asked(2),
    asks: [{ mailId, key, after: 2, closedAt: null, waitingReplyId: messageIdOf(id) }],
  });

  it.effect("waits out a restart, then brings all six questions back with one new message", () =>
    Effect.gen(function* () {
      const first = yield* started;
      const questions = Array.from({ length: 6 }, (_, index) => ({
        ...colour,
        id: "colour-" + index,
      }));
      yield* first.arrivals.deliver({
        envelope: envelopeOf(mailId, { questions }),
        key,
        arrivedOver: overLink,
      });
      yield* untilMailIs(first.mailbox, "open");
      yield* first.mailbox.reply(answer);
      const wait = later("reminder");
      const receipt = yield* first.arrivals.writeBack(wait);
      assert.deepStrictEqual(receipt, { seq: null, disposition: "waiting", files: [] });
      assert.deepStrictEqual(yield* first.arrivals.writeBack(wait), receipt);
      const reused = yield* first.arrivals
        .writeBack(later("reminder", "10:40:00"))
        .pipe(Effect.flip);
      assert.strictEqual(reused._tag, "MailMessageIdReusedError");
      yield* TestClock.adjust("10 seconds");
      const delayed = yield* snapshotWhere(first.mailbox, ({ mails }) => mails.length === 0);
      assert.strictEqual(delayed.counts.open, 0);
      const waiting = { id: messageIdOf("reminder"), deliverAt: at("10:30:00") };
      assert.deepStrictEqual(delayed.closedWithWaitingReply?.[0]?.waitingReply, waiting);
      const liveIds = new Set(delayed.mails.map(({ id }) => id));
      const answered = (yield* first.mailbox.closed({})).mails.filter(({ id }) => !liveIds.has(id));
      assert.deepStrictEqual(
        answered.map(({ id }) => id),
        [mailId],
      );
      const detail = yield* first.mailbox.get({ mailId });
      assert.deepStrictEqual(detail.waitingReply, waiting);
      assert.strictEqual(detail.messages.length, 2);
      assert.strictEqual(yield* queued, 1);
      yield* first.stop;
      yield* setTime("10:29:59");
      const { mailbox, arrivals } = yield* startMailbox;
      assert.strictEqual((yield* mailbox.get({ mailId })).messages.length, 2);
      yield* TestClock.adjust("1 second");
      const back = yield* untilMailIs(mailbox, "open");
      assert.strictEqual(back.mails[0]?.questionCount, 6);
      assert.strictEqual(back.mails[0]?.waitingReply, undefined);
      assert.strictEqual(back.closedWithWaitingReply, undefined);
      const { messages } = yield* mailbox.get({ mailId });
      assert.strictEqual(messages.length, 3);
      assert.deepInclude(messages[2], { id: waiting.id, at: waiting.deliverAt, seq: 3 });
      assert.strictEqual((yield* arrivals.writeBack(wait)).seq, 3);
      assert.deepStrictEqual(
        (yield* arrivals.answers(askAbout("reminder"))).mails[0]?.settledReply,
        { id: waiting.id, seq: 3, postedAt: waiting.deliverAt },
      );
      assert.strictEqual(yield* queued, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each(["done", "answered"] as const)(
    "Undo restores a delay if a timed reply came back while %s could still be undone",
    (outcome) =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open");
        yield* mailbox.delay({ mailIds: [mailId], until: at("11:00:00") });
        yield* arrivals.writeBack(later("later", "10:00:05"));
        if (outcome === "done") yield* mailbox.done(done);
        else yield* mailbox.reply(answer);
        yield* TestClock.adjust("5 seconds");
        yield* untilMailIs(mailbox, "open");
        yield* mailbox.undo(undone(outcome === "done" ? null : "answer"));
        const detail = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(detail.status, { state: "delayed", until: at("11:00:00") });
        assert.strictEqual(detail.messages.at(-1)?.id, messageIdOf("later"));
        yield* setTime("11:00:00");
        yield* untilMailIs(mailbox, "open");
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each(["done", "answered"] as const)(
    "Undo after the original delay ends does not announce the same reply again (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open");
        yield* mailbox.delay({ mailIds: [mailId], until: at("10:00:07") });
        yield* arrivals.writeBack(later("later", "10:00:05"));
        if (outcome === "done") yield* mailbox.done(done);
        else yield* mailbox.reply(answer);
        yield* TestClock.adjust("5 seconds");
        yield* untilMailIs(mailbox, "open");
        yield* TestClock.adjust("3 seconds");
        yield* mailbox.undo(undone(outcome === "done" ? null : "answer"));
        yield* untilMailIs(mailbox, "open");
        assert.strictEqual((yield* mailbox.get({ mailId })).queuedAt, at("10:00:05"));
        assert.strictEqual(yield* queued, 2);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("keeps the place of an open mail when Undo beats Bring back now", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const original = yield* mailbox.get({ mailId });
      yield* arrivals.writeBack(later("waiting"));
      yield* mailbox.reply(answer);
      yield* TestClock.adjust("2 seconds");
      yield* mailbox.undo(undone("answer"));
      yield* mailbox.delay({
        mailIds: [mailId],
        until: null,
        waitingReplyId: messageIdOf("waiting"),
      });
      const detail = yield* mailbox.get({ mailId });
      assert.strictEqual(detail.messages.at(-1)?.id, messageIdOf("waiting"));
      assert.strictEqual(detail.queuedAt, original.queuedAt);
      assert.strictEqual(yield* queued, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("only brings back the current reply early, even after Done", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open");
      yield* mailbox.done(done);
      yield* arrivals.writeBack(later("old"));
      yield* TestClock.adjust("20 seconds");
      yield* arrivals.writeBack(later("new", "11:00:00"));
      assert.strictEqual((yield* arrivals.writeBack(later("old"))).disposition, "cancelled");
      const bringBack = (id: string) =>
        mailbox.delay({ mailIds: [mailId], until: null, waitingReplyId: messageIdOf(id) });
      yield* bringBack("old");
      assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "closed");
      yield* bringBack("new");
      yield* bringBack("new");
      yield* untilMailIs(mailbox, "open");
      yield* TestClock.adjust("2 hours");
      const detail = yield* mailbox.get({ mailId });
      assert.strictEqual(detail.messages.length, 2);
      assert.deepInclude(detail.messages[1], { id: messageIdOf("new"), at: at("10:00:20") });
      assert.strictEqual(detail.queuedAt, at("10:00:20"));
      assert.isTrue(detail.broughtBack);
      assert.strictEqual(yield* queued, 1);
      yield* arrivals.writeBack(later("later", "13:00:00"));
      yield* setTime("13:00:00");
      const due = yield* mailbox.get({ mailId });
      assert.strictEqual(due.queuedAt, at("13:00:00"));
      assert.isUndefined(due.broughtBack);
      assert.strictEqual(yield* queued, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each(["open", "answered", "done"] as const)(
    "takes back the waiting message on a mail that is %s",
    (state) =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open");
        if (state === "answered") yield* mailbox.reply(answer);
        if (state === "done") yield* mailbox.done(done);
        const request = later("cancelled");
        yield* arrivals.writeBack(request);
        const outcome = state === "open" ? "withdrawn" : state;
        assert.deepStrictEqual(yield* arrivals.withdraw({ mailId, key }), {
          outcome,
          cancelledReplyId: request.message.id,
        });
        assert.deepStrictEqual(
          yield* arrivals.withdraw({ mailId, key, waitingReplyId: request.message.id }),
          { outcome, cancelledReplyId: request.message.id },
        );
        yield* TestClock.adjust("1 hour");
        const detail = yield* mailbox.get({ mailId });
        assert.deepInclude(detail.status, { state: "closed", outcome });
        assert.strictEqual(detail.waitingReply, undefined);
        assert.strictEqual((yield* arrivals.writeBack(request)).disposition, "cancelled");
        assert.strictEqual(detail.messages.length, state === "answered" ? 2 : 1);
        assert.strictEqual(yield* queued, 1);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("replaces a timed message with an immediate one and ignores retries of both", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.reply(answer);
      yield* arrivals.writeBack(later("first"));
      const now = writesBack("now");
      assert.strictEqual((yield* arrivals.writeBack(now)).disposition, "open");
      assert.strictEqual((yield* arrivals.writeBack(later("first"))).disposition, "cancelled");
      yield* arrivals.writeBack(later("second"));
      assert.strictEqual((yield* arrivals.writeBack(now)).seq, 3);
      assert.strictEqual((yield* mailbox.get({ mailId })).waitingReply?.id, messageIdOf("second"));
      yield* TestClock.adjust("1 hour");
      const detail = yield* mailbox.get({ mailId });
      assert.deepStrictEqual(
        detail.messages.slice(2).map(({ id }) => id),
        [messageIdOf("now"), messageIdOf("second")],
      );
      assert.deepStrictEqual((yield* arrivals.answers(askAbout("first"))).mails[0]?.settledReply, {
        id: messageIdOf("first"),
        seq: null,
      });
      assert.strictEqual(yield* queued, 3);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("announces one scheduled return when both clocks pass during a restart", () =>
    Effect.gen(function* () {
      const first = yield* started;
      yield* first.arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* untilMailIs(first.mailbox, "open");
      yield* first.mailbox.delay({ mailIds: [mailId], until: at("10:30:00") });
      yield* first.arrivals.writeBack(later("together"));
      yield* first.stop;
      yield* setTime("10:30:15");
      const { mailbox } = yield* startMailbox;
      yield* untilMailIs(mailbox, "open");
      const back = yield* mailbox.get({ mailId });
      assert.strictEqual(back.queuedAt, at("10:30:00"));
      assert.strictEqual(back.messages.length, 2);
      assert.strictEqual(yield* queued, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect.each([true, false])(
    "keeps both clocks when the user's delay ends first: %s",
    (delayFirst) =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* withOpenMail;
        const original = yield* mailbox.get({ mailId });
        yield* arrivals.writeBack(later("later", delayFirst ? "11:00:00" : "10:30:00"));
        const waiting = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(waiting.status, original.status);
        assert.strictEqual(waiting.queuedAt, original.queuedAt);
        assert.deepStrictEqual(waiting.messages, original.messages);
        yield* mailbox.delay({
          mailIds: [mailId],
          until: at(delayFirst ? "10:30:00" : "11:00:00"),
        });
        yield* TestClock.adjust("30 minutes");
        const midway = yield* mailbox.get({ mailId });
        assert.strictEqual(midway.status.state, delayFirst ? "open" : "delayed");
        assert.strictEqual(midway.messages.length, delayFirst ? 1 : 2);
        assert.strictEqual(yield* queued, delayFirst ? 2 : 1);
        yield* TestClock.adjust("30 minutes");
        const back = yield* mailbox.get({ mailId });
        assert.strictEqual(back.status.state, "open");
        assert.strictEqual(back.messages.length, 2);
        assert.strictEqual(back.waitingReply, undefined);
        assert.strictEqual(back.queuedAt, at("11:00:00"));
        assert.strictEqual(yield* queued, delayFirst ? 3 : 2);
      }).pipe(Effect.provide(layerMachine)),
  );
});

describe("a mail the user put off", () => {
  const putOff = (until: string | null, ...mailIds: ReadonlyArray<MailId>) => ({
    mailIds: [mailId, ...mailIds] as const,
    until,
  });
  const shownNow = (mailbox: Pick<Mailbox["Service"], "changes">) =>
    snapshotWhere(mailbox, () => true).pipe(
      Effect.map(({ mails, counts }) => ({
        open: counts.open,
        mails: mails.map(({ id, status, queuedAt }) => [id, status, queuedAt]),
      })),
    );
  type ShownNow = Effect.Success<ReturnType<typeof shownNow>>;
  const queuedTimes = Effect.map(
    eventsOf,
    (types) => types.filter((type) => type === "queued").length,
  );

  it.effect("is out of the count until its time and comes back once, on top", () =>
    Effect.gen(function* () {
      const first = yield* withOpenMail;
      const other = mailIdOf("other");
      yield* first.mailbox.opened({ mailId, surface: "web" });
      yield* first.mailbox.delay(putOff(at("12:00:00")));
      yield* setTime("11:00:00");
      yield* first.arrivals.deliver({ envelope: envelopeOf(other), key, arrivedOver: overLink });
      yield* untilMailIs(first.mailbox, "open", other);
      const waiting: ShownNow = {
        open: 1,
        mails: [
          [other, { state: "open" }, at("11:00:00")],
          [mailId, { state: "delayed", until: at("12:00:00") }, at("10:00:00")],
        ],
      };
      assert.deepStrictEqual(yield* shownNow(first.mailbox), waiting);
      yield* first.stop;

      const second = yield* startMailbox;
      assert.deepStrictEqual(yield* shownNow(second.mailbox), waiting);
      assert.strictEqual(yield* queuedTimes, 2);
      yield* setTime("12:00:00");
      yield* untilMailIs(second.mailbox, "open");
      const back: ShownNow = {
        open: 2,
        mails: [
          [mailId, { state: "open" }, at("12:00:00")],
          [other, { state: "open" }, at("11:00:00")],
        ],
      };
      assert.deepStrictEqual(yield* shownNow(second.mailbox), back);
      assert.isFalse((yield* second.mailbox.get({ mailId })).opened);
      yield* second.stop;

      const third = yield* startMailbox;
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(yield* shownNow(third.mailbox), back);
      assert.strictEqual(yield* queuedTimes, 3);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("comes back at its time when the server was off at that time", () =>
    Effect.gen(function* () {
      const first = yield* withOpenMail;
      yield* first.mailbox.delay(putOff(at("12:00:00")));
      yield* first.stop;
      yield* setTime("15:00:00");
      const { mailbox } = yield* startMailbox;
      yield* mailbox.opened({ mailId, surface: "web" });
      yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual(yield* shownNow(mailbox), {
        open: 1,
        mails: [[mailId, { state: "open" }, at("12:00:00")]],
      });
      assert.strictEqual(yield* queuedTimes, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("stays put off when its agent writes, and has the message", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      yield* mailbox.delay(putOff(at("12:00:00")));
      yield* arrivals.writeBack(writesBack("more"));
      const { status, queuedAt, messages } = yield* mailbox.get({ mailId });
      assert.deepStrictEqual(
        [status, queuedAt, messages.length],
        [{ state: "delayed", until: at("12:00:00") }, at("10:00:00"), 2],
      );
      assert.strictEqual(yield* queuedTimes, 1);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("is back where it was when the user takes that back", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* withOpenMail;
      const where = yield* shownNow(mailbox);
      yield* TestClock.adjust("1 minute");
      yield* mailbox.delay(putOff(at("12:00:00")));
      yield* mailbox.delay(putOff(at("14:00:00")));
      yield* mailbox.delay(putOff(null));
      yield* mailbox.delay(putOff(at("09:00:00")));
      assert.deepStrictEqual(yield* shownNow(mailbox), where);
      yield* setTime("15:00:00");
      assert.deepStrictEqual(yield* shownNow(mailbox), where);
      assert.deepStrictEqual((yield* eventsOf).slice(-4), [
        "queued",
        "delayed",
        "delayed",
        "undone",
      ]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("isn't news when the user takes that back while it is still being written", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const { mailbox, arrivals } = yield* startMailboxWith({ write: () => Effect.never });
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* mailbox.delay(putOff(at("12:00:00")));
      yield* mailbox.delay(putOff(null));
      assert.deepStrictEqual(yield* shownNow(mailbox), {
        open: 1,
        mails: [[mailId, { state: "open" }, at("10:00:00")]],
      });
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(yield* eventsOf, ["sent", "arrived", "delayed", "undone"]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("comes back once at its time when it was put off while it was being written", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const { mailbox, arrivals } = yield* startMailboxWith({ write: () => Effect.never });
      yield* arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
      yield* mailbox.delay(putOff(at("12:00:00")));
      yield* setTime("11:00:00");
      assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "delayed");
      yield* setTime("12:00:00");
      yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual(yield* eventsOf, ["sent", "arrived", "delayed", "queued"]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("comes back when one that was due before it can't be read any more", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const broken = mailIdOf("broken");
      yield* arrivals.deliver({ envelope: envelopeOf(broken), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open", broken);
      yield* mailbox.delay({ mailIds: [broken], until: at("11:00:00") });
      yield* mailbox.delay(putOff(at("12:00:00")));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE mailbox_mail SET state = 'unknown', standing_json = '{"state":"unknown"}'
        WHERE mail_id = ${broken}
      `;
      yield* setTime("12:00:00");
      yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual((yield* shownNow(mailbox)).mails, [
        [mailId, { state: "open" }, at("12:00:00")],
      ]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("can be answered, and an answer undone after its time brings it back on top", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* withOpenMail;
      const answer = words("", { answers: { colour: { picked: ["Red"] } } });
      yield* mailbox.delay(putOff(at("12:00:00")));
      yield* setTime("11:59:55");
      yield* mailbox.reply(says("answer", answer));
      yield* setTime("12:00:01");
      assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "held");
      yield* mailbox.undo(undone("answer"));
      yield* untilMailIs(mailbox, "open");
      assert.deepStrictEqual((yield* shownNow(mailbox)).mails, [
        [mailId, { state: "open" }, at("12:00:00")],
      ]);
      assert.strictEqual(yield* queuedTimes, 2);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("is put off once when it is named twice", () =>
    Effect.gen(function* () {
      const { mailbox } = yield* withOpenMail;
      yield* mailbox.delay(putOff(at("12:00:00"), mailId));
      assert.deepStrictEqual((yield* eventsOf).slice(-2), ["queued", "delayed"]);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("is put off with all the others or not at all", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const answered = mailIdOf("answered");
      yield* arrivals.deliver({ envelope: envelopeOf(answered), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open", answered);
      yield* mailbox.reply(says("words", words("Go on."), 1, answered));
      const refused = yield* mailbox.delay(putOff(at("12:00:00"), answered)).pipe(Effect.flip);
      assert.deepStrictEqual(refused, new MailNotYourTurnError({ mailId: answered }));
      assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "open");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "keeps cards and card-comment drafts across a delay and accepts a reply while delayed",
    () =>
      Effect.gen(function* () {
        yield* setTime("10:00:00");
        const { mailbox, arrivals } = yield* startMailbox;
        const card = {
          title: "Checks",
          preview: { show: "bullets", bullets: ["1 failed"] },
          full: {
            preset: "results",
            rows: [{ id: "types", title: "Types", state: "failed", detail: "3 errors" }],
          },
        } as const;
        yield* arrivals.deliver({
          envelope: envelopeOf(mailId, {
            body: "See [Checks](card:checks).",
            cards: { checks: card },
          }),
          key,
          arrivedOver: overLink,
        });
        yield* untilMailIs(mailbox, "open");
        const cardComment = {
          id: "c1",
          text: "Fix types first.",
          seq: 1,
          on: { what: "result", card: "checks", row: "types" },
        } as const;
        const draft = words("", { comments: [cardComment] });
        yield* mailbox.saveDraft({ mailId, newest: 1, reply: draft });
        yield* mailbox.delay(putOff(at("12:00:00")));

        const delayed = yield* mailbox.get({ mailId });
        assert.strictEqual(delayed.status.state, "delayed");
        assert.deepStrictEqual(
          delayed.messages[0]?.by === "agent" ? delayed.messages[0].cards : null,
          { checks: card },
        );
        assert.deepStrictEqual(delayed.draft?.reply.comments, [cardComment]);

        yield* mailbox.reply(says("reply-delayed", draft));
        yield* setTime("10:00:10");
        const [news] = (yield* arrivals.answers(asked())).mails;
        assert.deepStrictEqual(news?.messages[0]?.reply.comments, [cardComment]);
      }).pipe(Effect.provide(layerMachine)),
  );
});

describe("an agent closing a chat with done", () => {
  const chat = (id: string, text: string, lastSeen = 1, to: MailId = mailId) => ({
    surface: "web" as const,
    mails: [
      {
        mailId: to,
        messageId: messageIdOf(id),
        lastSeen,
        reply: words(text),
        kind: { is: "chat", by: "user" } as MailReplyKind,
      },
    ] as const,
  });

  const withWaitingChat = Effect.gen(function* () {
    const services = yield* withOpenMail;
    yield* services.mailbox.reply(chat("go", "Go ahead, run the migration."));
    yield* TestClock.adjust("10 seconds");
    yield* services.arrivals.answers(asked());
    return services;
  });

  it.effect(
    "moves a waiting chat to Answered silently, keeps conversation, is idempotent, and reopens on reply or user chat",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* withWaitingChat;
        const sql = yield* SqlClient.SqlClient;
        const beforeEvents = yield* eventsOf;

        const closed = yield* arrivals.done({ mailId, key, after: 2 });
        if (closed.outcome !== "done") assert.fail("expected done");
        const again = yield* arrivals.done({ mailId, key, after: 2 });
        assert.deepStrictEqual(again, closed);

        const detail = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(detail.status, {
          state: "closed",
          outcome: "answered",
          closedAt: closed.closedAt,
          closedBy: "agent",
        });
        assert.isNull(detail.closing);
        assert.strictEqual(detail.messages.length, 2);
        assert.deepStrictEqual((yield* eventsOf).slice(beforeEvents.length), ["done"]);
        const notices = yield* sql<{ readonly phase: string }>`
          SELECT phase FROM mailbox_notice WHERE mail_id = ${mailId}
        `;
        assert.isTrue(notices.every(({ phase }) => phase === "clear"));

        const { mails } = yield* mailbox.closed({});
        assert.deepStrictEqual(
          mails.map(({ id, status }) => [id, status]),
          [
            [
              mailId,
              {
                state: "closed",
                outcome: "answered",
                closedAt: closed.closedAt,
                closedBy: "agent",
              },
            ],
          ],
        );

        yield* mailbox.reply(chat("more", "Wait, also check the staging logs."));
        const reopened = yield* mailbox.get({ mailId });
        if (reopened.status.state !== "open") assert.fail("expected open");
        assert.isDefined(reopened.status.waitingOnAgent);
        yield* mailbox.undo(undone("more"));
        assert.deepStrictEqual((yield* mailbox.get({ mailId })).status, {
          state: "closed",
          outcome: "answered",
          closedAt: closed.closedAt,
          closedBy: "agent",
        });

        yield* setTime("10:05:00");
        yield* arrivals.writeBack(writesBack("update"));
        const back = yield* mailbox.get({ mailId });
        assert.deepStrictEqual(back.status, { state: "open" });
        assert.strictEqual(back.queuedAt, at("10:05:00"));
        assert.strictEqual(back.messages.length, 3);
      }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "refuses with plain-word reasons when a draft exists, user wrote since, held in Undo, or mail is not waiting on the agent",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* withOpenMail;

        const expectRefused = (
          result: Effect.Success<ReturnType<typeof arrivals.done>>,
          reason: string,
        ) => {
          if (result.outcome !== "refused") assert.fail(`expected refused (${reason})`);
          assert.strictEqual(result.reason, reason);
          return result;
        };

        const unanswered = expectRefused(
          yield* arrivals.done({ mailId, key, after: 1 }),
          "agent_unanswered",
        );
        assert.include(unanswered.message, "withdraw");

        yield* mailbox.delay({ mailIds: [mailId], until: at("12:00:00") });
        expectRefused(yield* arrivals.done({ mailId, key, after: 1 }), "delayed");
        yield* mailbox.delay({ mailIds: [mailId], until: null });

        yield* mailbox.reply(chat("c1", "Go ahead."));
        expectRefused(yield* arrivals.done({ mailId, key, after: 2 }), "held_undo");

        yield* TestClock.adjust("10 seconds");
        expectRefused(yield* arrivals.done({ mailId, key, after: 1 }), "user_wrote_since");

        yield* mailbox.saveDraft({ mailId, newest: 2, reply: words("Wait one second") });
        expectRefused(yield* arrivals.done({ mailId, key, after: 2 }), "user_has_draft");
        yield* mailbox.saveDraft({ mailId, newest: 2, reply: words("") });

        yield* arrivals.writeBack({
          mailId,
          key,
          message: {
            id: messageIdOf("sched"),
            at: at("10:00:10"),
            deliverAt: at("11:00:00"),
            body: "Checking back.",
          },
          files: [],
        });
        const waitingReply = expectRefused(
          yield* arrivals.done({ mailId, key, after: 2 }),
          "waiting_reply",
        );
        assert.include(waitingReply.message, "withdraw");

        const answeredId = mailIdOf("answered-by-user");
        yield* arrivals.deliver({ envelope: envelopeOf(answeredId), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open", answeredId);
        yield* mailbox.reply(says("ans", words("Done."), 1, answeredId));
        expectRefused(yield* arrivals.done({ mailId: answeredId, key, after: 2 }), "held_undo");
        yield* TestClock.adjust("10 seconds");
        expectRefused(
          yield* arrivals.done({ mailId: answeredId, key, after: 2 }),
          "already_answered",
        );

        const doneId = mailIdOf("done-by-user");
        yield* arrivals.deliver({ envelope: envelopeOf(doneId), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open", doneId);
        yield* mailbox.done({ surface: "web", mails: [{ mailId: doneId, lastSeen: 1 }] });
        expectRefused(yield* arrivals.done({ mailId: doneId, key, after: 1 }), "held_undo");
        yield* TestClock.adjust("10 seconds");
        expectRefused(yield* arrivals.done({ mailId: doneId, key, after: 1 }), "already_done");

        const withdrawnId = mailIdOf("withdrawn-mail");
        yield* arrivals.deliver({ envelope: envelopeOf(withdrawnId), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open", withdrawnId);
        yield* arrivals.withdraw({ mailId: withdrawnId, key });
        expectRefused(
          yield* arrivals.done({ mailId: withdrawnId, key, after: 1 }),
          "already_withdrawn",
        );

        const futureId = mailIdOf("not-due");
        yield* arrivals.deliver({
          envelope: envelopeOf(futureId, { deliverAt: at("14:00:00") }),
          key,
          arrivedOver: overLink,
        });
        expectRefused(yield* arrivals.done({ mailId: futureId, key, after: 1 }), "not_due");

        const repeatId = mailIdOf("repeat-done-checks");
        yield* arrivals.deliver({ envelope: envelopeOf(repeatId), key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open", repeatId);
        yield* mailbox.reply({
          surface: "web",
          mails: [
            {
              mailId: repeatId,
              messageId: messageIdOf("repeat-chat"),
              lastSeen: 1,
              reply: words("Looks good."),
              kind: { is: "chat", by: "user" },
            },
          ],
        });
        yield* TestClock.adjust("10 seconds");
        const firstDone = yield* arrivals.done({ mailId: repeatId, key, after: 2 });
        if (firstDone.outcome !== "done") assert.fail("expected done");

        yield* mailbox.saveDraft({ mailId: repeatId, newest: 2, reply: words("Actually wait") });
        expectRefused(yield* arrivals.done({ mailId: repeatId, key, after: 2 }), "user_has_draft");
        yield* mailbox.saveDraft({ mailId: repeatId, newest: 2, reply: words("") });

        yield* arrivals.writeBack({
          mailId: repeatId,
          key,
          message: {
            id: messageIdOf("repeat-sched"),
            at: at("10:00:20"),
            deliverAt: at("11:30:00"),
            body: "Checking back later.",
          },
          files: [],
        });
        expectRefused(yield* arrivals.done({ mailId: repeatId, key, after: 2 }), "waiting_reply");
      }).pipe(Effect.provide(layerMachine)),
  );
});
