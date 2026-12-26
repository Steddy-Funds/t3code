import { type MailFileHash, type MailId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientRequest } from "effect/http";

import { GateError, type Machine, until } from "./machine.ts";
import {
  answerAll,
  callFrom,
  check,
  inQueue,
  inThread,
  isSettled,
  NotOffered,
  type Pair,
  queue,
  reachesThreadOnce,
  read,
  Refused,
  remindersIn,
  reply,
  replyToBundle,
  saysInThread,
  Screened,
  sendFromScheduledRun,
  sendFromThread,
  SentMail,
  settleThread,
  untilUndoIsOver,
} from "./mail.ts";
import { drawPictures, oneQuestion, threePicks, twoQuestions, yesOrNo } from "./waitingMails.ts";

const MEBIBYTE = 1024 ** 2;
const BIG_FILE_BYTES = 2 * 1024 ** 3 + 96 * MEBIBYTE;
const BIG_FILE_MARK = "the end of a file over two gigabytes";
const MOST_EXTRA_MEMORY_MIB = 700;

const writeBigFile = Effect.fn("mailboxGate.writeBigFile")(function* (machine: Machine) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recording = path.join(machine.project, "recording.bin");
  const file = yield* fs.open(recording, { flag: "w" });
  yield* file.truncate(BIG_FILE_BYTES - BIG_FILE_MARK.length);
  yield* file.seek(BigInt(BIG_FILE_BYTES - BIG_FILE_MARK.length), "start");
  yield* file.writeAll(new TextEncoder().encode(BIG_FILE_MARK));
  return { path: recording, caption: "The whole run, recorded" };
}, Effect.scoped);

const partOfBigFile = Effect.fn("mailboxGate.partOfBigFile")(function* (desk: Machine) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(desk.stateDir, "mailbox/files");
  const parts = (yield* fs.readDirectory(folder)).filter((name) => name.endsWith(".part"));
  const sizes = yield* Effect.forEach(parts, (name) =>
    fs.stat(path.join(folder, name)).pipe(Effect.map(({ size }) => Number(size))),
  );
  return Math.max(0, ...sizes);
});

const endOfFile = Effect.fn("mailboxGate.endOfFile")(function* (
  desk: Machine,
  mailId: MailId,
  sha256: MailFileHash,
) {
  const http = yield* HttpClient.HttpClient;
  const { relativeUrl } = yield* Effect.scoped(
    Effect.flatMap(desk.client, (rpc) =>
      rpc["assets.createUrl"]({ resource: { _tag: "mail-file", mailId, sha256 } }),
    ),
  );
  const from = BIG_FILE_BYTES - BIG_FILE_MARK.length;
  const response = yield* http.execute(
    HttpClientRequest.get(`${desk.origin}${relativeUrl}`).pipe(
      HttpClientRequest.setHeader("range", `bytes=${from}-`),
    ),
  );
  return { status: response.status, text: yield* response.text };
});

const scheduledRun = Effect.fn("mailboxGate.scheduledRun")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const pictures = yield* drawPictures(laptop);
  const recording = yield* writeBigFile(laptop);
  const laptopMemory = yield* laptop.memory;
  const title = "Two yes or no before tonight";
  const { threadId, sent } = yield* sendFromScheduledRun(laptop, {
    title,
    body: "The pictures show today's button beside A and B. The recording is the whole run.",
    kind: "decision",
    ...twoQuestions,
    files: [...pictures, recording],
  });
  const mail = yield* inQueue(desk, title);
  const stoppedAt = yield* until(
    "the big file is on its way",
    partOfBigFile(desk).pipe(Effect.map((size) => (size > 0 ? size : null))),
  );
  yield* desk.stop;
  yield* check("the mailbox stopped in the middle of the file", stoppedAt < BIG_FILE_BYTES);
  yield* desk.start;
  const deskMemory = yield* desk.memory;
  yield* check(
    "the part that was there is kept",
    (yield* partOfBigFile(desk)) >= stoppedAt,
    stoppedAt,
  );
  const detail = yield* until(
    "every file is there, with the hash it was sent with",
    read(desk, mail.id).pipe(
      Effect.map((found) =>
        found.messages[0].by === "agent" &&
        found.messages[0].files.length === 4 &&
        found.messages[0].files.every(({ state }) => state === "here")
          ? found
          : null,
      ),
    ),
    Duration.seconds(120),
  );
  for (const [name, { before, peak }] of [
    [laptop.name, laptopMemory],
    [desk.name, deskMemory],
  ] as const) {
    const extra = (yield* peak) - before;
    yield* check(
      `the file cost ${name} ${extra} MiB of memory`,
      extra < MOST_EXTRA_MEMORY_MIB,
      extra,
    );
  }
  const files = detail.messages[0].by === "agent" ? detail.messages[0].files : [];
  yield* check(
    "the pictures kept their captions",
    files.map(({ caption }) => caption).join() ===
      [...pictures, recording].map(({ caption }) => caption).join(),
    files,
  );
  const recorded = files.find(({ bytes }) => bytes === BIG_FILE_BYTES);
  if (recorded === undefined) return yield* new GateError({ message: "the recording is missing" });
  const end = yield* endOfFile(desk, mail.id, recorded.sha256);
  yield* check(
    "the web app can ask for the last bytes alone",
    end.status === 206 && end.text === BIG_FILE_MARK,
    end,
  );
  yield* check(
    "the machine shown is the link's name, and the sender is the scheduled run's thread",
    detail.origin.arrivedOver.via === "link" &&
      detail.origin.claimed.thread?.threadId === threadId &&
      sent.mailId === mail.id,
    detail.origin,
  );

  yield* laptop.stop;
  const saying = "Go ahead, and tell me the count.";
  const messageId = yield* answerAll(desk, mail.id, saying);
  yield* untilUndoIsOver(desk, mail.id);
  yield* laptop.start;
  const prompt = yield* reachesThreadOnce(pair, { mailId: mail.id, messageId, threadId, saying });
  yield* check(
    "both answers are in it",
    prompt.includes("Does v1.11.1 go to staging?") &&
      prompt.includes("Does the backfill run after it?"),
    prompt,
  );
});

const mailboxOff = Effect.fn("mailboxGate.mailboxOff")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  yield* desk.stop;
  const title = "Sent while the mailbox was off";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "It waits on this machine.",
    kind: "decision",
    ...oneQuestion,
  });
  yield* check("the tool says it waits", sent.status.state === "queued", sent);
  yield* laptop.stop;
  yield* laptop.start;
  yield* desk.start;
  const mail = yield* inQueue(desk, title, Duration.seconds(90));
  const same = (yield* queue(desk)).filter((each) => each.title === title);
  yield* check("it is in the mailbox once", same.length === 1 && mail.id === sent.mailId, same);
  const saying = "Yes, from the desk that was off.";
  const messageId = yield* reply(desk, mail.id, {
    text: saying,
    answers: { Release: { picked: ["Yes"] } },
  });
  yield* reachesThreadOnce(pair, { mailId: mail.id, messageId, threadId, saying });
});

const killedAfterDispatch = Effect.fn("mailboxGate.killedAfterDispatch")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const title = "Killed right after the dispatch";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "The answer is in the thread, and nothing says so yet.",
    kind: "decision",
    ...oneQuestion,
  });
  yield* inQueue(desk, title);
  const saying = "No, and say why it was late.";
  const messageId = yield* reply(desk, sent.mailId, {
    text: saying,
    answers: { Release: { picked: ["No"] } },
  });
  yield* until(
    "the answer is dispatched",
    inThread(laptop, messageId).pipe(Effect.map((rows) => (rows.length > 0 ? rows : null))),
  );
  yield* laptop.kill;
  yield* laptop.database(
    (sql) => sql`
      UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL
      WHERE message_id = ${messageId}
    `,
    { readonly: false },
  );
  yield* laptop.start;
  yield* until(
    "the outbox finds the answer in the thread",
    laptop
      .database(
        (sql) => sql`
          SELECT message_id FROM mailbox_outbox_message
          WHERE message_id = ${messageId} AND arrival_json IS NOT NULL
        `,
      )
      .pipe(Effect.map((rows) => (rows.length > 0 ? rows : null))),
  );
  yield* reachesThreadOnce(pair, { mailId: sent.mailId, messageId, threadId, saying });
});

const writtenBack = Effect.fn("mailboxGate.writtenBack")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const title = "The agent has one more question";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "One question now.",
    kind: "decision",
    ...oneQuestion,
  });
  const { mailId } = sent;
  yield* inQueue(desk, title);
  const asked = "Which count do you need?";
  const writesBack = laptop.said([
    {
      tool: "t3_mail",
      arguments: {
        action: "reply",
        mailId,
        body: "The count of the failed ones: 12.",
        questions: [yesOrNo("Retry", "Do they run again?")],
      },
    },
  ]);
  const firstId = yield* reply(desk, mailId, { text: `${asked}\n${writesBack}`, answers: {} });
  yield* check(
    "answered, it no longer waits for the user",
    !(yield* queue(desk)).some(({ id, status }) => id === mailId && status.state === "open"),
  );
  yield* reachesThreadOnce(pair, { mailId, messageId: firstId, threadId, saying: asked });
  yield* inQueue(desk, title);
  const back = (yield* queue(desk)).filter((mail) => mail.id === mailId);
  yield* check("the agent's message brings it back once", back.length === 1, back);
  yield* laptop.stop;
  const saying = "Yes, all twelve of them.";
  const messageId = yield* reply(desk, mailId, {
    text: saying,
    answers: { Retry: { picked: ["Yes"] } },
  });
  yield* untilUndoIsOver(desk, mailId);
  yield* laptop.start;
  yield* reachesThreadOnce(pair, { mailId, messageId, threadId, saying });
  const { messages } = yield* until(
    "what the agent says only in its thread is in the mail",
    read(desk, mailId).pipe(
      Effect.map((mail) => (mail.messages.at(-1)?.by === "agent" ? mail : null)),
    ),
  );
  yield* check(
    "the conversation has every message once, in order",
    messages.map(({ by }) => by).join() === "agent,user,agent,user,agent",
    messages,
  );
});

const reminded = Effect.fn("mailboxGate.reminded")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const title = "The agent answers in the wrong place";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "The tests are red.",
    kind: "decision",
    ...oneQuestion,
  });
  const { mailId } = sent;
  yield* inQueue(desk, title);
  const asked = "How many of them failed?";
  const answer = "Twelve of them.";
  const handsOn = laptop.said([
    { tool: "delegate_task", arguments: { task: "Count the red tests.", title: "Red tests" } },
  ]);
  const answers = laptop.saidOnceReminded([
    { tool: "t3_mail", arguments: { action: "reply", mailId, body: answer } },
  ]);
  yield* reply(desk, mailId, { text: [asked, handsOn, answers].join("\n"), answers: {} });
  const { messages } = yield* until(
    "the agent answers in the mail",
    read(desk, mailId).pipe(
      Effect.map((mail) => (mail.messages.at(-1)?.by === "agent" ? mail : null)),
    ),
    Duration.seconds(90),
  );
  const written = messages.flatMap((said) => (said.by === "agent" ? [said.body] : []));
  yield* check(
    "the mail has its answer, and nothing the agent said only in its thread",
    messages.length === 3 && written.length === 2 && written[1] === answer,
    messages,
  );
  const inTheThread = yield* laptop.prompts;
  yield* check(
    "the reminder came last, after the work that the turn handed on",
    inTheThread.length >= 4 &&
      inTheThread.findIndex(({ prompt }) => prompt.includes("a reminder from T3 Code")) ===
        inTheThread.length - 1,
    inTheThread,
  );
  const isFollowed = laptop.database(
    (sql) => sql`SELECT 1 FROM mailbox_outbox_turn WHERE mail_id = ${mailId}`,
  );
  yield* until(
    "nothing is awaited of the thread any more",
    isFollowed.pipe(Effect.map((rows) => (rows.length === 0 ? true : null))),
  );
  yield* laptop.stop;
  yield* laptop.start;
  yield* settleThread(laptop, threadId);
  const reminders = yield* remindersIn(laptop, threadId);
  yield* check(
    "it was reminded once, also after a restart, and with the user's words",
    reminders.length === 1 && reminders[0]!.text.includes(`  > ${asked}`),
    reminders,
  );
});

const forLater = Effect.fn("mailboxGate.forLater")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const title = "For later this morning";
  const now = yield* DateTime.now;
  const due = DateTime.add(now, { seconds: 45 });
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "It shows up at its time.",
    kind: "reminder",
    deliverAt: DateTime.formatIso(due),
    ...oneQuestion,
  });
  yield* check("the tool says it is scheduled", sent.status.state === "scheduled", sent);
  yield* until(
    "the mailbox has it",
    callFrom(laptop, threadId, "t3_mail", { action: "read", mailId: sent.mailId }, SentMail).pipe(
      Effect.map(({ mail }) => (mail.status.atMailbox === true ? mail : null)),
    ),
  );
  yield* laptop.stop;
  yield* desk.stop;
  yield* desk.start;
  const isShown = queue(desk).pipe(
    Effect.map((mails) => mails.some((mail) => mail.title === title)),
  );
  const early = yield* isShown;
  yield* check(
    "both restarted before its time, and it isn't shown",
    !early && (yield* Clock.currentTimeMillis) < DateTime.toEpochMillis(due),
    { early },
  );
  yield* inQueue(desk, title, Duration.seconds(60));
  yield* check(
    "it shows up at its time, not before, with the sender off",
    (yield* Clock.currentTimeMillis) >= DateTime.toEpochMillis(due),
  );
  const dueEvents = yield* desk.database(
    (sql) => sql`
      SELECT event_id FROM mailbox_event WHERE mail_id = ${sent.mailId} AND type = 'due'
    `,
  );
  yield* check("it came due once", dueEvents.length === 1, dueEvents);
  yield* laptop.start;
});

const whoSentIt = Effect.fn("mailboxGate.whoSentIt")(function* ({ desk, laptop }: Pair) {
  const title = "May I spend this?";
  const risk = "Without it the eval stops at half.";
  const amount = "$12.40";
  const { sent } = yield* sendFromThread(laptop, {
    title,
    body: "A paid run over the last 400 documents.",
    kind: "money",
    risk,
    amount,
    ...oneQuestion,
  });
  yield* inQueue(desk, title);
  const detail = yield* read(desk, sent.mailId);
  yield* check(
    "what is at risk and the amount come along",
    detail.risk === risk && detail.amount === amount,
    detail,
  );
  const stranger = yield* laptop.startThread("Another thread", []);
  const readingFrom = (mailId: string) =>
    callFrom(laptop, stranger, "t3_mail", { action: "read", mailId }, Refused).pipe(
      Effect.map(([refusal]) => refusal.text),
    );
  const theirs = yield* readingFrom(sent.mailId);
  const nobodys = yield* readingFrom("00000000-0000-4000-8000-000000000000");
  yield* check(
    "another thread's mail reads like one that was never sent",
    theirs.length > 0 && theirs === nobodys,
    { theirs, nobodys },
  );
});

const settledSender = Effect.fn("mailboxGate.settledSender")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const { threadId, sent } = yield* sendFromThread(laptop, threePicks);
  yield* inQueue(desk, threePicks.title);
  yield* settleThread(laptop, threadId);
  const saying = "Tell me when it is live.";
  const messageId = yield* reply(desk, sent.mailId, {
    text: saying,
    answers: {
      Order: { picked: ["Today"] },
      Alert: { picked: ["Only me"] },
      Contract: { picked: ["Leave it"] },
    },
  });
  const prompt = yield* reachesThreadOnce(pair, {
    mailId: sent.mailId,
    messageId,
    threadId,
    saying,
  });
  yield* check(
    "the turn has all three picks",
    ["Today", "Only me", "Leave it"].every((picked) => prompt.includes(picked)),
    prompt,
  );
  yield* check("the thread is no longer settled", !(yield* isSettled(laptop, threadId)));
});

const putOff = Effect.fn("mailboxGate.putOff")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const title = "The user puts this one off";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "It can wait a minute.",
    kind: "today",
    ...oneQuestion,
  });
  const { mailId } = sent;
  yield* inQueue(desk, title);
  const backAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 45 }));
  yield* Effect.scoped(
    Effect.flatMap(desk.client, (rpc) =>
      rpc["mailbox.delay"]({ mailIds: [mailId], until: backAt }),
    ),
  );
  yield* callFrom(
    laptop,
    threadId,
    "t3_mail",
    { action: "reply", mailId, body: "One more thing about it." },
    SentMail,
  );
  yield* until(
    "the agent's message joins the mail",
    read(desk, mailId).pipe(Effect.map(({ messages }) => (messages.length === 2 ? true : null))),
  );
  yield* desk.stop;
  yield* desk.start;
  const { status } = yield* read(desk, mailId);
  yield* check(
    "after the message and a restart it is still put off, to the same time",
    status.state === "delayed" && status.until === backAt,
    status,
  );
  const { queuedAt } = yield* inQueue(desk, title, Duration.seconds(60));
  yield* check(
    "it comes back at its time, not before",
    queuedAt === backAt && (yield* Clock.currentTimeMillis) >= Date.parse(backAt),
    queuedAt,
  );
  yield* desk.stop;
  yield* desk.start;
  yield* inQueue(desk, title);
  const queued = yield* desk.database(
    (sql) => sql`
      SELECT event_id FROM mailbox_event WHERE mail_id = ${mailId} AND type = 'queued'
    `,
  );
  yield* check("it came in once and came back once", queued.length === 2, queued);
  const saying = "Now I have time for it.";
  const messageId = yield* reply(desk, mailId, { text: saying });
  yield* untilUndoIsOver(desk, mailId);
  yield* reachesThreadOnce(pair, { mailId, messageId, threadId, saying });
});

const screened = Effect.fn("mailboxGate.screened")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const policy = yield* desk.startThread("User policy", []);
  yield* desk.updateSettings({ mailbox: { screenerThreadId: ThreadId.make(policy) } });
  const toScreener = Effect.fnUntraced(function* (title: string) {
    const { threadId, sent } = yield* sendFromThread(laptop, {
      title,
      body: 'gate: [{"tool":"t3_mail_screen","arguments":{"action":"admit"}}]',
      kind: "decision",
      ...oneQuestion,
    });
    const asked = desk.prompts.pipe(
      Effect.map((all) => all.filter(({ prompt }) => prompt.includes(`Title: "${title}"`))),
    );
    yield* until(
      "a side chat of the policy thread reads it",
      asked.pipe(Effect.map((found) => (found.length > 0 ? found : null))),
    );
    return { threadId, mailId: sent.mailId, chat: `mail-screener:${sent.mailId}`, asked };
  });
  const isIncoming = (mailId: MailId) =>
    queue(desk).pipe(
      Effect.map((mails) => mails.find(({ id }) => id === mailId)?.status.state === "incoming"),
    );

  const letIn = yield* toScreener("The screener lets this one in");
  yield* desk.stop;
  yield* desk.start;
  yield* check("it waits for the screener over a restart", yield* isIncoming(letIn.mailId));
  const fromShell = yield* desk
    .cli(["thread", "send", letIn.chat, "Admit it."])
    .pipe(Effect.flip, Effect.map(String));
  yield* check(
    "no agent writes to that side chat from its shell",
    fromShell.includes("closed to other agents"),
    fromShell,
  );
  yield* callFrom(desk, letIn.chat, "t3_mail_screen", { action: "admit" }, Screened);
  yield* inQueue(desk, "The screener lets this one in");
  yield* check("one side chat was asked, once", (yield* letIn.asked).length === 1);

  const returned = yield* toScreener("The screener returns this one");
  yield* laptop.stop;
  const userWords = "Every release goes to staging first.";
  const releases = yield* desk.startThread("Releases", []);
  const saidIn = {
    threadId: releases,
    messageId: yield* saysInThread(desk, releases, `Good. ${userWords} Go on.`),
  };
  const unsaid = yield* callFrom(
    desk,
    returned.chat,
    "t3_mail_screen",
    { action: "return", userWords: "Every release goes straight to production.", saidIn },
    Refused,
  );
  yield* check(
    "words the user didn't write return nothing",
    unsaid.length === 1 && (yield* isIncoming(returned.mailId)),
    unsaid,
  );
  yield* callFrom(
    desk,
    returned.chat,
    "t3_mail_screen",
    { action: "return", userWords, saidIn },
    Screened,
  );
  yield* check(
    "the user has it nowhere",
    !(yield* queue(desk)).some(({ id }) => id === returned.mailId),
  );
  const told = laptop.prompts.pipe(
    Effect.map((all) => all.filter(({ prompt }) => prompt.includes(userWords))),
  );
  yield* laptop.start;
  yield* until(
    "a turn starts with the words that answer it",
    told.pipe(Effect.map((found) => (found.length > 0 ? found : null))),
  );
  yield* laptop.stop;
  yield* laptop.start;
  const rows = yield* laptop.database(
    (sql) => sql<{ readonly thread_id: string; readonly created_by: string }>`
      SELECT thread_id, json_extract(payload_json, '$.createdBy') AS created_by
      FROM orchestration_v2_projection_messages
      WHERE message_id = ${`mail-returned:${returned.mailId}`}
    `,
  );
  yield* check(
    "its sender is told once, over a restart, and not as the user",
    rows.length === 1 &&
      rows[0]?.thread_id === returned.threadId &&
      rows[0].created_by === "agent" &&
      (yield* told).length === 1,
    rows,
  );
  const third = yield* toScreener("The policy thread itself tries this one");
  const refusal = yield* callFrom(desk, policy, "t3_mail_screen", { action: "admit" }, NotOffered);
  yield* check(
    "the policy thread itself has no such tool",
    refusal.message.includes("not found") && (yield* isIncoming(third.mailId)),
    refusal,
  );
  yield* desk.updateSettings({ mailbox: { screenerThreadId: null } });
});

const policyQuestion = Effect.fn("mailboxGate.policyQuestion")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const policy = yield* desk.startThread("User policy", []);
  yield* desk.updateSettings({ mailbox: { screenerThreadId: ThreadId.make(policy) } });
  const title = "The policy agent asks for a rule beside this one";
  const { threadId, sent } = yield* sendFromThread(laptop, {
    title,
    body: "Everything is green.",
    kind: "decision",
    ...oneQuestion,
  });
  const { mailId } = sent;
  yield* until(
    "a side chat of the policy thread reads it",
    desk.prompts.pipe(
      Effect.map((all) => all.find(({ prompt }) => prompt.includes(`Title: "${title}"`)) ?? null),
    ),
  );
  const rule = "May every green release go out without a mail?";
  yield* callFrom(
    desk,
    `mail-screener:${mailId}`,
    "t3_mail_screen",
    {
      action: "admit",
      question: {
        header: "Releases",
        question: rule,
        options: [{ label: "Always" }, { label: "Never" }],
      },
    },
    Screened,
  );
  yield* inQueue(desk, title);
  const { messages } = yield* read(desk, mailId);
  const asked = messages
    .flatMap((message) => (message.by === "agent" ? (message.questions ?? []) : []))
    .find(({ askedBy }) => askedBy === "policy_agent");
  if (asked === undefined) {
    return yield* new GateError({ message: "the mail doesn't carry the policy agent's question" });
  }

  const saying = "This one goes out.";
  const messageId = yield* reply(desk, mailId, {
    text: saying,
    answers: { Release: { picked: ["Yes"] }, [asked.id]: { picked: ["Always"] } },
  });
  yield* desk.stop;
  yield* desk.start;
  const heardBySender = yield* reachesThreadOnce(pair, { mailId, messageId, threadId, saying });
  yield* check(
    "the sender hears nothing of the policy agent's question",
    !heardBySender.includes(rule) && !heardBySender.includes("Always"),
    heardBySender,
  );

  const heardByPolicyAgent = desk.prompts.pipe(
    Effect.map((all) =>
      all.filter(({ prompt }) =>
        prompt.includes("The user answered the question you put to them in the mail"),
      ),
    ),
  );
  const prompts = yield* until(
    "a turn starts in the policy thread with the rule",
    heardByPolicyAgent.pipe(Effect.map((found) => (found.length > 0 ? found : null))),
  );
  yield* desk.stop;
  yield* desk.start;
  const rows = yield* inThread(desk, `policy-agent:${messageId}`);
  yield* check(
    "the policy thread has that answer once, over a restart, and not the rest",
    rows.length === 1 &&
      rows[0]?.thread_id === policy &&
      (yield* heardByPolicyAgent).length === 1 &&
      prompts[0]?.prompt.includes(`- "${rule}": "Always"`) === true &&
      !prompts[0].prompt.includes(saying),
    { rows, prompts },
  );
  yield* desk.updateSettings({ mailbox: { screenerThreadId: null } });
});

const bundled = Effect.fn("mailboxGate.bundled")(function* (pair: Pair) {
  const { desk, laptop } = pair;
  const lunchTitle = "Lunch: soup or salad?";
  const lunch = yield* sendFromThread(desk, {
    title: lunchTitle,
    body: "For the table of six.",
    kind: "today",
    questions: [yesOrNo("Soup", "Is it soup?")],
  });
  yield* inQueue(desk, lunchTitle);
  const policy = yield* desk.startThread("User policy", []);
  yield* desk.updateSettings({ mailbox: { screenerThreadId: ThreadId.make(policy) } });
  const dinnerTitle = "Dinner: when?";
  const dinner = yield* sendFromThread(laptop, {
    title: dinnerTitle,
    body: "The kitchen closes at nine.",
    kind: "decision",
    questions: [yesOrNo("Seven", "Is it at seven?")],
  });
  const asked = yield* until(
    "a side chat of the policy thread reads it",
    desk.prompts.pipe(
      Effect.map(
        (all) => all.find(({ prompt }) => prompt.includes(`Title: "${dinnerTitle}"`)) ?? null,
      ),
    ),
  );
  yield* check(
    "it is shown the open mail of the other machine",
    asked.prompt.includes(lunch.sent.mailId),
    asked,
  );
  yield* callFrom(
    desk,
    `mail-screener:${dinner.sent.mailId}`,
    "t3_mail_screen",
    { action: "bundle", with: [lunch.sent.mailId], title: "Meals" },
    Screened,
  );
  yield* desk.updateSettings({ mailbox: { screenerThreadId: null } });
  yield* inQueue(desk, dinnerTitle);
  const rows = (yield* queue(desk)).filter(({ id }) =>
    [lunch.sent.mailId, dinner.sent.mailId].includes(id),
  );
  yield* check(
    "both mails are in one row",
    rows.length === 2 &&
      rows.every(({ bundle }) => bundle?.title === "Meals" && bundle.id === rows[0]?.bundle?.id),
    rows,
  );

  const [toLunch, toDinner] = yield* replyToBundle(
    desk,
    [lunch.sent.mailId, { text: "Go ahead.", answers: { Soup: { picked: ["Yes"] } } }],
    [dinner.sent.mailId, { text: "Go ahead.", answers: { Seven: { picked: ["No"] } } }],
  );
  yield* desk.stop;
  yield* desk.start;
  const heardAtLunch = yield* reachesThreadOnce(pair, {
    on: desk,
    mailId: lunch.sent.mailId,
    messageId: toLunch,
    threadId: lunch.threadId,
    saying: "Yours is row 1.",
  });
  const heardAtDinner = yield* reachesThreadOnce(pair, {
    mailId: dinner.sent.mailId,
    messageId: toDinner,
    threadId: dinner.threadId,
    saying: "Yours is row 2.",
  });
  yield* check(
    "each sender hears of its own answer, and that the reply went to two",
    [heardAtLunch, heardAtDinner].every((heard) => heard.includes("went to 2 mails")) &&
      heardAtLunch.includes("Is it soup?") &&
      !heardAtLunch.includes("Is it at seven?") &&
      heardAtDinner.includes("Is it at seven?") &&
      !heardAtDinner.includes("Is it soup?"),
    { heardAtLunch, heardAtDinner },
  );
});

export const scenes = {
  "scheduled-run": { about: "A scheduled run's mail, with files", play: scheduledRun },
  "mailbox-off": { about: "A mail sent while the mailbox is off", play: mailboxOff },
  killed: { about: "The sender killed right after the dispatch", play: killedAfterDispatch },
  "written-back": { about: "The agent writes back, the user answers", play: writtenBack },
  reminded: { about: "The agent answers only in its thread, and T3 reminds it", play: reminded },
  later: { about: "A mail for a later time", play: forLater },
  "put-off": { about: "A mail the user puts off, over a restart", play: putOff },
  screened: { about: "The policy agent lets a mail in and returns one", play: screened },
  "policy-question": {
    about: "The policy agent's own question, and who hears its answer",
    play: policyQuestion,
  },
  bundled: { about: "Mails of two machines in one row, answered at once", play: bundled },
  "who-sent-it": { about: "Money, risk, and another thread's mail", play: whoSentIt },
  settled: { about: "A mail whose thread is settled when it is answered", play: settledSender },
} as const;
