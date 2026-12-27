// oxlint-disable effecttsgo/global-fetch-in-effect -- A browser origin and a wrong key are sent to the real routes.
// oxlint-disable effecttsgo/node-builtin-import -- a named pipe can only be made with a command
import * as NodeChildProcess from "node:child_process";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  MAIL_DOCUMENT_MAX_BYTES,
  type MailDelivery,
  type MailFile,
  MailFileHash,
  MailFileName,
  type MailReplyKind,
  MessageId,
  PEER_LINK_MAIL_ANSWERS_ROUTE,
  PEER_LINK_MAIL_DONE_ROUTE,
  PEER_LINK_MAIL_KEY_HEADER,
  PEER_LINK_MAIL_ROUTE,
  PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { HtmlRenderViewportHeightError } from "../htmlRender/HtmlRender.ts";
import { key as testSigningKey } from "../identity/signing.testkit.ts";
import { linkTo } from "../peer/PeerLinks.testkit.ts";
import {
  agent,
  linkedMachines,
  otherAgent,
  senderMachine,
  serveMailbox,
} from "./LinkedMachines.testkit.ts";
import {
  at,
  colour,
  envelopeOf,
  key,
  mailId,
  messageIdOf,
  overLink,
  says,
  signedReply,
  setTime,
  snapshotWhere,
  startMailbox,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";
import { mailFileRouteOf } from "./mailLinkCarrier.ts";
import type { SentMailState } from "./MailOutbox.ts";
import { screenerChatOf } from "./mailScreenerChat.ts";
import { findMailIn } from "./mailSentFromHere.ts";

const picksAColour = {
  title: "Pick a colour",
  body: "It is for the door.",
  kind: "today",
  questions: [colour],
} as const;
const blue = words("", { answers: { colour: { picked: ["Blue"] } } });
const isState = (state: SentMailState["state"]) => (sent: { readonly status: SentMailState }) =>
  sent.status.state === state;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const fileOf = Effect.fn("fileOf")(function* (content: string) {
  const digest = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(content);
  const sha256 = MailFileHash.make(yield* digest.digestHex(Digest.sha256, bytes));
  const file: MailFile = {
    sha256,
    bytes: bytes.byteLength,
    name: MailFileName.make("notes.txt"),
    mimeType: "text/plain",
  };
  return { file, sha256 };
}, Effect.provide(NodeCrypto.layer));
const saidIn = (messages: ReadonlyArray<{ readonly by: string; readonly seq: number | null }>) =>
  messages.map(({ by, seq }) => `${seq} ${by}`);

const onTwoMachines = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(setTime("10:00:00"), body)).pipe(
    Effect.provide(NodeHttpServer.layerTest),
  );

describe("mail over a link", () => {
  it.effect("keeps a timed answer at the mailbox while the sending machine sleeps", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const first = yield* laptop.start;
        const { id: mailId } = yield* first.outbox.send({ caller: agent, draft: picksAColour });
        const ref = { caller: agent, mailId };
        const read = first.outbox.read(ref);
        yield* untilMailIs(desk.mailbox, "open", mailId);
        yield* desk.mailbox.reply(says("later", words("Ask again in half an hour."), 1, mailId));
        yield* TestClock.adjust("10 seconds");
        yield* first.until(read, isState("answered"));
        const deliverAt = at("10:30:00");
        const said = { body: "Which colour shall we order?", deliverAt };
        const input = { ...ref, said, waitForMailbox: true, clientRequestId: "later" };
        const sent = yield* first.outbox.reply(input);
        assert.deepStrictEqual(sent.status, { state: "waiting", deliverAt, atMailbox: true });
        assert.strictEqual(sent.mailboxName, "Desk");
        assert.include(laptop.wire.calls, `POST ${PEER_LINK_MAIL_SCHEDULED_REPLIES_ROUTE}`);
        const waiting = yield* read;
        assert.deepStrictEqual(waiting.status, { state: "answered" });
        assert.deepInclude(waiting.waitingReply, { deliverAt, atMailbox: true });
        assert.deepStrictEqual(saidIn(waiting.messages), ["1 agent", "2 user"]);
        assert.deepStrictEqual(
          (yield* first.outbox.reply(input)).waitingReply,
          waiting.waitingReply,
        );
        yield* first.stop;
        yield* setTime("10:30:00");
        yield* untilMailIs(desk.mailbox, "open", mailId);
        const detail = yield* desk.mailbox.get({ mailId });
        assert.deepStrictEqual(saidIn(detail.messages), ["1 agent", "2 user", "3 agent"]);
        const next = yield* laptop.start;
        const after = yield* next.until(
          next.outbox.read(ref),
          ({ messages }) => messages.length === 3,
        );
        assert.strictEqual(after.waitingReply, undefined);
        assert.strictEqual(after.status.state, "open");
        assert.strictEqual(after.messages.at(-1)?.at, deliverAt);
        assert.deepStrictEqual(saidIn(after.messages), saidIn(detail.messages));
      }),
    ),
  );

  it.effect(
    "keeps a question that came due before its replacement when the sender lost the receipt",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const first = yield* laptop.start;
          const { id: mailId } = yield* first.outbox.send({
            caller: agent,
            draft: { ...picksAColour, questions: [] },
          });
          const ref = { caller: agent, mailId };
          yield* untilMailIs(desk.mailbox, "open", mailId);
          yield* first.until(first.outbox.read(ref), isState("open"));
          laptop.wire.state = "loses_the_reply";
          const sent = yield* first.outbox.reply({
            ...ref,
            said: { body: "The door is ready.", questions: [colour], deliverAt: at("10:05:00") },
            waitForMailbox: true,
          });
          assert.strictEqual(sent.waitingReply?.atMailbox, false);
          assert.isDefined((yield* desk.mailbox.get(ref)).waitingReply);
          laptop.wire.state = "down";
          yield* first.outbox.reply({
            ...ref,
            said: { body: "We can paint today.", deliverAt: at("11:00:00") },
          });
          yield* first.stop;
          yield* setTime("10:05:00");
          yield* snapshotWhere(desk.mailbox, ({ mails }) => mails[0]?.questionCount === 1);
          yield* desk.mailbox.reply(says("answer", blue, 2, mailId));
          yield* TestClock.adjust("10 seconds");
          laptop.wire.state = "up";
          const next = yield* laptop.start;
          const command = yield* Queue.take(laptop.dispatches);
          assert.include(
            command.type === "message.dispatch" ? command.text : "",
            '"Which colour?": "Blue"',
          );
          const read = yield* next.until(
            next.outbox.read(ref),
            (mail) => mail.waitingReply?.atMailbox === true,
          );
          assert.deepStrictEqual(saidIn(read.messages), ["1 agent", "2 agent", "3 user"]);
          assert.deepInclude(read.messages[1], { body: "The door is ready.", at: at("10:05:00") });
          assert.strictEqual(read.waitingReply?.deliverAt, at("11:00:00"));
        }),
      ),
  );

  it.effect(
    "does not claim to take back a reply the user already answered after a lost receipt",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const { outbox, until } = yield* laptop.start;
          const { id: mailId } = yield* outbox.send({ caller: agent, draft: picksAColour });
          const ref = { caller: agent, mailId };
          yield* untilMailIs(desk.mailbox, "open", mailId);
          yield* until(outbox.read(ref), isState("open"));
          laptop.wire.state = "loses_the_reply";
          const sent = yield* outbox.reply({
            ...ref,
            said: { body: "Both are in stock.", deliverAt: at("10:05:00") },
            waitForMailbox: true,
          });
          assert.strictEqual(sent.waitingReply?.atMailbox, false);
          assert.isDefined((yield* desk.mailbox.get(ref)).waitingReply);
          laptop.wire.state = "down";
          yield* setTime("10:05:00");
          yield* desk.mailbox.reply(says("answer", blue, 2, mailId));
          yield* TestClock.adjust("10 seconds");
          assert.strictEqual((yield* outbox.read(ref)).waitingReply?.atMailbox, false);
          laptop.wire.state = "up";
          const late = yield* outbox.withdraw(ref).pipe(Effect.flip);
          assert.strictEqual(late._tag, "MailAlreadyClosedError");
          const read = yield* outbox.read(ref);
          assert.strictEqual(read.waitingReply, undefined);
          assert.deepInclude(read.messages[1], {
            seq: 2,
            at: at("10:05:00"),
            body: "Both are in stock.",
          });
          assert.deepInclude((yield* desk.mailbox.get(ref)).status, {
            state: "closed",
            outcome: "answered",
          });
        }),
      ),
  );

  it.effect("refuses a stale replacement without blocking the next reply", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const first = yield* laptop.start;
        const { id: mailId } = yield* first.outbox.send({ caller: agent, draft: picksAColour });
        const ref = { caller: agent, mailId };
        yield* untilMailIs(desk.mailbox, "open", mailId);
        const said = { body: "And the frame?", questions: [{ ...colour, id: "frame" }] };
        const waiting = yield* first.outbox.reply({
          ...ref,
          said: { ...said, deliverAt: at("10:05:00") },
          waitForMailbox: true,
        });
        assert.strictEqual(waiting.status.state, "waiting");
        laptop.wire.state = "down";
        const replacement = { ...ref, said, clientRequestId: "replace" };
        yield* first.outbox.reply(replacement);
        yield* first.stop;
        yield* setTime("10:05:01");
        assert.strictEqual((yield* desk.mailbox.get(ref)).messages.length, 2);
        laptop.wire.state = "up";
        const { outbox, until } = yield* laptop.start;
        const refused = yield* outbox.reply({ ...replacement, waitForMailbox: true });
        assert.strictEqual(refused.status.state, "refused");
        const another = yield* outbox.reply({
          ...ref,
          said: { body: "We can paint it today." },
          waitForMailbox: true,
        });
        assert.strictEqual(another.status.state, "open");
        const read = yield* until(
          outbox.read(ref),
          (mail) => mail.waitingReply === undefined && mail.messages.length === 3,
        );
        assert.deepStrictEqual(saidIn(read.messages), ["1 agent", "2 agent", "3 agent"]);
        assert.strictEqual((yield* desk.mailbox.get(ref)).messages.length, 3);
      }),
    ),
  );

  it.effect(
    "takes back an unposted reply at its due time without withdrawing the closed mail",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const { outbox, until } = yield* laptop.start;
          const { id: mailId } = yield* outbox.send({
            caller: agent,
            draft: { ...picksAColour, questions: [] },
          });
          const ref = { caller: agent, mailId };
          yield* untilMailIs(desk.mailbox, "open", mailId);
          yield* desk.mailbox.done({ mails: [{ mailId, lastSeen: 1 }], surface: "web" });
          yield* TestClock.adjust("10 seconds");
          yield* until(outbox.read(ref), isState("closed"));
          const sent = yield* outbox.reply({
            ...ref,
            said: { body: "Paint samples are here.", deliverAt: at("10:05:00") },
            waitForMailbox: true,
          });
          assert.strictEqual(sent.status.state, "waiting");
          yield* desk.stop;
          yield* setTime("10:05:00");
          const result = yield* outbox.withdraw(ref);
          assert.strictEqual(result.cancelledReplyId, sent.waitingReply!.id);
          const { mailbox } = yield* startMailbox.pipe(Effect.provide(desk.machine));
          const detail = yield* mailbox.get(ref);
          assert.deepInclude(detail.status, { state: "closed", outcome: "done" });
          assert.strictEqual(detail.waitingReply, undefined);
          assert.strictEqual(detail.messages.length, 1);
        }),
      ),
  );

  it.effect("reports what the mailbox did after Done, even with the sender a step behind", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const { id: mailId } = yield* outbox.send({
          caller: agent,
          draft: { ...picksAColour, questions: [] },
        });
        const ref = { caller: agent, mailId };
        const read = outbox.read(ref);
        yield* untilMailIs(desk.mailbox, "open", mailId);
        yield* until(read, isState("open"));
        yield* desk.mailbox.done({ mails: [{ mailId, lastSeen: 1 }], surface: "web" });
        const reply = (said: Parameters<typeof outbox.reply>[0]["said"]) =>
          outbox.reply({ ...ref, said, waitForMailbox: true });
        assert.strictEqual((yield* reply({ body: "One more detail." })).status.state, "quiet");
        yield* TestClock.adjust("10 seconds");
        yield* until(read, isState("closed"));
        const later = { body: "Tomorrow?", deliverAt: at("11:00:00") };
        const first = yield* reply(later);
        const second = yield* reply({ ...later, deliverAt: at("12:00:00") });
        assert.notStrictEqual(second.waitingReply?.id, first.waitingReply?.id);
        laptop.wire.state = "loses_the_reply";
        assert.strictEqual(
          (yield* Effect.flip(outbox.withdraw(ref)))._tag,
          "MailboxUnreachableError",
        );
        laptop.wire.state = "up";
        const kept = yield* outbox.withdraw(ref);
        assert.strictEqual(kept.cancelledReplyId, second.waitingReply!.id);
        assert.strictEqual(kept.waitingReply, undefined);
        assert.strictEqual(kept.status.state, "closed");
        assert.strictEqual((yield* outbox.withdraw(ref)).cancelledReplyId, kept.cancelledReplyId);
        yield* reply(later);
        const back = yield* reply({
          body: "And the frame?",
          questions: [{ ...colour, id: "frame" }],
        });
        assert.strictEqual(back.status.state, "open");
        assert.strictEqual(back.waitingReply, undefined);
        yield* setTime("12:00:00");
        assert.deepStrictEqual(saidIn((yield* read).messages), ["1 agent", "2 agent", "3 agent"]);
        assert.deepStrictEqual(saidIn((yield* desk.mailbox.get(ref)).messages), [
          "1 agent",
          "2 agent",
          "3 agent",
        ]);
      }),
    ),
  );

  it.effect("withdraws the open mail after the user undoes Done on a cancelled reply", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox } = yield* laptop.start;
        const { id: mailId } = yield* outbox.send({
          caller: agent,
          draft: { ...picksAColour, questions: [] },
        });
        const ref = { caller: agent, mailId };
        yield* untilMailIs(desk.mailbox, "open", mailId);
        yield* desk.mailbox.done({ mails: [{ mailId, lastSeen: 1 }], surface: "web" });
        const sent = yield* outbox.reply({
          ...ref,
          said: { body: "Paint samples are here.", deliverAt: at("10:05:00") },
          waitForMailbox: true,
        });
        assert.strictEqual((yield* outbox.withdraw(ref)).cancelledReplyId, sent.waitingReply!.id);
        yield* desk.mailbox.undo({ mails: [{ mailId, messageId: null }] });
        yield* outbox.withdraw(ref);
        assert.strictEqual((yield* desk.mailbox.get(ref)).closing?.outcome, "withdrawn");
      }),
    ),
  );

  it.effect("keeps a replaced reply's files when a check overtakes its delivery", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, until } = yield* laptop.start;
        const { id: mailId } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const ref = { caller: agent, mailId };
        const read = outbox.read(ref);
        yield* until(read, isState("open"));
        const sending = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        laptop.wire.beforeScheduledReply = Effect.andThen(
          Deferred.succeed(sending, undefined),
          Deferred.await(release),
        );
        const files = [{ path: yield* laptop.file("colours.txt", "Red, blue and gold") }];
        const first = yield* outbox.reply({
          ...ref,
          said: { body: "Colour samples.", files, deliverAt: at("10:00:05") },
        });
        yield* Deferred.await(sending);
        yield* outbox.reply({
          ...ref,
          said: { body: "Order the paint?", deliverAt: at("11:00:00") },
        });
        yield* desk.mailbox.reply(says("answer", blue, 1, mailId));
        yield* TestClock.adjust("10 seconds");
        yield* until(read, ({ messages }) => messages.some(({ by }) => by === "user"));
        assert.isTrue((yield* store.messagesWithWaitingFiles).has(first.waitingReply!.id));
        yield* Deferred.succeed(release, undefined);
        const sent = yield* until(read, (mail) => mail.waitingReply?.atMailbox === true);
        assert.deepStrictEqual(saidIn(sent.messages), ["1 agent", "2 user", "3 agent"]);
        assert.strictEqual(sent.waitingReply?.deliverAt, at("11:00:00"));
        const here = yield* desk.mailbox.changes.pipe(
          Stream.mapEffect(() => desk.mailbox.get({ mailId })),
          Stream.filter(
            ({ messages }) => messages[2]?.by === "agent" && messages[2].files[0]?.state === "here",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        assert.deepStrictEqual(saidIn(here.messages), saidIn(sent.messages));
      }),
    ),
  );

  it.effect("drops copies held back for a waiting reply when it is replaced or withdrawn", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, until } = yield* laptop.start;
        const { id: mailId } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const ref = { caller: agent, mailId };
        yield* untilMailIs(desk.mailbox, "open", mailId);
        desk.disk.free = 0;
        const files = [{ path: yield* laptop.file("colours.txt", "Red, blue and gold") }];
        const send = outbox.reply({
          ...ref,
          said: { body: "Colour samples.", files, deliverAt: at("10:05:00") },
          waitForMailbox: true,
        });
        const first = (yield* send).waitingReply!.id;
        const exists = (id: string) =>
          laptop.fileSystem.exists(`${laptop.stateDir}/mailbox/outbox-files/${id}`);
        assert.isTrue(yield* exists(first));
        const second = (yield* send).waitingReply!.id;
        yield* until(store.messagesWithWaitingFiles, (pending) => !pending.has(first));
        yield* outbox.withdraw(ref);
        assert.isFalse(yield* exists(first));
        assert.isFalse(yield* exists(second));
      }),
    ),
  );

  it.effect("keeps a timed reply queued when a peer has no route for it, until an upgrade", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const first = yield* laptop.start;
        const { id: mailId } = yield* first.outbox.send({ caller: agent, draft: picksAColour });
        const ref = { caller: agent, mailId };
        yield* untilMailIs(desk.mailbox, "open", mailId);
        yield* first.until(first.outbox.read(ref), isState("open"));
        laptop.wire.state = "old_mailbox";
        const said = { body: "Ask again.", deliverAt: at("10:05:00") };
        const sent = yield* first.outbox.reply({ ...ref, said, waitForMailbox: true });
        assert.deepStrictEqual(sent.status, { state: "queued", stuck: "mailbox_too_old" });
        assert.strictEqual(sent.waitingReply?.atMailbox, false);
        assert.strictEqual((yield* desk.mailbox.get(ref)).messages.length, 1);
        const other = yield* first.outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", other.id);
        const ordinary = yield* first.outbox.reply({
          caller: agent,
          mailId: other.id,
          said: { body: "The blue is in stock." },
          waitForMailbox: true,
        });
        assert.strictEqual(ordinary.status.state, "open");
        assert.strictEqual((yield* first.outbox.read(ref)).waitingReply?.atMailbox, false);
        yield* first.stop;
        laptop.wire.state = "up";
        const next = yield* laptop.start;
        yield* next.until(next.outbox.read(ref), (value) => value.waitingReply?.atMailbox === true);
        const taken = yield* next.outbox.withdraw(ref);
        assert.strictEqual(taken.status.state, "closed");
        assert.strictEqual(taken.waitingReply, undefined);
        yield* setTime("10:05:01");
        assert.strictEqual((yield* desk.mailbox.get(ref)).closing?.outcome, "withdrawn");
        assert.strictEqual((yield* desk.mailbox.get(ref)).messages.length, 1);
      }),
    ),
  );

  it.effect(
    "is there once with its files, over a mailbox that was off, a lost reply and a restart",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const first = yield* laptop.start;
          laptop.wire.state = "down";
          const picture = yield* laptop.file("door.txt", "a red door");
          const { id, status } = yield* first.outbox.send({
            caller: agent,
            draft: { ...picksAColour, files: [{ path: picture, caption: "Now" }] },
          });
          assert.strictEqual(status.state, "queued");
          yield* laptop.fileSystem.remove(picture);
          const readMail = first.outbox.read({ caller: agent, mailId: id });
          const waiting = yield* first.until(
            readMail,
            ({ status }) => status.state === "queued" && status.stuck !== null,
          );
          assert.deepStrictEqual(waiting.status, { state: "queued", stuck: "unreachable" });
          const { stuck } = yield* snapshotWhere(first.mailbox, ({ stuck }) => stuck.length > 0);
          assert.deepStrictEqual(
            stuck.map(({ mailboxName, count, reason }) => [mailboxName, count, reason]),
            [["Desk", 1, "unreachable"]],
          );
          yield* first.stop;

          laptop.wire.state = "loses_the_reply";
          const second = yield* laptop.start;
          yield* untilMailIs(desk.mailbox, "open", id);
          yield* second.until(
            second.store.stuck.pipe(second.store.read("test")),
            (all) => all.length > 0,
          );
          laptop.wire.state = "up";
          yield* TestClock.adjust("1 second");
          yield* second.until(second.outbox.read({ caller: agent, mailId: id }), isState("open"));

          const { mails } = yield* snapshotWhere(desk.mailbox, ({ mails }) => mails.length > 0);
          assert.strictEqual(mails.length, 1);
          const { origin } = mails[0]!;
          assert.deepStrictEqual(origin.arrivedOver, { via: "link", linkName: "Laptop" });
          assert.strictEqual(origin.claimed.project?.title, "House");
          const arrived = yield* desk.mailbox.changes.pipe(
            Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
            Stream.filter(({ messages: [first] }) =>
              first.by === "agent" ? first.files.some(({ state }) => state === "here") : false,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          assert.deepStrictEqual(saidIn(arrived.messages), ["1 agent"]);
        }),
      ),
  );

  it.effect(
    "carries a panel in its own message, keeps it until replaced and clears it on null",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const { outbox, until } = yield* laptop.start;
          const panel = { title: "Pick a colour", height: 140, html: "<button>Blue</button>" };
          const files = [{ path: yield* laptop.file("page.html", "notes") }];
          const { id } = yield* outbox.send({
            caller: agent,
            draft: { ...picksAColour, files, panel },
          });
          const read = outbox.read({ caller: agent, mailId: id });
          const detail = desk.mailbox.get({ mailId: id });
          yield* until(read, isState("open"));
          const first = yield* detail;
          const offered = {
            title: panel.title,
            height: 140,
            seq: 1,
            page: { file: "page-2.html" },
          };
          assert.deepStrictEqual(first.panel, offered);
          assert.strictEqual(first.fileCount, 1);
          const message = first.messages[0];
          assert.isTrue(message.by === "agent");
          if (message.by !== "agent") return;
          assert.deepStrictEqual(
            message.files.map(({ name }) => name),
            ["page.html", "page-2.html"],
          );
          assert.deepStrictEqual(message.files[1]?.page, { title: panel.title, height: 140 });
          yield* desk.mailbox.changes.pipe(
            Stream.mapEffect(() => detail),
            Stream.filter(({ messages: [head] }) =>
              head.by === "agent" ? head.files.every(({ state }) => state === "here") : false,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          const panelStored = yield* desk.mailbox.file({
            mailId: id,
            sha256: message.files[1]!.sha256,
          });
          assert.isTrue(panelStored.composerPanel);
          const plainStored = yield* desk.mailbox.file({
            mailId: id,
            sha256: message.files[0]!.sha256,
          });
          assert.isUndefined(plainStored.composerPanel);
          yield* outbox.reply({ caller: agent, mailId: id, said: { body: "For the front door." } });
          yield* until(read, isState("open"));
          assert.deepStrictEqual((yield* detail).panel, offered);
          const path = yield* laptop.file("new.html", "<!doctype html><button>Red</button>");
          yield* outbox.reply({
            caller: agent,
            mailId: id,
            said: { body: "Or red?", files, panel: { path, title: "Red", height: 999 } },
          });
          yield* until(read, isState("open"));
          assert.deepStrictEqual((yield* detail).panel, {
            ...offered,
            seq: 3,
            title: "Red",
            height: 384,
          });
          yield* outbox.reply({
            caller: agent,
            mailId: id,
            said: { body: "No need to pick.", panel: null },
          });
          yield* until(read, isState("open"));
          assert.isNull((yield* detail).panel);
        }),
      ),
  );

  it.effect("carries a signed reply through both machines and admits it under Signed only", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const key = yield* testSigningKey("jordan");
        yield* laptop.roster.pinFirst(key);
        yield* laptop.settings.updateSettings({ signedMessagesOnly: true });
        const { outbox, store, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        const row = yield* signedReply(key, yield* desk.mailbox.get({ mailId: id }), blue);
        yield* desk.mailbox.reply({ surface: "desktop", mails: [row] });
        yield* TestClock.adjust("10 seconds");
        const rows = yield* until(store.said(id).pipe(store.read("test")), (said) =>
          said.some((entry) => entry.by === "user" && entry.arrival !== null),
        );
        const arrived = rows.find((entry) => entry.by === "user");
        assert.deepStrictEqual(arrived?.message.signature, row.signature);
        assert.strictEqual(arrived?.arrival?.reached, "thread");
        const dispatched = laptop.received.find((command) => command.type === "message.dispatch");
        assert.isDefined(dispatched);
      }),
    ),
  );

  it.effect("carries every message both ways, once and in order", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const readMail = outbox.read({ caller: agent, mailId: id });
        yield* untilMailIs(desk.mailbox, "open", id);
        yield* until(readMail, isState("open"));
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(readMail, isState("answered"));

        laptop.wire.state = "loses_the_reply";
        const said = { body: "Blue is sold out. Red?" };
        yield* outbox.reply({ caller: agent, mailId: id, said, clientRequestId: "again" });
        yield* until(readMail, ({ status }) => status.state === "queued" && status.stuck !== null);
        laptop.wire.state = "up";
        yield* outbox.reply({ caller: agent, mailId: id, said, clientRequestId: "again" });
        yield* TestClock.adjust("2 seconds");
        const { messages } = yield* until(readMail, isState("open"));
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user", "3 agent"]);

        const detail = yield* desk.mailbox.get({ mailId: id });
        assert.strictEqual(detail.status.state, "open");
        assert.deepStrictEqual(saidIn(detail.messages), ["1 agent", "2 user", "3 agent"]);
      }),
    ),
  );

  it.effect("takes the answer from the mailbox it went to, though the setting names another", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, mailbox, until } = yield* laptop.start;
        const send = outbox.send({ caller: agent, draft: picksAColour });
        const { id } = yield* send;
        yield* until(outbox.read({ caller: agent, mailId: id }), isState("open"));
        const another = EnvironmentId.make("environment-laptop");
        yield* laptop.settings.updateSettings({ mailbox: { environmentId: another } });

        const forged = {
          by: "user" as const,
          id: messageIdOf("forged"),
          seq: 2,
          at: at("10:00:00"),
          lastSeen: 1,
          surface: "web" as const,
          reply: words("Paint it red."),
        };
        yield* store
          .takeNews(another, [{ mailId: id, messages: [forged], closing: null }], forged.at)
          .pipe(store.change("test"));
        yield* store.lost(another, [id], forged.at).pipe(store.change("test"));
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        const { messages } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          ({ status }) => status.state !== "open",
        );
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user"]);
        assert.deepStrictEqual(messages[1]?.by === "user" && messages[1].reply, blue);

        const { id: next } = yield* send;
        yield* untilMailIs(mailbox, "open", next);
      }),
    ),
  );

  it.effect("brings the user's file in ranges, and to the mail it was added to alone", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);

        const { attachmentsDir } = Context.get(desk.machine, ServerConfig.ServerConfig);
        const attachmentId = createPendingAttachmentId("bin");
        const content = new Uint8Array(8 * 1024 ** 2 + 3).fill(7).fill(9, -3);
        yield* laptop.fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        yield* laptop.fileSystem.writeFile(`${attachmentsDir}/${attachmentId}.bin`, content);
        const name = MailFileName.make("plan.bin");
        const file = yield* desk.mailbox.addFile({ mailId: id, attachmentId, name });
        const emptyId = createPendingAttachmentId("png");
        yield* laptop.fileSystem.writeFile(`${attachmentsDir}/${emptyId}.png`, new Uint8Array());
        const empty = yield* desk.mailbox.addFile({
          mailId: id,
          attachmentId: emptyId,
          name: MailFileName.make("empty.png"),
        });
        const files = [empty, file];
        yield* desk.mailbox.reply(says("answer", words("See this.", { files }), 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(outbox.read({ caller: agent, mailId: id }), ({ messages }) =>
          messages.some((said) => said.by === "user" && said.delivery.reached === "thread"),
        );

        const [command] = laptop.received;
        const attachment =
          command?.type === "message.dispatch"
            ? command.attachments.find((each) => each.name === name)
            : undefined;
        const path = resolveAttachmentPath({
          attachmentsDir: laptop.attachmentsDir,
          attachment: attachment!,
        });
        assert.isTrue(Buffer.from(content).equals(yield* laptop.fileSystem.readFile(path!)));
        const route = mailFileRouteOf(file.sha256);
        assert.lengthOf(
          laptop.wire.calls.filter((made) => made === `GET ${route}`),
          2,
        );

        yield* desk.arrivals.deliver({ envelope: envelopeOf(), key, arrivedOver: overLink });
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const { url, token } = yield* laptop.links.resolve(environmentId);
        const askFor = (mail: string) =>
          Effect.promise(async () => {
            const response = await fetch(`${url}${route}?mailId=${mail}`, {
              headers: {
                authorization: `Bearer ${token}`,
                [PEER_LINK_MAIL_KEY_HEADER]: "k".repeat(43),
              },
            });
            return response.text();
          });
        assert.include(yield* askFor(mailId), "file_not_found");
        assert.include(yield* askFor(id), "mail_not_found");
      }),
    ),
  );

  it.effect("waits while the link is refused, and leaves once it is linked again", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const [session] = yield* desk.peer.linkedSessions;
        yield* desk.peer.auth.revokeClient(session!.sessionId);
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const readMail = outbox.read({ caller: agent, mailId: id });
        yield* until(
          readMail,
          ({ status }) => status.state === "queued" && status.stuck === "link_refused",
        );
        yield* linkTo(laptop.links, desk.peer);
        yield* TestClock.adjust("2 seconds");
        yield* until(readMail, isState("open"));
        const { mails } = yield* untilMailIs(desk.mailbox, "open", id);
        assert.strictEqual(mails.length, 1);
      }),
    ),
  );

  it.effect("says when the mailbox's version has none", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { peer } = yield* serveMailbox({ mailbox: false });
        const laptop = yield* senderMachine({
          mailboxIs: (yield* Ref.get(peer.descriptor)).environmentId,
        });
        yield* linkTo(laptop.links, peer);
        const { outbox, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        const { status } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          ({ status }) => status.state === "queued" && status.stuck !== null,
        );
        assert.deepStrictEqual(status, { state: "queued", stuck: "mailbox_too_old" });
      }),
    ),
  );
});

describe("why the user's answer waits", () => {
  const forASignature = {
    reason: "signed_only",
    signedOnly: { reason: "unsigned" },
    thread: {
      environmentId: EnvironmentId.make("environment-laptop"),
      threadId: agent.threadId,
    },
  } as const;

  it.effect("reaches an older mailbox once that is updated", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        laptop.thread.hasQuestion = true;
        yield* laptop.settings.updateSettings({ signedMessagesOnly: true });
        const { outbox, store, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(store.said(id).pipe(store.read("test")), (said) => said.length === 2);

        desk.older.knowsNoWaits = true;
        yield* store.recordWait(id, forASignature).pipe(store.change("test.recordWait"));
        yield* Queue.take(desk.older.asked);
        desk.older.knowsNoWaits = false;
        yield* store.mail(id).pipe(store.change("test.somethingElse"));
        const delivery = yield* desk.mailbox.changes.pipe(
          Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
          Stream.map(({ messages }) => messages.at(-1)),
          Stream.filter((said) => said?.by === "user" && "waits" in said.delivery),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(delivery));
      }),
    ),
  );

  it.effect("goes when it is over while the mailbox is still being told of it", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        laptop.thread.hasQuestion = true;
        yield* laptop.settings.updateSettings({ signedMessagesOnly: true });
        const { outbox, store, until } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        yield* desk.mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* until(store.said(id).pipe(store.read("test")), (said) => said.length === 2);

        const isOver = yield* Deferred.make<void>();
        desk.whileTold.run = Effect.suspend(() => {
          desk.whileTold.run = Effect.void;
          return store
            .recordWait(id, null)
            .pipe(store.change("test.waitIsOver"), Effect.orDie, Deferred.into(isOver));
        });
        yield* store.recordWait(id, forASignature).pipe(store.change("test.recordWait"));
        yield* Deferred.await(isOver);
        const delivery = yield* desk.mailbox.changes.pipe(
          Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
          Stream.map(({ messages }) => messages.at(-1)),
          Stream.filter((said) => said?.by === "user" && !("waits" in said.delivery)),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(delivery));
      }),
    ),
  );
});

describe("an answer that waits on another machine for a signature", () => {
  type Machines = Effect.Success<typeof linkedMachines>;
  type Running = Effect.Success<Machines["laptop"]["start"]>;
  const goOn = { id: "go-on:125", label: "Let it go on, to $125" };

  const sendsPlain = ({ outbox }: Running) =>
    Effect.map(outbox.send({ caller: agent, draft: picksAColour }), ({ id }) => [id]);
  const sendsTwo = (running: Running) =>
    Effect.map(Effect.all([sendsPlain(running), sendsPlain(running)]), (ids) => ids.flat());
  const sendsFromT3 = ({ fromT3 }: Running) => {
    const draft = { ...picksAColour, questions: [], actions: [goOn] };
    return Effect.map(
      fromT3.send({ threadId: agent.threadId, key: "budget-1:stop:1", draft }),
      ({ id }) => [id],
    );
  };

  it.effect.each<
    [string, typeof sendsPlain | typeof sendsTwo | typeof sendsFromT3, ReturnType<typeof words>]
  >([
    ["a plain mail", sendsPlain, blue],
    ["each mail of a bundle", sendsTwo, blue],
    ["a click in T3's own mail", sendsFromT3, words("", { action: goOn })],
  ])("says so in the mailbox and goes in once, over a restart: %s", ([, sends, said]) =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const first = yield* laptop.start;
        const ids = yield* sends(first);
        for (const id of ids) yield* untilMailIs(desk.mailbox, "open", id);
        if (ids.length > 1) {
          yield* Context.get(desk.machine, SqlClient.SqlClient)`
            UPDATE mailbox_mail SET summary_json =
              json_set(summary_json, '$.bundle', json('{"id":"doors","title":"Doors"}'))
          `;
        }
        yield* laptop.settings.updateSettings({ signedMessagesOnly: true });
        const [mail, ...more] = ids.map((id) => says(`answer ${id}`, said, 1, id).mails[0]);
        yield* desk.mailbox.reply({ surface: "web", mails: [mail!, ...more] });
        yield* TestClock.adjust("10 seconds");
        const deliveryOf = (id: (typeof ids)[number], isIt: (delivery: MailDelivery) => boolean) =>
          desk.mailbox.changes.pipe(
            Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
            Stream.map(({ messages }) => messages.at(-1)),
            Stream.filter((message) => message?.by === "user" && isIt(message.delivery)),
            Stream.runHead,
            Effect.map((found) => {
              const message = Option.getOrThrow(found);
              return message?.by === "user" ? message.delivery : null;
            }),
          );
        for (const id of ids) {
          assert.deepStrictEqual(yield* deliveryOf(id, (delivery) => "waits" in delivery), {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              signedOnly: { reason: "unsigned" },
              thread: {
                environmentId: EnvironmentId.make("environment-laptop"),
                threadId: agent.threadId,
              },
            },
          });
        }
        yield* first.stop;
        assert.deepStrictEqual(laptop.received, []);

        yield* laptop.settings.updateSettings({ signedMessagesOnly: false });
        yield* laptop.start;
        for (const id of ids) yield* deliveryOf(id, ({ reached }) => reached === "thread");
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(
          laptop.received.filter(({ type }) => type === "message.dispatch").length,
          ids.length,
        );
        assert.deepStrictEqual(
          yield* Context.get(desk.machine, SqlClient.SqlClient)`
            SELECT message_id FROM mailbox_message_wait
          `,
          [],
        );
      }),
    ),
  );
});

describe("two answers in one mail that wait for a signature", () => {
  it.effect("both say so, until a question of the thread is what they wait for", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        const deliveries = (are: (delivery: MailDelivery) => boolean, count: number) =>
          desk.mailbox.changes.pipe(
            Stream.mapEffect(() => desk.mailbox.get({ mailId: id })),
            Stream.map(({ messages }) =>
              messages.flatMap((said) => (said.by === "user" ? [said.delivery] : [])),
            ),
            Stream.filter((all) => all.length === count && all.every(are)),
            Stream.runHead,
          );
        const saysSo = (delivery: MailDelivery) =>
          delivery.reached === "not_yet" && delivery.waits?.reason === "signed_only";
        const waitsPlainly = (delivery: MailDelivery) =>
          delivery.reached === "not_yet" && delivery.waits === undefined;

        yield* laptop.settings.updateSettings({ signedMessagesOnly: true });
        yield* desk.mailbox.reply(says("first", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* deliveries(saysSo, 1);
        yield* desk.mailbox.reply(says("second", words("And the frame."), 2, id));
        yield* TestClock.adjust("10 seconds");
        yield* deliveries(saysSo, 2);

        laptop.thread.hasQuestion = true;
        yield* laptop.settings.updateSettings({ signedMessagesOnly: false });
        yield* TestClock.adjust("5 minutes");
        yield* deliveries(waitsPlainly, 2);
        assert.deepStrictEqual(laptop.received, []);

        laptop.thread.hasQuestion = false;
        yield* TestClock.adjust("5 seconds");
        yield* deliveries(({ reached }) => reached === "thread", 2);
        assert.strictEqual(
          laptop.received.filter(({ type }) => type === "message.dispatch").length,
          2,
        );
      }),
    ),
  );
});

describe("the user's words on a linked machine", () => {
  it.effect("are looked up there, and a mail gets in when that machine doesn't answer", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const asked: Array<unknown> = [];
        const desk = yield* serveMailbox(undefined, (input) =>
          Effect.sync(() => {
            asked.push(input);
            return {
              found: "words",
              message: "Every door is blue.",
              threadTitle: "Doors",
              at: at("08:00:00"),
            };
          }),
        );
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const laptop = yield* senderMachine();
        yield* linkTo(laptop.links, desk.peer);
        yield* laptop.settings.updateSettings({
          mailbox: { screenerThreadId: ThreadId.make("thread-policy") },
        });
        const { outbox, screening, mailbox, until, store } = yield* laptop.start;
        const saidIn = {
          threadId: ThreadId.make("thread-doors"),
          messageId: MessageId.make("message-doors"),
        };
        const verdict = {
          action: "return",
          userWords: "door is blue",
          saidIn: { ...saidIn, environmentId },
        } as const;
        const sent = Effect.gen(function* () {
          const draft = { ...picksAColour, kind: "decision" } as const;
          const { id } = yield* outbox.send({ caller: agent, draft });
          const by = screenerChatOf(id);
          yield* Queue.take(laptop.dispatches).pipe(
            Effect.repeat({
              until: (command) => command.type === "message.dispatch" && command.threadId === by,
            }),
          );
          return { mailId: id, by };
        });

        const first = yield* sent;
        yield* screening.decide({ ...first, verdict });
        const returned = yield* until(
          store.mail(first.mailId).pipe(store.read("test")),
          (mail) => mail?.closing?.outcome === "returned",
        );
        const closing = returned?.closing;
        const policyAgentWords = closing?.outcome === "returned" ? closing.policyAgentWords : "";
        assert.include(policyAgentWords, "> Every door is blue.");
        const { returnedWith } = yield* mailbox.get({ mailId: first.mailId });
        assert.deepInclude(returnedWith?.saidIn, { environmentId });
        assert.include(
          policyAgentWords,
          `"environment-desk"), says the linked machine "${returnedWith?.machine}":`,
        );
        assert.deepStrictEqual(asked, [{ ...saidIn, words: "door is blue" }]);

        laptop.wire.state = "down";
        const second = yield* sent;
        const refused = yield* screening.decide({ ...second, verdict }).pipe(Effect.flip);
        assert.include(refused.message, "can't look it up now");
        yield* screening.decide({ ...second, verdict: { action: "admit" } });
        yield* untilMailIs(mailbox, "open", second.mailId);
      }),
    ),
  );
});

describe("who may bring mail and ask for answers", () => {
  it.effect("a link with the mail's own key, and no browser", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { environmentId } = yield* Ref.get(desk.peer.descriptor);
        const { url, token } = yield* laptop.links.resolve(environmentId);
        const { file, sha256 } = yield* fileOf("notes");
        yield* desk.arrivals.deliver({
          envelope: envelopeOf(mailId, {}, [file]),
          key,
          arrivedOver: overLink,
        });
        const call = Effect.fn("call")(function* (
          path: string,
          headers: Record<string, string>,
          init: RequestInit = {},
        ) {
          const response = yield* Effect.promise(() =>
            fetch(`${url}${path}`, { ...init, headers: { ...init.headers, ...headers } }),
          );
          return { status: response.status, text: yield* Effect.promise(() => response.text()) };
        });
        const ask = (headers: Record<string, string>, itsKey = "k") =>
          call(PEER_LINK_MAIL_ANSWERS_ROUTE, headers, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: encodeJson({
              asks: [{ mailId, key: itsKey.repeat(43), after: 0, closedAt: null }],
              arrivals: [],
              waitSeconds: 0,
            }),
          });
        const linked = { authorization: `Bearer ${token}` };
        const putAt = (offset: number, body: string, itsKey = "k") =>
          call(
            `${mailFileRouteOf(sha256)}?mailId=${mailId}&offset=${offset}`,
            { ...linked, [PEER_LINK_MAIL_KEY_HEADER]: itsKey.repeat(43) },
            { method: "PUT", body },
          );

        assert.strictEqual((yield* ask({})).status, 401);
        const fromPage = yield* ask({ ...linked, origin: url });
        assert.strictEqual(fromPage.status, 403);
        assert.include((yield* ask(linked, "x")).text, `"notFound":["${mailId}"]`);
        assert.notInclude((yield* ask(linked)).text, mailId);

        const envelope = { ...envelopeOf(), sentAt: "soon" };
        const timeless = yield* call(PEER_LINK_MAIL_ROUTE, linked, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({ envelope, key: "k".repeat(43) }),
        });
        assert.include(timeless.text, "invalid_mail");

        assert.include((yield* putAt(0, "notes", "x")).text, "mail_not_found");
        assert.include((yield* putAt(0, "no")).text, `"receivedBytes":2`);
        assert.include((yield* putAt(0, "notes")).text, `"receivedBytes":2`);
        assert.include((yield* putAt(2, "xyz")).text, "wrong_hash");
        assert.include((yield* putAt(0, "no")).text, `"arriving"`);
        desk.disk.free = 10 * 1024 ** 3 - 1;
        assert.include((yield* putAt(2, "tes")).text, "left_with_sender");
        desk.disk.free = Number.POSITIVE_INFINITY;
        assert.include((yield* putAt(2, "tes")).text, `"here"`);

        const other = yield* senderMachine({ mailboxIs: environmentId });
        yield* linkTo(other.links, desk.peer, "read-only");
        const readOnly = yield* other.links.resolve(environmentId);
        const refused = yield* ask({ authorization: `Bearer ${readOnly.token}` });
        assert.include(refused.text, "link_read_only");
      }),
    ),
  );
});

describe("what an agent sends", () => {
  it.effect("is taken back with the reason, which the user reads in the mail", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        const reason = "The door was painted\n\n  already.";
        const { status } = yield* outbox.withdraw({ caller: agent, mailId: id, reason });
        const { closing } = yield* desk.mailbox.get({ mailId: id });
        const onOneLine = "The door was painted already.";
        assert.deepInclude(closing, { outcome: "withdrawn", reason: onOneLine });
        assert.deepStrictEqual(status, { state: "closed", closing: closing! });
      }),
    ),
  );

  it.effect.each([
    ["is empty", " \n "],
    ["is longer than a mail can hold", "x".repeat(10_000)],
  ] as const)("stays with the user when the reason to take it back %s", ([, reason]) =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox } = yield* laptop.start;
        const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
        yield* untilMailIs(desk.mailbox, "open", id);
        const refused = yield* Effect.flip(outbox.withdraw({ caller: agent, mailId: id, reason }));
        assert.strictEqual(refused._tag, "MailDraftRefusedError");
        assert.isNull((yield* desk.mailbox.get({ mailId: id })).closing);
      }),
    ),
  );

  it.effect("goes once for one request id, stays with its caller and can be taken back", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, store, until } = yield* laptop.start;
        laptop.wire.state = "down";
        const thread = {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId: agent.threadId,
        };
        const request = {
          caller: agent,
          draft: {
            ...picksAColour,
            about: [thread],
            files: [{ path: yield* laptop.file("notes.txt", "notes") }],
          },
          clientRequestId: "one",
        };
        const [first, again] = yield* Effect.all([outbox.send(request), outbox.send(request)], {
          concurrency: 2,
        });
        assert.strictEqual(first.id, again.id);
        const copies = `${laptop.stateDir}/mailbox/outbox-files`;
        assert.deepStrictEqual(yield* laptop.fileSystem.readDirectory(copies), [first.id]);
        laptop.thread.title = "Paint the gate";
        assert.strictEqual((yield* outbox.send(request)).id, first.id);
        const sent = yield* store.mail(first.id);
        assert.deepStrictEqual(sent?.envelope.draft.about, [
          { ...thread, title: "Paint the door" },
        ]);
        const reused = yield* outbox
          .send({ ...request, draft: { ...picksAColour, title: "Another" } })
          .pipe(Effect.flip);
        assert.strictEqual(reused._tag, "MailRequestReusedError");
        const theirs = yield* outbox.send({ ...request, caller: otherAgent });
        assert.notStrictEqual(theirs.id, first.id);
        const notTheirs = yield* outbox
          .read({ caller: otherAgent, mailId: first.id })
          .pipe(Effect.flip);
        assert.strictEqual(notTheirs._tag, "MailNotFoundError");

        const cantReach = yield* until(
          outbox.read({ caller: agent, mailId: first.id }),
          ({ status }) => status.state === "queued" && status.stuck !== null,
        ).pipe(Effect.andThen(outbox.withdraw({ caller: agent, mailId: first.id })), Effect.flip);
        assert.strictEqual(cantReach._tag, "MailboxUnreachableError");
        laptop.wire.state = "up";
        const { status } = yield* outbox.withdraw({ caller: agent, mailId: first.id });
        assert.strictEqual(status.state, "closed");

        yield* TestClock.adjust("2 seconds");
        yield* until(outbox.read({ caller: otherAgent, mailId: theirs.id }), isState("open"));
        yield* desk.mailbox.reply(says("answer", blue, 1, theirs.id));
        const late = yield* outbox
          .withdraw({ caller: otherAgent, mailId: theirs.id })
          .pipe(Effect.flip);
        assert.strictEqual(late._tag, "MailAlreadyClosedError");
        yield* TestClock.adjust("10 seconds");
        const { mails } = yield* desk.mailbox.closed({});
        assert.deepStrictEqual(
          mails.map(({ id }) => id),
          [theirs.id],
        );
      }),
    ),
  );

  it.effect("takes a regular file only, and neither waits on a pipe nor follows a link", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { start, fileSystem, file } = yield* senderMachine();
        const { outbox } = yield* start;
        const real = yield* file("notes.txt", "notes");
        yield* fileSystem.symlink(real, `${real}.link`);
        NodeChildProcess.execFileSync("mkfifo", [`${real}.pipe`]);
        for (const path of [`${real}.link`, `${real}.pipe`]) {
          const refused = yield* outbox
            .send({ caller: agent, draft: { ...picksAColour, files: [{ path }] } })
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "MailFileUnreadableError");
        }
        assert.deepStrictEqual(yield* outbox.list({ caller: agent }), []);
      }),
    ),
  );

  it.effect("refuses a document over 2 MB, leaves nothing queued, and accepts one at 2 MB", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const here = yield* senderMachine();
        const { outbox, until } = yield* here.start;
        const huge = yield* here.file("huge.md", "a".repeat(MAIL_DOCUMENT_MAX_BYTES + 1));
        const refused = yield* outbox
          .send({
            caller: agent,
            draft: {
              ...picksAColour,
              files: [{ path: huge }],
              documents: [{ title: "Huge spec", file: "huge.md" }],
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "MailDraftRefusedError");
        assert.include(refused.message, "Huge spec");
        assert.include(refused.message, "huge.md");
        assert.include(refused.message, "2 MB");
        assert.deepStrictEqual(yield* outbox.list({ caller: agent }), []);
        const copies = `${here.stateDir}/mailbox/outbox-files`;
        assert.deepStrictEqual(
          yield* here.fileSystem.readDirectory(copies).pipe(Effect.orElseSucceed(() => [])),
          [],
        );

        const atLimit = yield* here.file("spec.markdown", "b".repeat(MAIL_DOCUMENT_MAX_BYTES));
        const { id } = yield* outbox.send({
          caller: agent,
          draft: {
            ...picksAColour,
            files: [{ path: atLimit }],
            documents: [{ title: "Exact spec", file: "spec.markdown" }],
          },
        });
        yield* until(outbox.read({ caller: agent, mailId: id }), isState("open"));
      }),
    ),
  );

  it.effect("reaches this machine's own mailbox with its file, and no link at all", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const here = yield* senderMachine();
        const { outbox, mailbox, until } = yield* here.start;
        const path = yield* here.file("notes.txt", "notes");
        const { id } = yield* outbox.send({
          caller: agent,
          draft: { ...picksAColour, files: [{ path }] },
        });
        yield* until(outbox.read({ caller: agent, mailId: id }), isState("open"));
        yield* mailbox.reply(says("answer", blue, 1, id));
        yield* TestClock.adjust("10 seconds");
        const { messages } = yield* until(
          outbox.read({ caller: agent, mailId: id }),
          isState("answered"),
        );
        assert.deepStrictEqual(saidIn(messages), ["1 agent", "2 user"]);
        assert.deepStrictEqual(here.wire.calls, []);
      }),
    ),
  );

  it.effect(
    "prepares HTML files attached by path when a card names them and drops raw copies",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const preparedInputs: Array<string> = [];
          const here = yield* senderMachine({
            prepareHtml: (html, localImages) => {
              assert.isFalse(localImages);
              preparedInputs.push(html);
              if (html.includes("100vh")) {
                return Effect.fail(new HtmlRenderViewportHeightError({ found: "100vh" }));
              }
              return Effect.succeed(`<!-- prepared -->\n${html}`);
            },
          });
          const { outbox, store } = yield* here.start;
          const page = yield* here.file(
            "flow.html",
            "<!doctype html><html><body>Flow</body></html>",
          );
          const drawing = yield* here.file(
            "thumb.html",
            "<!doctype html><html><body>Thumb</body></html>",
          );
          const plainDownload = yield* here.file(
            "raw.html",
            "<!doctype html><html><body>Plain download</body></html>",
          );
          const bad = yield* here.file(
            "bad.html",
            "<!doctype html><html><body style='height:100vh'>Bad</body></html>",
          );

          const refused = yield* outbox
            .send({
              caller: agent,
              draft: {
                ...picksAColour,
                body: "See [Bad](card:bad).",
                cards: {
                  bad: {
                    title: "Bad",
                    preview: { show: "bullets", bullets: ["One"] },
                    full: { preset: "html", file: "bad.html" },
                  },
                },
                files: [{ path: bad }],
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "MailDraftRefusedError");
          assert.include(refused.message, "100vh");
          preparedInputs.length = 0;

          const { id } = yield* outbox.send({
            caller: agent,
            draft: {
              ...picksAColour,
              body: "See [Flow](card:flow).",
              cards: {
                flow: {
                  title: "Flow",
                  preview: { show: "drawing", html: "thumb.html" },
                  full: { preset: "html", file: "flow.html" },
                },
              },
              files: [{ path: page }, { path: drawing }, { path: plainDownload }],
            },
          });
          assert.deepStrictEqual(preparedInputs, [
            "<!doctype html><html><body>Flow</body></html>",
            "<!doctype html><html><body>Thumb</body></html>",
          ]);
          const sent = yield* store.mail(id);
          const storedFiles = sent?.envelope.files ?? [];
          const flowFile = storedFiles.find(({ name }) => name === "flow.html")!;
          const rawFlow = yield* fileOf("<!doctype html><html><body>Flow</body></html>");
          const rawThumb = yield* fileOf("<!doctype html><html><body>Thumb</body></html>");
          const storedDir = `${here.stateDir}/mailbox/outbox-files/${id}`;
          const onDisk = yield* here.fileSystem.readDirectory(storedDir);
          const storedHashes = onDisk.filter((entry) => /^[a-f0-9]{64}$/.test(entry));
          assert.deepStrictEqual(
            storedHashes.toSorted(),
            storedFiles.map((file) => file.sha256).toSorted(),
          );
          assert.isFalse(yield* here.fileSystem.exists(`${storedDir}/${rawFlow.sha256}`));
          assert.isFalse(yield* here.fileSystem.exists(`${storedDir}/${rawThumb.sha256}`));
          const flowContent = yield* here.fileSystem.readFileString(
            `${storedDir}/${flowFile.sha256}`,
          );
          assert.isTrue(flowContent.startsWith("<!-- prepared -->"));
        }),
      ),
  );

  it.effect("refuses cards and question icons whose files cannot render in that slot", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const here = yield* senderMachine();
        const { outbox } = yield* here.start;
        const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
        const pdfHeader = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
        const pngPath = yield* here.file("pic.png", pngHeader);
        const pdfAsHtml = yield* here.file("fake.html", pdfHeader);
        const pdfAsMd = yield* here.file("fake.md", pdfHeader);
        const videoPath = yield* here.file("demo.mp4", "mp4-bytes");
        const mdPath = yield* here.file("spec.md", "# Spec\n");

        const cases: ReadonlyArray<{
          readonly name: string;
          readonly draft: Parameters<typeof outbox.send>[0]["draft"];
          readonly mentions: ReadonlyArray<string>;
        }> = [
          {
            name: "video in picture preview",
            draft: {
              ...picksAColour,
              body: "See [Demo](card:demo).",
              cards: {
                demo: {
                  title: "Demo",
                  preview: { show: "pictures", pictures: ["demo.mp4"] },
                  full: { preset: "gallery", pictures: ["demo.mp4"] },
                },
              },
              files: [{ path: videoPath }],
            },
            mentions: ['"demo"', '"demo.mp4"'],
          },
          {
            name: "non-HTML in drawing preview",
            draft: {
              ...picksAColour,
              body: "See [Spec](card:spec).",
              cards: {
                spec: {
                  title: "Spec",
                  preview: { show: "drawing", html: "spec.md" },
                  full: { preset: "document", file: "spec.md" },
                },
              },
              files: [{ path: mdPath }],
            },
            mentions: ['"spec"', '"spec.md"'],
          },
          {
            name: "PDF disguised as HTML card",
            draft: {
              ...picksAColour,
              body: "See [Fake](card:fake).",
              cards: {
                fake: {
                  title: "Fake",
                  preview: { show: "bullets", bullets: ["One"] },
                  full: { preset: "html", file: "fake.html" },
                },
              },
              files: [{ path: pdfAsHtml }],
            },
            mentions: ['"fake"', '"fake.html"'],
          },
          {
            name: "PDF disguised as document card",
            draft: {
              ...picksAColour,
              body: "See [Doc](card:doc).",
              cards: {
                doc: {
                  title: "Doc",
                  preview: { show: "bullets", bullets: ["One"] },
                  full: { preset: "document", file: "fake.md" },
                },
              },
              files: [{ path: pdfAsMd }],
            },
            mentions: ['"doc"', '"fake.md"'],
          },
          {
            name: "PNG in document card",
            draft: {
              ...picksAColour,
              body: "See [Doc](card:doc).",
              cards: {
                doc: {
                  title: "Doc",
                  preview: { show: "bullets", bullets: ["One"] },
                  full: { preset: "document", file: "pic.png" },
                },
              },
              files: [{ path: pngPath }],
            },
            mentions: ['"doc"', '"pic.png"'],
          },
          {
            name: "mismatched before_after pair",
            draft: {
              ...picksAColour,
              body: "See [Mix](card:mix).",
              cards: {
                mix: {
                  title: "Mix",
                  preview: { show: "bullets", bullets: ["One"] },
                  full: {
                    preset: "before_after",
                    pairs: [{ before: "pic.png", after: "spec.md" }],
                  },
                },
              },
              files: [{ path: pngPath }, { path: mdPath }],
            },
            mentions: ['"mix"', '"pic.png"', '"spec.md"'],
          },
          {
            name: "gallery card with no pictures in message",
            draft: {
              ...picksAColour,
              body: "See [Shots](card:shots).",
              cards: {
                shots: {
                  title: "Shots",
                  preview: { show: "bullets", bullets: ["One"] },
                  full: { preset: "gallery" },
                },
              },
              files: [{ path: mdPath }],
            },
            mentions: ['"shots"'],
          },
          {
            name: "non-picture in question icon",
            draft: {
              ...picksAColour,
              questions: [{ ...colour, icon: { picture: "spec.md" } }],
              files: [{ path: mdPath }],
            },
            mentions: ['"colour"', '"spec.md"'],
          },
        ];

        for (const testCase of cases) {
          const error = yield* outbox
            .send({ caller: agent, draft: testCase.draft })
            .pipe(Effect.flip);
          assert.strictEqual(error._tag, "MailDraftRefusedError", testCase.name);
          for (const fragment of testCase.mentions) {
            assert.include(error.message, fragment, testCase.name);
          }
        }
        assert.deepStrictEqual(yield* outbox.list({ caller: agent }), []);
      }),
    ),
  );
});

describe("mail from T3 itself", () => {
  const stopped = {
    title: "Stopped at $100",
    body: "The thread used what it had.",
    kind: "today",
    questions: [],
    actions: [{ id: "go-on:125", label: "Let it go on, to $125" }],
  } as const;
  const { threadId } = agent;
  const stop = { threadId, key: "budget-1:stop:1" };

  it.effect(
    "is one mail a key, T3's by its own machine's word, with the link's name beside it",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const { fromT3, store } = yield* laptop.start;
          const { id } = yield* fromT3.send({ ...stop, draft: stopped });
          const again = yield* fromT3.send({
            ...stop,
            draft: { ...stopped, title: "Later words" },
          });
          assert.strictEqual(again.id, id);
          const others = yield* Effect.all([
            fromT3.send({ ...stop, key: "budget-1:stop:2", draft: stopped }),
            fromT3.send({ ...stop, threadId: otherAgent.threadId, draft: stopped }),
          ]);
          assert.strictEqual(new Set([id, ...others.map((mail) => mail.id)]).size, 3);

          const { mails } = yield* snapshotWhere(desk.mailbox, (shown) => shown.mails.length === 3);
          const { claimed, arrivedOver } = mails.find((mail) => mail.id === id)!.origin;
          assert.deepInclude(claimed, {
            origin: "t3",
            thread: { threadId, title: "Paint the door" },
          });
          assert.isUndefined(claimed.model);
          assert.strictEqual(arrivedOver.via, "link");

          const sent = yield* findMailIn(store)(id);
          assert.deepInclude(sent, { origin: "t3", threadId, actions: stopped.actions });
        }),
      ),
  );

  it.effect("sends and withdraws a scheduled mail from T3 without a thread over a link", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { laptop } = yield* linkedMachines;
        const { store, fromT3, until } = yield* laptop.start;
        const ref = { threadId: null, key: stop.key };
        const draft = { ...stopped, deliverAt: at("11:00:00") };
        const { id } = yield* fromT3.send({ ...ref, draft });
        const other = yield* fromT3.send({ ...stop, draft });
        assert.notStrictEqual(other.id, id);
        const mail = yield* until(
          store.mail(id).pipe(store.read("test")),
          (row) => row?.deliveredAt != null,
        );
        assert.isNull(mail?.threadId);
        assert.strictEqual(mail?.envelope.from.origin, "t3");
        assert.isUndefined(mail?.envelope.from.thread);
        assert.sameDeepMembers([...(yield* fromT3.open)], [ref, stop]);
        yield* fromT3.withdraw(ref);
        assert.deepStrictEqual(yield* fromT3.open, [stop]);
      }),
    ),
  );

  it.effect("is out of reach for the thread's own agent", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { start } = yield* senderMachine();
        const { fromT3, outbox } = yield* start;
        const { id: mailId } = yield* fromT3.send({ ...stop, draft: stopped });
        assert.deepStrictEqual(yield* outbox.list({ caller: agent }), []);
        const refusals = yield* Effect.all([
          Effect.flip(outbox.read({ caller: agent, mailId })),
          Effect.flip(outbox.reply({ caller: agent, mailId, said: { body: "Mine now." } })),
          Effect.flip(outbox.withdraw({ caller: agent, mailId })),
        ]);
        assert.deepStrictEqual(
          refusals.map(({ _tag }) => _tag),
          ["MailNotFoundError", "MailNotFoundError", "MailNotFoundError"],
        );
        const own = yield* outbox.send({
          caller: agent,
          draft: stopped,
          clientRequestId: stop.key,
        });
        assert.notStrictEqual(own.id, mailId);
      }),
    ),
  );

  it.effect("is withdrawn while it waits for the user, and stays once they answered", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { start } = yield* senderMachine();
        const { fromT3, mailbox, until } = yield* start;
        const late = { threadId, key: "budget-1:late:1" };
        const over = { threadId, key: "budget-1:over:1" };
        const first = yield* fromT3.send({ ...stop, draft: stopped });
        const answered = yield* fromT3.send({ ...late, draft: { ...stopped, actions: [] } });
        yield* TestClock.adjust("1 second");
        yield* fromT3.send({ ...over, draft: { ...stopped, actions: [] } });
        assert.sameDeepMembers([...(yield* fromT3.open)], [stop, late, over]);

        yield* untilMailIs(mailbox, "open", answered.id);
        yield* mailbox.reply(says("answer", words("Fine."), 1, answered.id));
        yield* TestClock.adjust("10 seconds");
        yield* until(fromT3.open, (open) => open.length === 2);
        yield* fromT3.withdraw(stop);
        yield* fromT3.withdraw(stop);
        yield* fromT3.withdraw(late);
        yield* fromT3.withdraw({ threadId, key: "never sent" });

        assert.deepStrictEqual(yield* fromT3.open, [over]);
        const { mails } = yield* mailbox.closed({});
        assert.deepStrictEqual(
          mails.map(({ id, status }) => [id, status.state === "closed" && status.outcome]),
          [
            [first.id, "withdrawn"],
            [answered.id, "answered"],
          ],
        );
      }),
    ),
  );
});

describe("closing a chat with done over a link, offline, old mailbox, and outside client", () => {
  const chatReply = (id: string, text: string, to: typeof mailId) => ({
    surface: "web" as const,
    mails: [
      {
        mailId: to,
        messageId: messageIdOf(id),
        lastSeen: 1,
        reply: words(text),
        kind: { is: "chat", by: "user" } as MailReplyKind,
      },
    ] as const,
  });

  it.effect(
    "closes over a link, queues while unreachable and retries when back, and refuses against an older mailbox",
    () =>
      onTwoMachines(
        Effect.gen(function* () {
          const { desk, laptop } = yield* linkedMachines;
          const started = yield* laptop.start;
          const { outbox, until } = started;
          const { id } = yield* outbox.send({ caller: agent, draft: picksAColour });
          const ref = { caller: agent, mailId: id };
          yield* untilMailIs(desk.mailbox, "open", id);
          yield* desk.mailbox.reply(chatReply("go", "Go ahead and run it.", id));
          yield* TestClock.adjust("10 seconds");
          yield* until(outbox.read(ref), isState("answered"));

          laptop.wire.state = "old_mailbox";
          const tooOld = yield* outbox.done(ref).pipe(Effect.flip);
          assert.strictEqual(tooOld._tag, "MailDoneRefusedError");
          assert.include(tooOld.message, "newer T3 Code");
          assert.strictEqual((yield* desk.mailbox.get({ mailId: id })).status.state, "open");
          const { environmentId: deskId } = yield* Ref.get(desk.peer.descriptor);
          assert.deepStrictEqual(
            yield* started.store.pendingDone(deskId).pipe(started.store.read("test")),
            [],
          );

          laptop.wire.state = "down";
          const queued = yield* outbox.done(ref);
          assert.deepStrictEqual(queued.status, { state: "queued", stuck: "unreachable" });
          assert.strictEqual((yield* desk.mailbox.get({ mailId: id })).status.state, "open");
          assert.strictEqual(
            (yield* started.store.stuck.pipe(started.store.read("test"))).length,
            1,
          );

          laptop.wire.state = "up";
          yield* TestClock.adjust("5 seconds");
          yield* snapshotWhere(desk.mailbox, ({ mails }) => !mails.some((mail) => mail.id === id));
          const closed = yield* desk.mailbox.get({ mailId: id });
          if (closed.status.state !== "closed") assert.fail("expected closed mail");
          assert.strictEqual(closed.status.outcome, "answered");
          assert.strictEqual(closed.status.closedBy, "agent");
          assert.include(laptop.wire.calls, `POST ${PEER_LINK_MAIL_DONE_ROUTE}`);

          const again = yield* outbox.done(ref);
          assert.deepStrictEqual(again.status, { state: "answered" });
        }),
      ),
  );

  it.effect("requires an outside client to read the user's message before closing with done", () =>
    onTwoMachines(
      Effect.gen(function* () {
        const { desk, laptop } = yield* linkedMachines;
        const { outbox, until } = yield* laptop.start;
        const outside = {
          origin: "external" as const,
          sessionId: AuthSessionId.make("session-outside"),
          client: "Outside agent",
        };
        const { id } = yield* outbox.send({ caller: outside, draft: picksAColour });
        const ref = { caller: outside, mailId: id };
        yield* untilMailIs(desk.mailbox, "open", id);
        yield* desk.mailbox.reply(chatReply("outside-go", "Thanks, noted.", id));
        yield* TestClock.adjust("10 seconds");
        yield* until(outbox.list({ caller: outside }), (list) =>
          list.some((mail) => mail.id === id && mail.status.state === "answered"),
        );

        const unread = yield* outbox.done(ref).pipe(Effect.flip);
        assert.strictEqual(unread._tag, "MailDoneRefusedError");
        assert.include(unread.message, "Read it first");
        assert.strictEqual((yield* desk.mailbox.get({ mailId: id })).status.state, "open");

        yield* outbox.read(ref);
        const closed = yield* outbox.done(ref);
        assert.deepStrictEqual(closed.status, { state: "answered" });
        const detail = yield* desk.mailbox.get({ mailId: id });
        if (detail.status.state !== "closed") assert.fail("expected closed mail");
        assert.strictEqual(detail.status.closedBy, "agent");
      }),
    ),
  );
});
