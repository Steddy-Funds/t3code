import { NodeHttpServer } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { linkTo } from "../peer/PeerLinks.testkit.ts";
import { agent, linkedMachines, senderMachine, serveMailbox } from "./LinkedMachines.testkit.ts";
import { colour, says, setTime, snapshotWhere, untilMailIs, words } from "./Mailbox.testkit.ts";
import type { SentMailState } from "./MailOutbox.ts";

const picksAColour = {
  title: "Pick a colour",
  body: "It is for the door.",
  kind: "today",
  questions: [colour],
} as const;
const blue = words("", { answers: { colour: { picked: ["Blue"] } } });
const isState = (state: SentMailState["state"]) => (sent: { readonly status: SentMailState }) =>
  sent.status.state === state;
const saidIn = (messages: ReadonlyArray<{ readonly by: string; readonly seq: number | null }>) =>
  messages.map(({ by, seq }) => `${seq} ${by}`);

const onTwoMachines = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.andThen(setTime("10:00:00"), body)).pipe(
    Effect.provide(NodeHttpServer.layerTest),
  );

describe("mail over a link", () => {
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
        const laptop = yield* senderMachine((yield* Ref.get(peer.descriptor)).environmentId);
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
