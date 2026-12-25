#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { MailId, MailMessageId, type MailReply } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";

import { GateError, type Machine, makeMachine, until } from "./machine.ts";

const decodePairingCode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const check = (what: string, holds: boolean, seen?: unknown) =>
  holds
    ? Console.log(`  ok  ${what}`)
    : new GateError({ message: `${what} (saw ${JSON.stringify(seen)})` });

const link = Effect.fn("mailboxGate.link")(function* (from: Machine, to: Machine) {
  const issued = yield* to.cli(["auth", "pairing", "create", "--json"]);
  const { credential } = yield* decodePairingCode(issued);
  yield* from.cli(["environment", "link", to.origin, "--pairing-code", credential]);
});

const mails = (desk: Machine) =>
  Effect.scoped(
    Effect.gen(function* () {
      const rpc = yield* desk.client;
      const snapshot = yield* rpc["mailbox.subscribe"]({}).pipe(Stream.runHead);
      return Option.getOrThrow(snapshot);
    }),
  );

const arrived = (desk: Machine, title: string) =>
  until(
    `"${title}" is in the mailbox`,
    mails(desk).pipe(Effect.map((all) => all.mails.find((mail) => mail.title === title) ?? null)),
  );

const read = (desk: Machine, mailId: MailId) =>
  Effect.scoped(Effect.flatMap(desk.client, (rpc) => rpc["mailbox.get"]({ mailId })));

const answer = Effect.fn("mailboxGate.answer")(function* (
  desk: Machine,
  mailId: MailId,
  reply: Partial<MailReply>,
) {
  const messageId = MailMessageId.make(yield* (yield* SecureRandom.SecureRandom).uuidV4());
  const { messages } = yield* read(desk, mailId);
  yield* Effect.scoped(
    Effect.flatMap(desk.client, (rpc) =>
      rpc["mailbox.reply"]({
        surface: "web",
        mails: [
          {
            mailId,
            messageId,
            lastSeen: messages.at(-1)?.seq ?? 0,
            reply: { text: "", answers: {}, comments: [], files: [], ...reply },
          },
        ],
      }),
    ),
  );
  return messageId;
});

const inThread = (laptop: Machine, messageId: MailMessageId) =>
  laptop.database(
    (sql) => sql<{ readonly thread_id: string; readonly run_id: string | null }>`
      SELECT thread_id, run_id FROM orchestration_v2_projection_messages
      WHERE message_id = ${`mail-reply:${messageId}`}
    `,
  );

const promptsSaying = (machine: Machine, words: string) =>
  machine.prompts.pipe(Effect.map((all) => all.filter(({ prompt }) => prompt.includes(words))));

const firstMail = Effect.fn("mailboxGate.firstMail")(function* (desk: Machine, laptop: Machine) {
  yield* Console.log("A mail from a thread, its answer, and the turn it starts");
  const threadId = yield* laptop.startThread("Ships the parser", [
    {
      tool: "t3_mail_send",
      arguments: {
        title: "Ship the parser?",
        body: "It passes on all 803 documents.",
        kind: "decision",
        questions: [
          {
            id: "ship",
            header: "Ship",
            question: "Ship it now?",
            options: [
              { label: "Yes", description: "Goes out tonight." },
              { label: "No", description: "Waits for Monday." },
            ],
          },
        ],
        clientRequestId: "gate-first",
      },
    },
  ]);
  const mail = yield* arrived(desk, "Ship the parser?");
  const detail = yield* read(desk, mail.id);
  yield* check(
    "the machine shown is the link's name, and the thread is the one that sent it",
    detail.origin.arrivedOver.via === "link" && detail.origin.claimed.thread?.threadId === threadId,
    detail.origin,
  );
  const messageId = yield* answer(desk, mail.id, {
    text: "Go ahead, and tell me the count.",
    answers: { ship: { picked: ["Yes"] } },
  });
  const [message] = yield* until(
    "the answer is in the thread",
    inThread(laptop, messageId).pipe(Effect.map((rows) => (rows.length > 0 ? rows : null))),
  );
  yield* check("it went to that thread", message?.thread_id === threadId, message);
  const prompts = yield* until(
    "a turn starts with the answer",
    promptsSaying(laptop, "Go ahead, and tell me the count.").pipe(
      Effect.map((found) => (found.length > 0 ? found : null)),
    ),
  );
  yield* check("one turn, once", prompts.length === 1, prompts.length);
});

const gate = Effect.fn("mailboxGate.gate")(function* (flags: {
  readonly directory: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkout = yield* path.fromFileUrl(new URL("../..", import.meta.url));
  const parent = Option.getOrElse(flags.directory, () => path.join(checkout, ".t3/mailbox-gate"));
  yield* fs.makeDirectory(parent, { recursive: true });
  const directory = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: "run-" });
  const [desk, laptop] = yield* Effect.all(
    [
      makeMachine({ name: "desk", checkout, directory }),
      makeMachine({ name: "laptop", checkout, directory }),
    ],
    { concurrency: "unbounded" },
  );
  yield* link(laptop, desk);
  yield* laptop.updateSettings({ mailbox: { environmentId: desk.environmentId } });
  yield* Console.log(`linked ${laptop.name} to ${desk.name}, whose mailbox takes its mail`);
  yield* firstMail(desk, laptop).pipe(
    Effect.tapError(() =>
      Effect.gen(function* () {
        for (const machine of [desk, laptop]) {
          yield* Console.error(`--- ${machine.name}\n${(yield* machine.log).slice(-2_500)}`);
        }
        yield* Console.error(
          (yield* laptop.prompts).map(({ prompt }) => prompt.slice(-1_500)).join("\n---\n"),
        );
      }),
    ),
  );
  yield* Console.log("the gate holds");
});

const mailboxGate = Command.make("mailbox-gate", {
  directory: Flag.String("directory").pipe(
    Flag.withDescription("Where the throwaway homes go. They hold gigabytes: never a tmpfs."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Sends mail between two linked servers, stopping each on the way."),
  Command.withHandler((flags) => Effect.scoped(gate(flags))),
);

Command.run(mailboxGate, { version: "0.0.0" }).pipe(
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeHttpClient.layerUndici,
      NodeSocket.layerWebSocketConstructor,
      NodeCrypto.layer,
    ),
  ),
  NodeRuntime.runMain,
);
