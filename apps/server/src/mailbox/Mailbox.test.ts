import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, type MailEnvelope, type MailSaid, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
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
  snapshotWhere,
  startMailbox,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";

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
      assert.strictEqual(yield* first.arrivals.withdraw({ mailId: later, key }), "withdrawn");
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

describe("what the user sends", () => {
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

  it.effect("is refused whole when the agent wrote meanwhile, and the draft stays", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* withOpenMail;
      const other = mailIdOf("mail-2");
      yield* arrivals.deliver({ envelope: envelopeOf(other), key, arrivedOver: overLink });
      yield* untilMailIs(mailbox, "open", other);
      yield* mailbox.saveDraft({ mailId, newest: 1, reply: words("my draft") });
      yield* arrivals.writeBack(writesBack("news"));
      const before = yield* eventsOf;
      const refused = yield* mailbox
        .reply({
          surface: "web",
          mails: [
            says("to-other", words("yes"), 1, other).mails[0],
            says("to-first", words("yes")).mails[0],
          ],
        })
        .pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "MailMovedOnError", mailId, newest: 2 });
      assert.deepStrictEqual(yield* eventsOf, before);
      assert.strictEqual((yield* mailbox.get({ mailId: other })).messages.length, 1);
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
      assert.strictEqual(yield* arrivals.withdraw({ mailId, key }), "withdrawn");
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

describe("root-thread mailbox scope and escalation", () => {
  const rootEnvId = EnvironmentId.make("environment-sender");
  const rootThread = {
    environmentId: rootEnvId,
    threadId: ThreadId.make("thread-root"),
    title: "Checkout refactor",
  };
  const otherRootThread = {
    environmentId: rootEnvId,
    threadId: ThreadId.make("thread-other-root"),
    title: "Billing migration",
  };
  const childThread = {
    threadId: ThreadId.make("thread-child"),
    title: "Parser subagent",
  };

  const threadEnvelope = (
    id = mailId,
    targetRoot = rootThread,
    title = "Keep legacy parser?",
  ): MailEnvelope => ({
    ...envelopeOf(id, { scope: "thread", title, questions: [colour] }),
    from: {
      environmentId: rootEnvId,
      machine: "Workstation",
      origin: "internal",
      thread: childThread,
    },
    rootThread: targetRoot,
  });

  const untilThreadMailIs = (
    mailbox: Pick<Effect.Success<typeof startMailbox>["mailbox"], "changes">,
    state: "incoming" | "open" | "held" | "closed",
    id = mailId,
  ) =>
    snapshotWhere(mailbox, ({ threadMails }) =>
      (threadMails ?? []).some((mail) => mail.id === id && mail.status.state === state),
    );

  it.effect("migrates legacy mailbox_mail rows to global scope", () =>
    Effect.gen(function* () {
      yield* setTime("10:00:00");
      const sql = yield* SqlClient.SqlClient;
      const legacyId = mailIdOf("legacy-global");
      const legacyEnvelope = envelopeOf(legacyId, { title: "Legacy mail" });
      yield* sql`
        CREATE TABLE mailbox_mail (
          mail_id TEXT PRIMARY KEY,
          key_hash TEXT NOT NULL,
          revision INTEGER NOT NULL,
          state TEXT NOT NULL,
          standing_json TEXT NOT NULL,
          visible INTEGER NOT NULL,
          wake_at TEXT,
          waits_for TEXT,
          sent_at TEXT NOT NULL,
          arrived_at TEXT NOT NULL,
          queued_at TEXT,
          closed_at TEXT,
          closed_change INTEGER,
          opened INTEGER NOT NULL DEFAULT 0,
          origin_json TEXT NOT NULL,
          summary_json TEXT NOT NULL,
          written_json TEXT,
          screener_thread_id TEXT,
          icon_id TEXT,
          envelope_json TEXT NOT NULL
        )
      `;
      yield* sql`
        CREATE TABLE mailbox_message (
          mail_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          message_id TEXT NOT NULL UNIQUE,
          author TEXT NOT NULL,
          message_json TEXT NOT NULL,
          deliver_after TEXT,
          handed_out_at TEXT,
          undone_at TEXT,
          arrival_json TEXT,
          PRIMARY KEY (mail_id, seq)
        )
      `;
      yield* sql`
        INSERT INTO mailbox_mail (
          mail_id, key_hash, revision, state, standing_json, visible, sent_at, arrived_at,
          queued_at, opened, origin_json, summary_json, envelope_json
        ) VALUES (
          ${legacyId}, ${"a".repeat(64)}, 1, 'open', ${encodeJson({ state: "open" })}, 1,
          ${at("09:00:00")}, ${at("09:00:00")}, ${at("09:00:00")}, 0,
          ${encodeJson({ arrivedOver: overLink, claimed: legacyEnvelope.from })},
          ${encodeJson({ kind: "today", title: "Legacy mail", questionCount: 0, fileCount: 0 })},
          ${encodeJson(legacyEnvelope)}
        )
      `;
      yield* sql`
        INSERT INTO mailbox_message (mail_id, seq, message_id, author, message_json)
        VALUES (
          ${legacyId}, 1, ${legacyId}, 'agent',
          ${encodeJson({
            id: legacyId,
            seq: 1,
            at: at("09:00:00"),
            by: "agent",
            body: "Legacy body.",
            questions: [],
            files: [],
          })}
        )
      `;

      const { mailbox } = yield* startMailbox;
      const columns = (yield* sql<{ readonly name: string }>`PRAGMA table_info(mailbox_mail)`).map(
        ({ name }) => name,
      );
      assert.includeMembers(columns, [
        "scope",
        "root_thread_env_id",
        "root_thread_id",
        "root_thread_json",
        "escalation_json",
      ]);

      const snapshot = yield* untilMailIs(mailbox, "open", legacyId);
      assert.strictEqual(snapshot.counts.open, 1);
      assert.strictEqual(snapshot.mails[0]?.scope, "global");
      assert.deepStrictEqual(snapshot.threadMails, []);
      const detail = yield* mailbox.get({ mailId: legacyId });
      assert.strictEqual(detail.scope, "global");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("keeps thread-scoped mail out of global counts, queue, and global closed list", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const globalId = mailIdOf("global-item");
      const threadIdA = mailIdOf("thread-item-a");
      const threadIdB = mailIdOf("thread-item-b");

      yield* arrivals.deliver({
        envelope: envelopeOf(globalId, { title: "Global decision" }),
        key,
        arrivedOver: overLink,
      });
      yield* arrivals.deliver({
        envelope: threadEnvelope(threadIdA, rootThread, "Parser flag"),
        key: keyOf("a"),
        arrivedOver: overLink,
      });
      yield* arrivals.deliver({
        envelope: threadEnvelope(threadIdB, otherRootThread, "Billing schema"),
        key: keyOf("b"),
        arrivedOver: overLink,
      });

      yield* untilMailIs(mailbox, "open", globalId);
      yield* untilThreadMailIs(mailbox, "open", threadIdA);
      const snapshot = yield* untilThreadMailIs(mailbox, "open", threadIdB);

      assert.deepStrictEqual(
        snapshot.mails.map(({ id }) => id),
        [globalId],
      );
      assert.deepStrictEqual(snapshot.counts, { open: 1, incoming: 0 });
      assert.sameMembers(
        (snapshot.threadMails ?? []).map(({ id }) => id),
        [threadIdA, threadIdB],
      );

      const forRoot = yield* mailbox.forThread({ rootThread });
      assert.deepStrictEqual(
        forRoot.mails.map(({ id }) => id),
        [threadIdA],
      );

      yield* mailbox.reply(
        says("ans-thread", words("", { answers: { colour: { picked: ["Blue"] } } }), 1, threadIdA),
      );
      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual((yield* mailbox.closed({})).mails, []);
      const threadClosed = yield* mailbox.closed({ scope: "thread", rootThread });
      assert.deepStrictEqual(
        threadClosed.mails.map(({ id }) => id),
        [threadIdA],
      );
      const otherClosed = yield* mailbox.closed({ scope: "thread", rootThread: otherRootThread });
      assert.deepStrictEqual(otherClosed.mails, []);
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("rejects thread scope when no root thread is present", () =>
    Effect.gen(function* () {
      const { arrivals } = yield* started;
      const external: MailEnvelope = {
        ...envelopeOf(mailIdOf("external-thread-scope"), { scope: "thread" }),
        from: {
          environmentId: rootEnvId,
          machine: "Workstation",
          origin: "external",
          client: "External CLI",
        },
      };
      const error = yield* arrivals
        .deliver({ envelope: external, key, arrivedOver: overLink })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "MailReplyRefusedError");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("escalates thread mail without duplication and rejects closed escalation", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const scopedId = mailIdOf("escalate-me");
      yield* arrivals.deliver({
        envelope: threadEnvelope(scopedId, rootThread, "Need API approval"),
        key,
        arrivedOver: overLink,
      });
      const before = yield* untilThreadMailIs(mailbox, "open", scopedId);
      assert.deepStrictEqual(before.counts, { open: 0, incoming: 0 });

      yield* setTime("10:05:00");
      const first = yield* arrivals.escalate({
        mailId: scopedId,
        key,
        reason: "Blocks deploy",
      });
      assert.strictEqual(first.scope, "global");
      assert.strictEqual(first.escalated, true);
      assert.deepStrictEqual(first.escalation, {
        at: at("10:05:00"),
        by: "agent",
        reason: "Blocks deploy",
      });

      const after = yield* untilMailIs(mailbox, "open", scopedId);
      assert.deepStrictEqual(
        after.mails.map(({ id }) => id),
        [scopedId],
      );
      assert.deepStrictEqual(after.counts, { open: 1, incoming: 0 });
      assert.deepStrictEqual(after.threadMails, []);
      assert.deepStrictEqual(after.mails[0]?.rootThread, rootThread);
      assert.deepStrictEqual(after.mails[0]?.escalation, first.escalation);

      const repeat = yield* arrivals.escalate({
        mailId: scopedId,
        key,
        reason: "Second call",
      });
      assert.strictEqual(repeat.escalated, false);
      assert.deepStrictEqual(repeat.escalation, first.escalation);
      assert.include(yield* eventsOf, "escalated");

      yield* mailbox.reply(
        says("done-ans", words("", { answers: { colour: { picked: ["Red"] } } }), 1, scopedId),
      );
      const closedError = yield* arrivals.escalate({ mailId: scopedId, key }).pipe(Effect.flip);
      assert.strictEqual(closedError._tag, "MailAlreadyClosedError");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect("lets the user escalate and demote thread-linked mail via setScope", () =>
    Effect.gen(function* () {
      const { mailbox, arrivals } = yield* started;
      const scopedId = mailIdOf("user-scope");
      const externalId = mailIdOf("external-global");
      yield* arrivals.deliver({
        envelope: threadEnvelope(scopedId, rootThread, "Check token expiry"),
        key,
        arrivedOver: overLink,
      });
      yield* arrivals.deliver({
        envelope: {
          ...envelopeOf(externalId, { title: "External notice" }),
          from: {
            environmentId: rootEnvId,
            machine: "Workstation",
            origin: "external",
            client: "External CLI",
          },
        },
        key: keyOf("e"),
        arrivedOver: overLink,
      });
      yield* untilThreadMailIs(mailbox, "open", scopedId);
      yield* untilMailIs(mailbox, "open", externalId);

      yield* setTime("10:02:00");
      const promoted = yield* mailbox.setScope({
        mailId: scopedId,
        scope: "global",
        reason: "Handle in main queue",
      });
      assert.strictEqual(promoted.changed, true);
      assert.deepStrictEqual(promoted.escalation, {
        at: at("10:02:00"),
        by: "user",
        reason: "Handle in main queue",
      });
      const promotedSnapshot = yield* untilMailIs(mailbox, "open", scopedId);
      assert.strictEqual(promotedSnapshot.counts.open, 2);

      const noOp = yield* mailbox.setScope({ mailId: scopedId, scope: "global" });
      assert.strictEqual(noOp.changed, false);

      const demoted = yield* mailbox.setScope({ mailId: scopedId, scope: "thread" });
      assert.strictEqual(demoted.changed, true);
      assert.isNull(demoted.escalation);
      const demotedSnapshot = yield* untilThreadMailIs(mailbox, "open", scopedId);
      assert.strictEqual(demotedSnapshot.counts.open, 1);
      assert.include(yield* eventsOf, "demoted");

      const cannotDemoteExternal = yield* mailbox
        .setScope({ mailId: externalId, scope: "thread" })
        .pipe(Effect.flip);
      assert.strictEqual(cannotDemoteExternal._tag, "MailCannotScopeError");

      yield* mailbox.done({ mails: [{ mailId: externalId, lastSeen: 1 }], surface: "web" });
      const closedScope = yield* mailbox
        .setScope({ mailId: externalId, scope: "global" })
        .pipe(Effect.flip);
      assert.strictEqual(closedScope._tag, "MailAlreadyClosedError");
    }).pipe(Effect.provide(layerMachine)),
  );

  it.effect(
    "does not re-escalate a user-demoted global mail when its original delivery envelope is redelivered",
    () =>
      Effect.gen(function* () {
        const { mailbox, arrivals } = yield* started;
        const demotedId = mailIdOf("user-demoted-global");
        const originalEnvelope: MailEnvelope = {
          ...envelopeOf(demotedId, { title: "Originally global mail", questions: [colour] }),
          from: {
            environmentId: rootEnvId,
            machine: "Workstation",
            origin: "internal",
            thread: childThread,
          },
          rootThread,
        };
        yield* arrivals.deliver({ envelope: originalEnvelope, key, arrivedOver: overLink });
        yield* untilMailIs(mailbox, "open", demotedId);

        const demoted = yield* mailbox.setScope({ mailId: demotedId, scope: "thread" });
        assert.strictEqual(demoted.changed, true);
        yield* untilThreadMailIs(mailbox, "open", demotedId);

        yield* arrivals.deliver({ envelope: originalEnvelope, key, arrivedOver: overLink });
        const detail = yield* mailbox.get({ mailId: demotedId });
        assert.strictEqual(detail.scope, "thread");
        assert.isUndefined(detail.escalation);
        const snap = yield* untilThreadMailIs(mailbox, "open", demotedId);
        assert.deepStrictEqual(snap.counts, { open: 0, incoming: 0 });
        assert.deepStrictEqual(snap.mails, []);
      }).pipe(Effect.provide(layerMachine)),
  );
});
