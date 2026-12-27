import {
  CommandId,
  MailId,
  MailMessageId,
  type MailReply,
  type MailReplyInput,
  mailCombinedAnswers,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { GateError, type Machine, until } from "./machine.ts";

export interface Pair {
  readonly desk: Machine;
  readonly laptop: Machine;
}

export const check = (what: string, holds: boolean, seen?: unknown) =>
  holds
    ? Console.log(`  ok  ${what}`)
    : new GateError({ message: `${what} (saw ${JSON.stringify(seen)})` });

const decodePairingCode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

export const link = Effect.fn("mailboxGate.link")(function* (from: Machine, to: Machine) {
  const issued = yield* to.cli(["auth", "pairing", "create", "--json"]);
  const { credential } = yield* decodePairingCode(issued);
  yield* from.cli(["environment", "link", to.origin, "--pairing-code", credential]);
});

const newId = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

export const toolAnswer = <S extends Schema.Top>(
  machine: Machine,
  as: string,
  schema: S,
  within?: Duration.Input,
) =>
  until(
    `the tool answers "${as}"`,
    machine.answers.pipe(Effect.map((all) => all.find((each) => each.as === as) ?? null)),
    within,
  ).pipe(
    Effect.flatMap(({ answer }) =>
      Schema.decodeUnknownEffect(schema)(answer).pipe(
        Effect.mapError(
          (cause) =>
            new GateError({ message: `"${as}" answered ${JSON.stringify(answer)}`, cause }),
        ),
      ),
    ),
  );

export const saysInThread = Effect.fn("mailboxGate.saysInThread")(function* (
  machine: Machine,
  threadId: string,
  text: string,
) {
  const messageId = MessageId.make(yield* newId);
  yield* Effect.scoped(
    Effect.flatMap(machine.client, (rpc) =>
      rpc["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        commandId: CommandId.make(`command:${messageId}`),
        threadId: ThreadId.make(threadId),
        messageId,
        text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "queue_after_active" },
      }),
    ),
  );
  return messageId;
});

export const callFrom = Effect.fn("mailboxGate.callFrom")(function* <S extends Schema.Top>(
  machine: Machine,
  threadId: string,
  tool: string,
  parameters: Record<string, unknown>,
  schema: S,
) {
  const as = `${tool} ${yield* newId}`;
  yield* saysInThread(machine, threadId, machine.said([{ tool, arguments: parameters, as }]));
  return yield* toolAnswer(machine, as, schema);
});

export const SentMail = Schema.Struct({
  mail: Schema.Struct({
    mailId: MailId,
    status: Schema.Struct({
      state: Schema.String,
      atMailbox: Schema.optionalKey(Schema.Boolean),
      deliverAt: Schema.optionalKey(Schema.String),
    }),
  }),
});

export const Screened = Schema.Struct({ next: Schema.String });

export const NotOffered = Schema.Struct({ message: Schema.String });

export const Refused = Schema.Tuple([Schema.Struct({ text: Schema.String })]);

export const sendFromThread = Effect.fn("mailboxGate.sendFromThread")(function* (
  machine: Machine,
  mail: { readonly title: string } & Record<string, unknown>,
  threadTitle: string = mail.title,
) {
  const as = `send ${yield* newId}`;
  const threadId = yield* machine.startThread(threadTitle, [
    { tool: "t3_mail_send", arguments: { ...mail, clientRequestId: as }, as },
  ]);
  const { mail: sent } = yield* toolAnswer(machine, as, SentMail);
  return { threadId, sent };
});

const threadNow = (machine: Machine, threadId: string) =>
  Effect.scoped(
    Effect.flatMap(machine.client, (rpc) =>
      rpc["orchestration.getThreadProjection"]({
        threadId: ThreadId.make(threadId),
        fields: ["runs"],
      }),
    ),
  );

export const isSettled = (machine: Machine, threadId: string) =>
  threadNow(machine, threadId).pipe(Effect.map(({ thread }) => thread.settledAt !== null));

export const settleThread = Effect.fn("mailboxGate.settleThread")(function* (
  machine: Machine,
  threadId: string,
) {
  const underWay = new Set<string>(ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES);
  yield* until(
    "the thread's turn is over",
    threadNow(machine, threadId).pipe(
      Effect.map(({ runs }) =>
        runs.length > 0 && runs.every(({ status }) => !underWay.has(status)) ? true : null,
      ),
    ),
  );
  const commandId = CommandId.make(yield* newId);
  yield* Effect.scoped(
    Effect.flatMap(machine.client, (rpc) =>
      rpc["orchestration.dispatchCommand"]({
        type: "thread.settle",
        commandId,
        threadId: ThreadId.make(threadId),
      }),
    ),
  );
  yield* check("the thread that sent the mail is settled", yield* isSettled(machine, threadId));
});

const ScheduledTask = Schema.Struct({ scheduledTaskId: ScheduledTaskId });
const StartedTask = Schema.Struct({ threadId: Schema.NullOr(ThreadId) });

export const sendFromScheduledRun = Effect.fn("mailboxGate.sendFromScheduledRun")(function* (
  machine: Machine,
  mail: { readonly title: string } & Record<string, unknown>,
) {
  const as = `send ${yield* newId}`;
  const planner = yield* machine.startThread("Plans the night run", []);
  const { scheduledTaskId } = yield* callFrom(
    machine,
    planner,
    "schedule_task",
    {
      title: "Night run",
      prompt: machine.said([
        { tool: "t3_mail_send", arguments: { ...mail, clientRequestId: as }, as },
      ]),
      schedule: { type: "interval", everyMs: 86_400_000 },
      bindToCurrentThread: false,
    },
    ScheduledTask,
  );
  const { threadId } = yield* callFrom(
    machine,
    planner,
    "run_scheduled_task_now",
    { taskId: scheduledTaskId },
    StartedTask,
  );
  const { mail: sent } = yield* toolAnswer(machine, as, SentMail, Duration.seconds(90));
  return { threadId, sent };
});

export const queue = (desk: Machine) =>
  Effect.scoped(
    Effect.gen(function* () {
      const rpc = yield* desk.client;
      const snapshot = yield* rpc["mailbox.subscribe"]({}).pipe(Stream.runHead);
      return Option.getOrThrow(snapshot).mails;
    }),
  );

export const inQueue = (desk: Machine, title: string, within?: Duration.Input) =>
  until(
    `"${title}" is in the mailbox`,
    queue(desk).pipe(
      Effect.map(
        (mails) =>
          mails.find((mail) => mail.title === title && mail.status.state === "open") ?? null,
      ),
    ),
    within,
  );

export const read = (desk: Machine, mailId: MailId) =>
  Effect.scoped(Effect.flatMap(desk.client, (rpc) => rpc["mailbox.get"]({ mailId })));

type Said = Partial<MailReply>;

const replyFor = Effect.fnUntraced(function* (desk: Machine, mailId: MailId, said: Said) {
  const { messages } = yield* read(desk, mailId);
  return {
    mailId,
    messageId: MailMessageId.make(yield* newId),
    lastSeen: messages.at(-1)?.seq ?? 1,
    reply: { text: "", answers: {}, comments: [], files: [], ...said },
  };
});

const submit = (desk: Machine, mails: MailReplyInput["mails"]) =>
  Effect.scoped(
    Effect.flatMap(desk.client, (rpc) => rpc["mailbox.reply"]({ surface: "web", mails })),
  );

export const reply = Effect.fn("mailboxGate.reply")(function* (
  desk: Machine,
  mailId: MailId,
  said: Said,
) {
  const mail = yield* replyFor(desk, mailId, said);
  yield* submit(desk, [mail]);
  return mail.messageId;
});

export const replyToBundle = Effect.fn("mailboxGate.replyToBundle")(function* (
  desk: Machine,
  first: readonly [MailId, Said],
  second: readonly [MailId, Said],
) {
  const mails = [yield* replyFor(desk, ...first), yield* replyFor(desk, ...second)] as const;
  yield* submit(desk, mails);
  return [mails[0].messageId, mails[1].messageId] as const;
});

export const answerAll = Effect.fn("mailboxGate.answerAll")(function* (
  desk: Machine,
  mailId: MailId,
  text: string,
) {
  const { combined } = yield* read(desk, mailId);
  const [all] = combined;
  if (all === undefined) return yield* new GateError({ message: "no combined answer came along" });
  return yield* reply(desk, mailId, { text, answers: mailCombinedAnswers(all) });
});

export const untilUndoIsOver = (desk: Machine, mailId: MailId) =>
  until(
    "the answer can't be taken back any more",
    read(desk, mailId).pipe(Effect.map(({ status }) => (status.state === "closed" ? true : null))),
  );

export const inThread = (machine: Machine, messageId: string) =>
  machine.database(
    (sql) => sql<{ readonly thread_id: string; readonly run_id: string | null }>`
      SELECT thread_id, run_id FROM orchestration_v2_projection_messages
      WHERE message_id = ${`mail-reply:${messageId}`}
    `,
  );

export const remindersIn = (machine: Machine, threadId: string) =>
  machine.database(
    (sql) => sql<{ readonly text: string }>`
      SELECT json_extract(payload_json, '$.text') AS "text"
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND message_id LIKE 'mail-reminder:%'
    `,
  );

export const reachesThreadOnce = Effect.fn("mailboxGate.reachesThreadOnce")(function* (
  { desk, laptop }: Pair,
  expected: {
    readonly on?: Machine;
    readonly mailId: MailId;
    readonly messageId: MailMessageId;
    readonly threadId: string | null;
    readonly saying: string;
  },
) {
  const { mailId, messageId, threadId, saying, on: sender = laptop } = expected;
  yield* until(
    "the mailbox hears that the thread has the answer",
    read(desk, mailId).pipe(
      Effect.map(({ messages }) => {
        const said = messages.find(({ id }) => id === messageId);
        return said?.by === "user" && said.delivery.reached === "thread" ? said : null;
      }),
    ),
    Duration.seconds(60),
  );
  const rows = yield* inThread(sender, messageId);
  yield* check(
    "the answer is once in the thread that sent the mail",
    rows.length === 1 && rows[0]?.thread_id === threadId,
    { rows, threadId },
  );
  const prompts = yield* until(
    "a turn starts with the answer",
    sender.prompts.pipe(
      Effect.map((all) => all.filter(({ prompt }) => prompt.includes(saying))),
      Effect.map((found) => (found.length > 0 ? found : null)),
    ),
  );
  yield* check("it starts one turn", prompts.length === 1, prompts);
  return prompts[0]?.prompt ?? "";
});
