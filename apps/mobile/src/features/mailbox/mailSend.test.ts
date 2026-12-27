import {
  EnvironmentId,
  IsoDateTime,
  MAIL_REPLY_MAX_FILES,
  type MailDetail,
  type MailFile,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  type SignedMessageSubmission,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { replyProblem } from "./mailReplyProblem";
import {
  bundleStorageKey,
  createMailSender,
  type HeldMailItem,
  type MailCommandOutcome,
  newestHeldMailNotice,
  type OneMail,
  UnclearBatchSendSchema,
  UnclearSendSchema,
} from "./mailSendCore";
import { createKeptPerMail, mailKey, type MailRef, type MailStorageBacking } from "./mailStorage";

const AT = IsoDateTime.make("2026-12-25T20:00:00.000Z");
const UNDO_UNTIL = IsoDateTime.make("2026-12-25T20:00:10.000Z");
const HELD: MailHeldResult = { now: AT, undoUntil: UNDO_UNTIL };

const uuidOf = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`;

const ref: MailRef = {
  environmentId: EnvironmentId.make("env-1"),
  mailId: MailId.make(uuidOf(100)),
};

const fileOf = (name: string) =>
  ({ sha256: name, name, mimeType: "text/plain", bytes: 10 }) as unknown as MailFile;

const messages = [
  {
    id: MailMessageId.make(uuidOf(1)),
    seq: 1,
    at: AT,
    by: "agent",
    body: "Pick two",
    files: [],
    questions: [
      {
        id: "q1",
        header: "Targets",
        question: "Which targets?",
        multiSelect: true,
        minSelections: 2,
        options: [
          { label: "iOS", value: "ios" },
          { label: "Android", value: "android" },
          { label: "Web", value: "web" },
        ],
      },
    ],
  },
] as unknown as ReadonlyArray<MailMessageView>;

const baseReply: MailReply = { text: "", answers: {}, comments: [], files: [] };

const mailDetail = (
  list: ReadonlyArray<MailMessageView> = [
    {
      id: MailMessageId.make(uuidOf(1)),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Ready to ship?",
      files: [],
    } as unknown as MailMessageView,
  ],
): MailDetail =>
  ({
    id: ref.mailId,
    title: "Release check",
    messages: list,
    draft: null,
    closing: null,
  }) as unknown as MailDetail;

function memoryBacking(): MailStorageBacking & { raw: string | null } {
  const state: { raw: string | null } = { raw: null };
  return {
    get raw() {
      return state.raw;
    },
    set raw(value: string | null) {
      state.raw = value;
    },
    read: async () => state.raw,
    write: async (text) => {
      state.raw = text;
    },
  };
}

describe("replyProblem", () => {
  it("flags too-few multi-select picks while allowing explicit None of these", () => {
    expect(
      replyProblem(messages, { ...baseReply, answers: { q1: { picked: ["ios"] } } }),
    ).not.toBeNull();
    expect(replyProblem(messages, { ...baseReply, answers: { q1: { picked: [] } } })).toBeNull();
    expect(
      replyProblem(messages, { ...baseReply, answers: { q1: { picked: ["ios", "android"] } } }),
    ).toBeNull();
  });

  it("flags duplicate file names and replies above the file limit", () => {
    expect(
      replyProblem(messages, { ...baseReply, files: [fileOf("a.txt"), fileOf("a.txt")] }),
    ).not.toBeNull();
    const tooMany = Array.from({ length: MAIL_REPLY_MAX_FILES + 1 }, (_, i) =>
      fileOf(`f-${i}.txt`),
    );
    expect(replyProblem(messages, { ...baseReply, files: tooMany })).not.toBeNull();
  });
});

describe("sendMailReply after a lost connection", () => {
  it("keeps the same messageId across reload and offline retries until the mailbox answers", async () => {
    const backing = memoryBacking();
    const posted: Array<OneMail> = [];
    let cleared = 0;
    let nextId = 10;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Failure", error: { _tag: "MailboxUnreachableError" } },
      { _tag: "Failure", error: { _tag: "MailboxStorageError" } },
      { _tag: "Success", value: HELD },
    ];

    const makeSender = () => {
      const kept = createKeptPerMail(backing, UnclearSendSchema);
      return {
        kept,
        sender: createMailSender({
          unclearSends: kept,
          newId: () => uuidOf(nextId++),
          withMarkedCopies: async ({ reply }) => reply,
          postReply: async (_ref, message) => {
            posted.push(message);
            return outcomes.shift() ?? { _tag: "Success", value: HELD };
          },
          readMail: async () =>
            mailDetail([
              mailDetail().messages[0],
              {
                id: MailMessageId.make(uuidOf(10)),
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: 1,
                surface: "mobile",
                reply: { ...baseReply, text: "Ship it" },
                delivery: { reached: "not_yet" },
              } as unknown as MailMessageView,
            ]),
          postDone: async () => ({ _tag: "Success", value: HELD }),
          postDelay: async () => ({ _tag: "Success", value: undefined }),
          postUndo: async () => ({ _tag: "Success", value: undefined }),
          clearSentDraft: () => {
            cleared += 1;
          },
          putBackUndone: () => undefined,
          schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
        }),
      };
    };

    const typed: MailReply = { ...baseReply, text: "Ship it" };
    const mail = mailDetail();

    const firstInstance = makeSender();
    const first = await firstInstance.sender.sendMailReply(ref, mail, 1, typed);
    await firstInstance.kept.flush();
    expect(first).toEqual({ state: "unclear", what: "reply" });
    expect(backing.raw).not.toBeNull();
    expect(cleared).toBe(0);

    const reloaded = makeSender();
    const second = await reloaded.sender.sendMailReply(ref, mail, 1, typed);
    await reloaded.kept.flush();
    expect(second).toEqual({ state: "unclear", what: "reply" });
    expect(backing.raw).not.toBeNull();
    expect(cleared).toBe(0);

    const third = await reloaded.sender.sendMailReply(ref, mail, 1, typed);
    await reloaded.kept.flush();
    expect(third).toEqual({ state: "unclear", what: "reply" });
    expect(backing.raw).not.toBeNull();
    expect(cleared).toBe(0);

    const fourth = await reloaded.sender.sendMailReply(ref, mail, 1, typed);
    await reloaded.kept.flush();
    expect(fourth).toEqual({ state: "sent" });
    expect(cleared).toBe(1);
    expect(posted).toHaveLength(4);
    expect(posted.map((entry) => entry.messageId)).toEqual([
      MailMessageId.make(uuidOf(10)),
      MailMessageId.make(uuidOf(10)),
      MailMessageId.make(uuidOf(10)),
      MailMessageId.make(uuidOf(10)),
    ]);
    expect(backing.raw).toBeNull();
  });

  it("resends with a fresh messageId instead of dropping when the first reply was undone elsewhere", async () => {
    const backing = memoryBacking();
    const posted: Array<OneMail> = [];
    let cleared = 0;
    let nextId = 20;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Success", value: HELD },
      { _tag: "Success", value: HELD },
    ];
    const sender = createMailSender({
      unclearSends: createKeptPerMail(backing, UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async (_ref, message) => {
        posted.push(message);
        return outcomes.shift() ?? { _tag: "Success", value: HELD };
      },
      readMail: async () => mailDetail(),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => {
        cleared += 1;
      },
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const typed: MailReply = { ...baseReply, text: "Go ahead" };
    const mail = mailDetail();

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({ state: "sent" });
    expect(cleared).toBe(1);
    expect(posted.map((entry) => entry.messageId)).toEqual([
      MailMessageId.make(uuidOf(20)),
      MailMessageId.make(uuidOf(20)),
      MailMessageId.make(uuidOf(21)),
    ]);
  });

  it("stays unclear instead of falsely showing sent when verification read fails", async () => {
    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, UnclearSendSchema);
    let cleared = 0;
    let nextId = 30;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Success", value: HELD },
    ];
    const sender = createMailSender({
      unclearSends: kept,
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => outcomes.shift() ?? { _tag: "Success", value: HELD },
      readMail: async () => null,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => {
        cleared += 1;
      },
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const typed: MailReply = { ...baseReply, text: "Check again" };
    const mail = mailDetail();

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(cleared).toBe(0);
    expect(kept.read()[mailKey(ref)]?.message.messageId).toBe(MailMessageId.make(uuidOf(30)));
  });

  it("clears the stored messageId and keeps the draft on a decisive refusal", async () => {
    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, UnclearSendSchema);
    let cleared = 0;
    let nextId = 40;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Failure", error: { _tag: "MailMovedOnError", newest: 2 } },
    ];
    const sender = createMailSender({
      unclearSends: kept,
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => outcomes.shift() ?? { _tag: "Success", value: HELD },
      readMail: async () => mailDetail(),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => {
        cleared += 1;
      },
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const typed: MailReply = { ...baseReply, text: "Wait" };
    const mail = mailDetail();

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "moved_on",
      newest: 2,
    });
    expect(cleared).toBe(0);
    expect(kept.read()[mailKey(ref)]).toBeUndefined();
  });
});

describe("putting off mail", () => {
  const later = "2026-12-26T09:00:00.000Z";

  function setup() {
    const posts: Array<string | null> = [];
    const postCalls: Array<{
      readonly until: string | null;
      readonly waitingReplyId: MailMessageId | undefined;
    }> = [];
    const timers: Array<() => void> = [];
    let time = Date.parse(AT);
    let outcome: MailCommandOutcome<unknown> = { _tag: "Success", value: undefined };
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(42),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      readMail: async () => mailDetail(),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postUndo: async () => {
        throw new Error("A delay must not undo a reply");
      },
      postDelay: async (_ref, until, waitingReplyId) => {
        posts.push(until);
        postCalls.push({ until, waitingReplyId });
        return outcome;
      },
      clearSentDraft: () => {
        throw new Error("A delay must not clear the draft");
      },
      putBackUndone: () => {
        throw new Error("A delay must not replace the draft");
      },
      now: () => time,
      schedule: (fn, ms) => {
        expect(ms).toBe(10_000);
        timers.push(fn);
      },
    });
    return {
      sender,
      posts,
      postCalls,
      timers,
      advance: (ms: number) => {
        time += ms;
      },
      respond: (value: MailCommandOutcome<unknown>) => {
        outcome = value;
      },
    };
  }

  it("starts ten seconds of Undo on acceptance and brings the mail back without touching the reply", async () => {
    const { sender, posts, advance } = setup();
    const request = sender.delayMail(ref, later);
    expect(await sender.finishMail(ref, 1)).toEqual({ state: "sending" });
    expect(await request).toEqual({ state: "delayed" });
    const [held] = sender.getHeldList();
    expect(held).toEqual({
      ...ref,
      kind: "delay",
      until: later,
      undoUntil: Date.parse(UNDO_UNTIL),
    });
    advance(9999);
    expect(await sender.undoMail(held!)).toBeNull();
    expect(posts).toEqual([later, null]);
    expect(sender.getHeldList()).toEqual([]);
  });

  it("doesn't let an older timer or a late Undo take back a replacement delay", async () => {
    const { sender, posts, timers, advance } = setup();
    await sender.delayMail(ref, later);
    const [first] = sender.getHeldList();
    advance(5000);
    await sender.delayMail(ref, UNDO_UNTIL);
    advance(5000);
    timers[0]!();
    expect(await sender.undoMail(first!)).not.toBeNull();
    const [second] = sender.getHeldList();
    expect(second).toMatchObject({ kind: "delay", until: UNDO_UNTIL });
    advance(5000);
    expect(await sender.undoMail(second!)).not.toBeNull();
    timers[1]!();
    expect(sender.getHeldList()).toEqual([]);
    expect(posts).toEqual([later, UNDO_UNTIL]);
  });

  it("only clears the hold when Bring back now succeeds", async () => {
    const { sender, respond } = setup();
    respond({ _tag: "Unknown" });
    expect(await sender.delayMail(ref, later)).toMatchObject({ state: "refused" });
    expect(sender.getHeldList()).toHaveLength(0);
    respond({ _tag: "Success", value: undefined });
    await sender.delayMail(ref, later);
    respond({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } });
    expect(await sender.delayMail(ref, null)).toMatchObject({ state: "refused" });
    expect(sender.getHeldList()).toHaveLength(1);
    respond({ _tag: "Success", value: undefined });
    await sender.delayMail(ref, null);
    expect(sender.getHeldList()).toEqual([]);
  });

  it("forwards waitingReplyId on Bring back now without clearing an unrelated held delay", async () => {
    const { sender, postCalls } = setup();
    const waitingReplyId = MailMessageId.make(uuidOf(92));
    await sender.delayMail(ref, later);
    expect(sender.getHeldList()).toHaveLength(1);

    expect(await sender.delayMail(ref, null, waitingReplyId)).toEqual({ state: "delayed" });
    expect(postCalls).toEqual([
      { until: later, waitingReplyId: undefined },
      { until: null, waitingReplyId },
    ]);
    expect(sender.getHeldList()).toHaveLength(1);
  });
});

describe("finishMail and undo", () => {
  it("holds a Done action and undoes it without putting a reply back into the draft", async () => {
    const backing = memoryBacking();
    const doneCalls: Array<number> = [];
    const undoCalls: Array<MailMessageId | null> = [];
    let putBackCalls = 0;

    const sender = createMailSender({
      unclearSends: createKeptPerMail(backing, UnclearSendSchema),
      newId: () => uuidOf(60),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      readMail: async () => mailDetail(),
      postDone: async (_ref, lastSeen) => {
        doneCalls.push(lastSeen);
        return { _tag: "Success", value: HELD };
      },
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async (_ref, messageId) => {
        undoCalls.push(messageId);
        return { _tag: "Success", value: undefined };
      },
      clearSentDraft: () => undefined,
      putBackUndone: () => {
        putBackCalls += 1;
      },
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    expect(await sender.finishMail(ref, 1)).toEqual({ state: "sent" });
    expect(doneCalls).toEqual([1]);
    const held = sender.getHeldList()[0];
    expect(held?.kind).toBe("done");

    expect(await sender.undoMail(held!)).toBeNull();
    expect(undoCalls).toEqual([null]);
    expect(sender.getHeldList()).toEqual([]);
    expect(putBackCalls).toBe(0);
  });

  it("marks policy-only replies as staying open while mixed replies leave the queue", async () => {
    let nextId = 70;
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      readMail: async () => mailDetail(),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mailWithPolicy = mailDetail([
      {
        id: MailMessageId.make(uuidOf(1)),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Ship to staging?",
        files: [],
        questions: [
          {
            id: "deploy",
            header: "Deploy",
            question: "Ship to staging?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
          {
            id: "policy-agent:rule-1",
            header: "Standing rule",
            question: "Allow staging deploys without asking next time?",
            options: [{ label: "Always" }, { label: "Ask me" }],
            askedBy: "policy_agent",
          },
        ],
      } as unknown as MailMessageView,
    ]);

    expect(
      await sender.sendMailReply(ref, mailWithPolicy, 1, {
        ...baseReply,
        answers: { "policy-agent:rule-1": { picked: ["Always"] } },
      }),
    ).toEqual({ state: "sent" });
    expect(sender.getHeldList().at(-1)).toMatchObject({ kind: "reply", staysOpen: true });

    expect(
      await sender.sendMailReply(ref, mailWithPolicy, 1, {
        ...baseReply,
        answers: {
          deploy: { picked: ["Yes"] },
          "policy-agent:rule-1": { picked: ["Always"] },
        },
      }),
    ).toEqual({ state: "sent" });
    expect(sender.getHeldList().at(-1)).toMatchObject({ kind: "reply", staysOpen: false });
  });

  it("dismisses an earlier mail's Undo notice when another mail sends a policy-only reply while keeping the first mail held", async () => {
    let nextId = 80;
    const mailARef: MailRef = {
      environmentId: ref.environmentId,
      mailId: MailId.make(uuidOf(101)),
    };
    const mailBRef: MailRef = {
      environmentId: ref.environmentId,
      mailId: MailId.make(uuidOf(102)),
    };
    const mailA = { ...mailDetail(), id: mailARef.mailId };
    const mailB = {
      ...mailDetail([
        {
          id: MailMessageId.make(uuidOf(2)),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Confirm policy?",
          files: [],
          questions: [
            {
              id: "policy-agent:rule-b",
              header: "Standing rule",
              question: "Always allow?",
              options: [{ label: "Always" }, { label: "Ask me" }],
              askedBy: "policy_agent",
            },
          ],
        } as unknown as MailMessageView,
      ]),
      id: mailBRef.mailId,
    };
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      readMail: async () => mailA,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const openMailBKey = `${mailBRef.environmentId}:${mailBRef.mailId}`;
    // Send mail A: A is held and owns the toast notice.
    expect(
      await sender.sendMailReply(mailARef, mailA, 1, { ...baseReply, text: "Approved A" }),
    ).toEqual({ state: "sent" });
    expect(newestHeldMailNotice(sender.getHeldRecords(), openMailBKey)?.mailId).toBe(
      mailARef.mailId,
    );

    // Send a policy-only reply on mail B: A stays in getHeldList (hidden from queue),
    // but A's toast notice is dismissed so it never shows on B.
    expect(
      await sender.sendMailReply(mailBRef, mailB, 1, {
        ...baseReply,
        answers: { "policy-agent:rule-b": { picked: ["Always"] } },
      }),
    ).toEqual({ state: "sent" });
    expect(sender.getHeldList().map(({ mailId }) => mailId)).toEqual([
      mailARef.mailId,
      mailBRef.mailId,
    ]);
    // While staying on mail B, B's own toast is suppressed (inline Undo shows in conversation)
    // and A's dismissed notice does NOT resurface.
    expect(newestHeldMailNotice(sender.getHeldRecords(), openMailBKey)).toBeNull();
    // Leaving mail B shows B's Undo toast.
    expect(newestHeldMailNotice(sender.getHeldRecords(), null)?.mailId).toBe(mailBRef.mailId);
  });
});

describe("createKeptPerMail storage safety", () => {
  const EntrySchema = Schema.Struct({ text: Schema.String });

  it("never overwrites disk after a read failure and recovers on a later read", async () => {
    const existingRaw = JSON.stringify({
      b: { text: "keep-b" },
      c: { text: "keep-c" },
    });
    let disk: string | null = existingRaw;
    let shouldFailRead = true;
    let writeCalls = 0;

    const kept = createKeptPerMail(
      {
        read: async () => {
          if (shouldFailRead) throw new Error("EIO");
          return disk;
        },
        write: async (text) => {
          writeCalls += 1;
          disk = text;
        },
      },
      EntrySchema,
    );

    await kept.ready();
    kept.write("a", { text: "new-a" });
    kept.write("b", null);
    await kept.flush();
    expect(writeCalls).toBe(0);
    expect(disk).toBe(existingRaw);

    shouldFailRead = false;
    await kept.ready();
    await kept.flush();
    expect(writeCalls).toBe(1);
    expect(kept.read()).toEqual({
      a: { text: "new-a" },
      c: { text: "keep-c" },
    });
    expect(JSON.parse(disk ?? "{}")).toEqual({
      a: { text: "new-a" },
      c: { text: "keep-c" },
    });
  });

  it("merges untouched disk entries when write runs before ready", async () => {
    const backing = memoryBacking();
    backing.raw = JSON.stringify({ b: { text: "from-disk" } });
    const kept = createKeptPerMail(backing, EntrySchema);

    kept.write("a", { text: "from-memory" });
    await kept.flush();

    expect(kept.read()).toEqual({
      a: { text: "from-memory" },
      b: { text: "from-disk" },
    });
    expect(JSON.parse(backing.raw ?? "{}")).toEqual({
      a: { text: "from-memory" },
      b: { text: "from-disk" },
    });
  });

  it("retries reading on a later write after a failed first read without a manual ready call", async () => {
    const existingRaw = JSON.stringify({
      b: { text: "keep-b" },
      c: { text: "keep-c" },
    });
    let disk: string | null = existingRaw;
    let shouldFailRead = true;
    let writeCalls = 0;

    const kept = createKeptPerMail(
      {
        read: async () => {
          if (shouldFailRead) throw new Error("EIO");
          return disk;
        },
        write: async (text) => {
          writeCalls += 1;
          disk = text;
        },
      },
      EntrySchema,
    );

    await kept.ready();
    kept.write("a", { text: "while-down" });
    await kept.flush();
    expect(writeCalls).toBe(0);
    expect(disk).toBe(existingRaw);

    shouldFailRead = false;
    kept.write("a", { text: "after-recovery" });
    await kept.flush();
    expect(writeCalls).toBe(1);
    expect(kept.read()).toEqual({
      a: { text: "after-recovery" },
      b: { text: "keep-b" },
      c: { text: "keep-c" },
    });
    expect(JSON.parse(disk ?? "{}")).toEqual({
      a: { text: "after-recovery" },
      b: { text: "keep-b" },
      c: { text: "keep-c" },
    });
  });

  it("keeps valid entries when another entry fails decode or encode", async () => {
    const backing = memoryBacking();
    backing.raw = JSON.stringify({
      good: { text: "from-disk" },
      corrupt: { notText: 123 },
    });
    const kept = createKeptPerMail(backing, EntrySchema);
    await kept.ready();
    expect(kept.read()).toEqual({ good: { text: "from-disk" } });

    kept.write("bad", { text: 42 as unknown as string });
    kept.write("added", { text: "still-saved" });
    await kept.flush();

    expect(JSON.parse(backing.raw ?? "{}")).toEqual({
      good: { text: "from-disk" },
      added: { text: "still-saved" },
    });
  });

  it("merges a key written before load with its stored entry while keeping pre-load deletes", async () => {
    const backing = memoryBacking();
    backing.raw = JSON.stringify({
      a: { text: "from-disk" },
      b: { text: "keep-b" },
      c: { text: "drop-c" },
    });
    let releaseRead!: (raw: string | null) => void;
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: backing.write,
    };

    const kept = createKeptPerMail(delayedBacking, EntrySchema, {
      merge: (stored, current) => ({ text: `${stored.text}\n${current.text}` }),
    });
    kept.write("a", { text: "from-memory" });
    kept.write("c", null);
    releaseRead(backing.raw);
    await kept.flush();

    expect(kept.read()).toEqual({
      a: { text: "from-disk\nfrom-memory" },
      b: { text: "keep-b" },
    });
    expect(JSON.parse(backing.raw ?? "{}")).toEqual({
      a: { text: "from-disk\nfrom-memory" },
      b: { text: "keep-b" },
    });
  });

  it("keeps the earlier stored copy on disk when a later write fails schema encoding", async () => {
    const BoundedSchema = Schema.Struct({
      text: Schema.String.check(Schema.isMaxLength(20)),
    });
    const backing = memoryBacking();
    backing.raw = JSON.stringify({
      keep: { text: "short-valid" },
      other: { text: "ok" },
    });
    const kept = createKeptPerMail(backing, BoundedSchema);
    await kept.ready();

    kept.write("keep", { text: "x".repeat(50) });
    kept.write("added", { text: "new" });
    await kept.flush();

    expect(JSON.parse(backing.raw ?? "{}")).toEqual({
      keep: { text: "short-valid" },
      other: { text: "ok" },
      added: { text: "new" },
    });

    kept.write("keep", null);
    await kept.flush();

    expect(JSON.parse(backing.raw ?? "{}")).toEqual({
      other: { text: "ok" },
      added: { text: "new" },
    });
  });
});

describe("batch send, delay, done, undo, and unclear batch persistence", () => {
  const mailIdA = MailId.make(uuidOf(201));
  const mailIdB = MailId.make(uuidOf(202));
  const detailOf = (id: MailId, list?: ReadonlyArray<MailMessageView>): MailDetail => ({
    ...mailDetail(list),
    id,
  });

  it("sends a bundle reply in one batch, clears drafts and row actions, and restores both on Undo", async () => {
    const postedBatches: Array<ReadonlyArray<OneMail>> = [];
    const undoBatches: Array<
      ReadonlyArray<{ readonly mailId: MailId; readonly messageId: MailMessageId | null }>
    > = [];
    const clearedDrafts: Array<MailId> = [];
    const clearedActions: Array<ReadonlyArray<MailId>> = [];
    const restoredDrafts: Array<{
      readonly mailId: MailId;
      readonly messageId: MailMessageId;
      readonly reply: MailReply;
    }> = [];
    const restoredActions: Array<{
      readonly bundleId: string;
      readonly items: ReadonlyArray<HeldMailItem>;
    }> = [];
    let nextId = 300;

    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        postedBatches.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => detailOf(target.mailId),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      postUndoBatch: async (_env, mails) => {
        undoBatches.push(mails);
        return { _tag: "Success", value: undefined };
      },
      clearSentDraft: (target) => {
        clearedDrafts.push(target.mailId);
      },
      putBackUndone: (target, undone) => {
        restoredDrafts.push({ mailId: target.mailId, ...undone });
      },
      onClearBundleRowActions: (_env, ids) => {
        clearedActions.push(ids);
      },
      onRestoreBundleRowActions: (_env, bundleId, items) => {
        restoredActions.push({ bundleId, items });
      },
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mailAWithAction = detailOf(mailIdA, [
      {
        ...mailDetail().messages[0]!,
        actions: [{ id: "ok", label: "OK" }],
      } as unknown as MailMessageView,
    ]);
    const replyA: MailReply = { ...baseReply, text: "Ship A", action: { id: "ok", label: "OK" } };
    const replyB: MailReply = { ...baseReply, text: "Ship B" };

    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-1",
        label: "Yes to all 2",
        entries: [
          { mail: mailAWithAction, lastSeen: 1, reply: replyA },
          { mail: detailOf(mailIdB), lastSeen: 1, reply: replyB },
        ],
      }),
    ).toEqual({ state: "sent" });

    expect(postedBatches).toHaveLength(1);
    expect(postedBatches[0]!.map(({ mailId }) => mailId)).toEqual([mailIdA, mailIdB]);
    expect(clearedDrafts).toEqual([mailIdA, mailIdB]);
    expect(clearedActions).toEqual([[mailIdA, mailIdB]]);

    const [held] = sender.getHeldList();
    expect(held).toMatchObject({
      kind: "reply",
      bundleId: "bundle-1",
      label: "Yes to all 2",
    });
    expect(held?.kind === "reply" ? held.items : []).toHaveLength(2);

    expect(await sender.undoMail(held!)).toBeNull();
    expect(undoBatches).toEqual([
      [
        { mailId: mailIdA, messageId: MailMessageId.make(uuidOf(300)) },
        { mailId: mailIdB, messageId: MailMessageId.make(uuidOf(301)) },
      ],
    ]);
    expect(restoredDrafts).toEqual([
      { mailId: mailIdA, messageId: MailMessageId.make(uuidOf(300)), reply: replyA },
      { mailId: mailIdB, messageId: MailMessageId.make(uuidOf(301)), reply: replyB },
    ]);
    expect(restoredActions).toHaveLength(1);
    expect(restoredActions[0]!.bundleId).toBe("bundle-1");
    expect(restoredActions[0]!.items.map(({ mailId }) => mailId)).toEqual([mailIdA, mailIdB]);
    expect(sender.getHeldList()).toEqual([]);
  });

  it("persists unclear batch messageIds in v2 across restart, holds deferDiskLoad on every mail, and retries without double-sending", async () => {
    const v1Backing = memoryBacking();
    const v2Backing = memoryBacking();
    const postedBatches: Array<ReadonlyArray<OneMail>> = [];
    const sendStates: Array<{
      readonly mailId: MailId;
      readonly sending: boolean;
      readonly deferDiskLoad: boolean;
    }> = [];
    let cleared = 0;
    let nextId = 400;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Failure", error: { _tag: "MailboxUnreachableError" } },
      { _tag: "Failure", error: { _tag: "MailboxStorageError" } },
      { _tag: "Success", value: HELD },
    ];

    const makeSender = () => {
      const unclearV1 = createKeptPerMail(v1Backing, UnclearSendSchema);
      const unclearV2 = createKeptPerMail(v2Backing, UnclearBatchSendSchema);
      return {
        unclearV1,
        unclearV2,
        sender: createMailSender({
          unclearSends: unclearV1,
          unclearBatchSends: unclearV2,
          newId: () => uuidOf(nextId++),
          withMarkedCopies: async ({ reply }) => reply,
          postReply: async () => ({ _tag: "Success", value: HELD }),
          postReplyBatch: async (_env, mails) => {
            postedBatches.push(mails);
            return outcomes.shift() ?? { _tag: "Success", value: HELD };
          },
          readMail: async (target) => {
            const committedId = target.mailId === mailIdA ? uuidOf(400) : uuidOf(401);
            return detailOf(target.mailId, [
              mailDetail().messages[0]!,
              {
                id: MailMessageId.make(committedId),
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: 1,
                surface: "mobile",
                reply: { ...baseReply, text: "Approve all" },
                delivery: { reached: "not_yet" },
              } as unknown as MailMessageView,
            ]);
          },
          postDone: async () => ({ _tag: "Success", value: HELD }),
          postDelay: async () => ({ _tag: "Success", value: undefined }),
          postUndo: async () => ({ _tag: "Success", value: undefined }),
          clearSentDraft: () => {
            cleared += 1;
          },
          putBackUndone: () => undefined,
          onSendStateChange: (target, state) => {
            sendStates.push({ mailId: target.mailId, ...state });
          },
          schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
        }),
      };
    };

    const entries = [
      { mail: detailOf(mailIdA), lastSeen: 1, reply: { ...baseReply, text: "Approve all" } },
      { mail: detailOf(mailIdB), lastSeen: 1, reply: { ...baseReply, text: "Approve all" } },
    ];

    const firstInstance = makeSender();
    expect(
      await firstInstance.sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-v2",
        entries,
      }),
    ).toEqual({ state: "unclear", what: "reply" });
    await firstInstance.unclearV2.flush();
    expect(v2Backing.raw).not.toBeNull();
    expect(
      firstInstance.unclearV2.read()[bundleStorageKey(ref.environmentId, "bundle-v2")],
    ).toBeDefined();
    expect(cleared).toBe(0);
    expect(sendStates.slice(-2)).toEqual([
      { mailId: mailIdA, sending: false, deferDiskLoad: true },
      { mailId: mailIdB, sending: false, deferDiskLoad: true },
    ]);

    const restarted = makeSender();
    const offlineRetry = await restarted.sender.sendMailBatch({
      environmentId: ref.environmentId,
      bundleId: "bundle-v2",
      entries,
    });
    await restarted.unclearV2.flush();
    expect(offlineRetry).toEqual({ state: "unclear", what: "reply" });
    expect(v2Backing.raw).not.toBeNull();
    expect(sendStates.slice(-2)).toEqual([
      { mailId: mailIdA, sending: false, deferDiskLoad: true },
      { mailId: mailIdB, sending: false, deferDiskLoad: true },
    ]);

    const storageRetry = await restarted.sender.sendMailBatch({
      environmentId: ref.environmentId,
      bundleId: "bundle-v2",
      entries,
    });
    await restarted.unclearV2.flush();
    expect(storageRetry).toEqual({ state: "unclear", what: "reply" });
    expect(v2Backing.raw).not.toBeNull();
    expect(sendStates.slice(-2)).toEqual([
      { mailId: mailIdA, sending: false, deferDiskLoad: true },
      { mailId: mailIdB, sending: false, deferDiskLoad: true },
    ]);

    expect(
      await restarted.sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-v2",
        entries,
      }),
    ).toEqual({ state: "sent" });
    await restarted.unclearV2.flush();
    expect(cleared).toBe(2);
    expect(v2Backing.raw).toBeNull();
    expect(sendStates.slice(-2)).toEqual([
      { mailId: mailIdA, sending: false, deferDiskLoad: false },
      { mailId: mailIdB, sending: false, deferDiskLoad: false },
    ]);
    expect(postedBatches).toHaveLength(4);
    expect(postedBatches.map((batch) => batch.map(({ messageId }) => messageId))).toEqual([
      [MailMessageId.make(uuidOf(400)), MailMessageId.make(uuidOf(401))],
      [MailMessageId.make(uuidOf(400)), MailMessageId.make(uuidOf(401))],
      [MailMessageId.make(uuidOf(400)), MailMessageId.make(uuidOf(401))],
      [MailMessageId.make(uuidOf(400)), MailMessageId.make(uuidOf(401))],
    ]);
  });

  it("resends a batch with fresh messageIds if any mail was undone elsewhere, and still reads legacy v1 single-mail records", async () => {
    const v1Backing = memoryBacking();
    const v2Backing = memoryBacking();
    const postedBatches: Array<ReadonlyArray<OneMail>> = [];
    let nextId = 500;
    const outcomes: Array<MailCommandOutcome<MailHeldResult>> = [
      { _tag: "Unknown" },
      { _tag: "Success", value: HELD },
      { _tag: "Success", value: HELD },
    ];

    const unclearV1 = createKeptPerMail(v1Backing, UnclearSendSchema);
    const unclearV2 = createKeptPerMail(v2Backing, UnclearBatchSendSchema);
    const sender = createMailSender({
      unclearSends: unclearV1,
      unclearBatchSends: unclearV2,
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        postedBatches.push(mails);
        return outcomes.shift() ?? { _tag: "Success", value: HELD };
      },
      readMail: async (target) =>
        target.mailId === mailIdA
          ? detailOf(mailIdA, [
              mailDetail().messages[0]!,
              {
                id: MailMessageId.make(uuidOf(500)),
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: 1,
                surface: "mobile",
                reply: { ...baseReply, text: "Yes" },
                delivery: { reached: "not_yet" },
              } as unknown as MailMessageView,
            ])
          : detailOf(mailIdB),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const entries = [
      { mail: detailOf(mailIdA), lastSeen: 1, reply: { ...baseReply, text: "Yes" } },
      { mail: detailOf(mailIdB), lastSeen: 1, reply: { ...baseReply, text: "Yes" } },
    ];

    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-undone",
        entries,
      }),
    ).toEqual({ state: "unclear", what: "reply" });
    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-undone",
        entries,
      }),
    ).toEqual({ state: "sent" });
    expect(postedBatches.map((batch) => batch.map(({ messageId }) => messageId))).toEqual([
      [MailMessageId.make(uuidOf(500)), MailMessageId.make(uuidOf(501))],
      [MailMessageId.make(uuidOf(500)), MailMessageId.make(uuidOf(501))],
      [MailMessageId.make(uuidOf(502)), MailMessageId.make(uuidOf(503))],
    ]);

    const legacyId = MailMessageId.make(uuidOf(550));
    const singleReply: MailReply = { ...baseReply, text: "Legacy retry" };
    v1Backing.raw = JSON.stringify({
      [mailKey(ref)]: {
        typed: singleReply,
        message: { mailId: ref.mailId, messageId: legacyId, lastSeen: 1, reply: singleReply },
      },
    });
    const legacyPosted: Array<ReadonlyArray<OneMail>> = [];
    const v1Store = createKeptPerMail(v1Backing, UnclearSendSchema);
    const v2Store = createKeptPerMail(memoryBacking(), UnclearBatchSendSchema);
    const legacySender = createMailSender({
      unclearSends: v1Store,
      unclearBatchSends: v2Store,
      newId: () => uuidOf(599),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        legacyPosted.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async () =>
        mailDetail([
          mailDetail().messages[0]!,
          {
            id: legacyId,
            seq: 2,
            at: AT,
            by: "user",
            lastSeen: 1,
            surface: "mobile",
            reply: singleReply,
            delivery: { reached: "not_yet" },
          } as unknown as MailMessageView,
        ]),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    expect(await legacySender.sendMailReply(ref, mailDetail(), 1, singleReply)).toEqual({
      state: "sent",
    });
    await v1Store.flush();
    expect(legacyPosted).toEqual([
      [{ mailId: ref.mailId, messageId: legacyId, lastSeen: 1, reply: singleReply }],
    ]);
    expect(v1Backing.raw).toBeNull();
  });

  it("handles finishMailBatch, delayMailBatch, terminal undo errors, and policy-only batch staysOpen", async () => {
    const doneBatches: Array<
      ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>
    > = [];
    const delayBatches: Array<{
      readonly mailIds: ReadonlyArray<MailId>;
      readonly until: string | null;
    }> = [];
    const undoBatches: Array<
      ReadonlyArray<{ readonly mailId: MailId; readonly messageId: MailMessageId | null }>
    > = [];
    let nextUndoOutcome: MailCommandOutcome<unknown> = { _tag: "Success", value: undefined };
    let putBackCalls = 0;
    let nextId = 600;
    const later = "2026-12-26T15:00:00.000Z";

    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async () => ({ _tag: "Success", value: HELD }),
      readMail: async (target) => detailOf(target.mailId),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDoneBatch: async (_env, mails) => {
        doneBatches.push(mails);
        return { _tag: "Success", value: HELD };
      },
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postDelayBatch: async (_env, mailIds, until) => {
        delayBatches.push({ mailIds, until });
        return { _tag: "Success", value: undefined };
      },
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      postUndoBatch: async (_env, mails) => {
        undoBatches.push(mails);
        return nextUndoOutcome;
      },
      clearSentDraft: () => undefined,
      putBackUndone: () => {
        putBackCalls += 1;
      },
      now: () => Date.parse(AT),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    expect(
      await sender.finishMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-ops",
        mails: [
          { mailId: mailIdA, lastSeen: 1 },
          { mailId: mailIdB, lastSeen: 2 },
        ],
      }),
    ).toEqual({ state: "sent" });
    expect(doneBatches).toEqual([
      [
        { mailId: mailIdA, lastSeen: 1 },
        { mailId: mailIdB, lastSeen: 2 },
      ],
    ]);
    const doneHeld = sender.getHeldList()[0]!;
    expect(await sender.undoMail(doneHeld)).toBeNull();
    expect(undoBatches).toEqual([
      [
        { mailId: mailIdA, messageId: null },
        { mailId: mailIdB, messageId: null },
      ],
    ]);
    expect(putBackCalls).toBe(0);

    expect(
      await sender.delayMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-ops",
        mailIds: [mailIdA, mailIdB],
        until: later,
      }),
    ).toEqual({ state: "delayed" });
    const delayHeld = sender.getHeldList()[0]!;
    expect(await sender.undoMail(delayHeld)).toBeNull();
    expect(delayBatches).toEqual([
      { mailIds: [mailIdA, mailIdB], until: later },
      { mailIds: [mailIdA, mailIdB], until: null },
    ]);

    expect(
      await sender.finishMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-ops",
        mails: [
          { mailId: mailIdA, lastSeen: 1 },
          { mailId: mailIdB, lastSeen: 1 },
        ],
      }),
    ).toEqual({ state: "sent" });
    nextUndoOutcome = { _tag: "Failure", error: { _tag: "MailUndoTooLateError" } };
    expect(await sender.undoMail(sender.getHeldList()[0]!)).not.toBeNull();
    expect(sender.getHeldList()).toEqual([]);

    const policyMsg = (id: string): MailMessageView =>
      ({
        id: MailMessageId.make(uuidOf(650)),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Policy check",
        files: [],
        questions: [
          {
            id,
            header: "Standing rule",
            question: "Allow always?",
            options: [{ label: "Always" }, { label: "Ask me" }],
            askedBy: "policy_agent",
          },
        ],
      }) as unknown as MailMessageView;
    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-policy",
        entries: [
          {
            mail: detailOf(mailIdA, [policyMsg("policy-agent:a")]),
            lastSeen: 1,
            reply: { ...baseReply, answers: { "policy-agent:a": { picked: ["Always"] } } },
          },
          {
            mail: detailOf(mailIdB, [policyMsg("policy-agent:b")]),
            lastSeen: 1,
            reply: { ...baseReply, answers: { "policy-agent:b": { picked: ["Always"] } } },
          },
        ],
      }),
    ).toEqual({ state: "sent" });
    const policyHeld = sender.getHeldList().at(-1);
    expect(policyHeld?.kind === "reply" ? policyHeld.items?.every((i) => i.staysOpen) : false).toBe(
      true,
    );
  });

  it("preserves mailId on undecided batch refusal errors so the UI names the offending row", async () => {
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(700),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async () => ({
        _tag: "Failure",
        error: { _tag: "MailHasQuestionsError", mailId: mailIdB },
      }),
      readMail: async (target) => detailOf(target.mailId),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const result = await sender.sendMailBatch({
      environmentId: ref.environmentId,
      bundleId: "bundle-undecided-mailid",
      entries: [
        { mail: detailOf(mailIdA), lastSeen: 1, reply: { ...baseReply, text: "Approve" } },
        { mail: detailOf(mailIdB), lastSeen: 1, reply: { ...baseReply, text: "Approve" } },
      ],
    });
    expect(result).toMatchObject({ state: "refused", mailId: mailIdB });
  });

  it("sends basedOn for a single mail and a bundle, waits for an in-flight save, and passes basedOn to clearSentDraft", async () => {
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const t3 = IsoDateTime.make("2026-12-25T20:03:00.000Z");
    const postedBatches: Array<ReadonlyArray<OneMail>> = [];
    const cleared: Array<{ readonly mailId: MailId; readonly basedOn: string | null | undefined }> =
      [];
    let releaseSave!: () => void;
    const inFlightSave = new Promise<{
      readonly outcome: "saved";
      readonly basedOn: string | null;
      readonly savedAt: string | null;
    }>((resolve) => {
      releaseSave = () => resolve({ outcome: "saved", basedOn: t1, savedAt: t2 });
    });

    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(750),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        postedBatches.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => detailOf(target.mailId),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      draftBasedOn: (_target, mail) => mail.draft?.savedAt ?? null,
      awaitInFlightDraftSave: async (target) =>
        target.mailId === mailIdA ? await inFlightSave : null,
      clearSentDraft: (target, _mail, _reply, basedOn) => {
        cleared.push({ mailId: target.mailId, basedOn });
      },
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mailWithDraftA: MailDetail = {
      ...detailOf(mailIdA),
      draft: { savedAt: t1, reply: { ...baseReply, text: "Draft A" } },
    };
    const mailWithDraftB: MailDetail = {
      ...detailOf(mailIdB),
      draft: { savedAt: t3, reply: { ...baseReply, text: "Draft B" } },
    };

    const sendingOne = sender.sendMailReply(
      { environmentId: ref.environmentId, mailId: mailIdA },
      mailWithDraftA,
      1,
      { ...baseReply, text: "Draft A" },
    );
    await Promise.resolve();
    expect(postedBatches).toHaveLength(0);
    releaseSave();
    expect(await sendingOne).toEqual({ state: "sent" });
    expect(postedBatches[0]).toHaveLength(1);
    expect(postedBatches[0]![0]!.basedOn).toBe(t2);
    expect(cleared).toEqual([{ mailId: mailIdA, basedOn: t2 }]);

    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "bundle-based-on",
        entries: [
          {
            mail: detailOf(mailIdA),
            lastSeen: 1,
            reply: { ...baseReply, text: "Reply A" },
          },
          {
            mail: mailWithDraftB,
            lastSeen: 1,
            reply: { ...baseReply, text: "Reply B" },
          },
        ],
      }),
    ).toEqual({ state: "sent" });
    expect(postedBatches[1]!.map(({ mailId, basedOn }) => ({ mailId, basedOn }))).toEqual([
      { mailId: mailIdA, basedOn: null },
      { mailId: mailIdB, basedOn: t3 },
    ]);
    expect(cleared.slice(1)).toEqual([
      { mailId: mailIdA, basedOn: null },
      { mailId: mailIdB, basedOn: t3 },
    ]);
  });
});

describe("mobile mailbox PGP signing", () => {
  const sampleSig = (label: string): SignedMessageSubmission => ({
    statement: {
      version: 1,
      kind: "mail-reply",
      to: { environmentId: ref.environmentId, threadId: "thread-1" as never },
      id: `mail-reply:${label}` as never,
      date: AT,
      signers: ["github:sircoolness" as never],
      answers: [{ id: "mail:m1:1", sha256: "a".repeat(64) }],
      files: [],
      contextSha256: "b".repeat(64),
    },
    armored: `-----BEGIN PGP SIGNATURE-----\n${label}\n-----END PGP SIGNATURE-----`,
  });

  const makeBacking = () => {
    let raw: string | null = null;
    return {
      read: () => raw,
      backing: {
        read: async () => raw,
        write: async (next: string | null) => {
          raw = next;
        },
      } satisfies MailStorageBacking,
    };
  };

  it("signs after withMarkedCopies, persists signatures across unclear retry without re-signing, and re-signs after Undo", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    let seq = 900;
    const signCalls: Array<ReadonlyArray<{ messageId: MailMessageId; files: number }>> = [];
    const posted: Array<ReadonlyArray<OneMail>> = [];
    let failUnclear = true;
    const cleared: Array<MailReply> = [];
    const restored: Array<{ messageId: MailMessageId; reply: MailReply }> = [];
    const accepted = new Map<MailId, Array<MailMessageId>>();
    const markedCopy = {
      sha256: "c".repeat(64),
      name: "shot-pins.png",
      mimeType: "image/png",
      bytes: 10,
    } as unknown as MailFile;

    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => ({ ...reply, files: [...reply.files, markedCopy] }),
      signReplies: async (_env, entries) => {
        signCalls.push(
          entries.map((entry) => ({
            messageId: entry.messageId,
            files: entry.reply.files.length,
          })),
        );
        return {
          _tag: "Success",
          value: entries.map(({ mail, ...entry }) => ({
            ...entry,
            mailId: mail.id,
            signature: sampleSig(`sender-${entry.messageId}`),
            policySignature: sampleSig(`policy-${entry.messageId}`),
          })),
        };
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        for (const item of mails) {
          const list = accepted.get(item.mailId) ?? [];
          if (!list.includes(item.messageId)) list.push(item.messageId);
          accepted.set(item.mailId, list);
        }
        if (failUnclear) {
          failUnclear = false;
          return { _tag: "Unknown" };
        }
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({
        ...mailDetail([
          ...mailDetail().messages,
          ...(accepted.get(target.mailId) ?? []).map(
            (id, index) =>
              ({ id, seq: index + 2, at: AT, by: "user" }) as unknown as MailMessageView,
          ),
        ]),
        id: target.mailId,
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      postUndoBatch: async (_env, items) => {
        for (const item of items) {
          accepted.set(
            item.mailId,
            (accepted.get(item.mailId) ?? []).filter((id) => id !== item.messageId),
          );
        }
        return { _tag: "Success", value: undefined };
      },
      clearSentDraft: (_ref, _mail, reply) => cleared.push(reply),
      putBackUndone: (_ref, undone) => restored.push(undone),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mail = { ...mailDetail(), id: ref.mailId };
    const typed: MailReply = { ...baseReply, text: "Ship it" };

    // 1. First attempt: signs after withMarkedCopies, hits unclear network outcome, caches signatures on disk.
    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(signCalls).toEqual([[{ messageId: MailMessageId.make(uuidOf(901)), files: 1 }]]);
    expect(posted).toHaveLength(1);
    expect(posted[0]![0]?.signature?.armored).toContain(uuidOf(901));
    expect(posted[0]![0]?.policySignature?.armored).toContain(uuidOf(901));
    expect(v2.read()).toContain(uuidOf(901));
    expect(v2.read()).toContain("policySignature");
    expect(cleared).toHaveLength(0);

    // 2. Retry on a recreated sender backed by persisted disk JSON: decodes and replays exact messageId + signatures without re-signing.
    const restarted = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => ({ ...reply, files: [...reply.files, markedCopy] }),
      signReplies: async (_env, entries) => {
        signCalls.push(
          entries.map((entry) => ({
            messageId: entry.messageId,
            files: entry.reply.files.length,
          })),
        );
        return {
          _tag: "Success",
          value: entries.map(({ mail, ...entry }) => ({
            ...entry,
            mailId: mail.id,
            signature: sampleSig(`sender-${entry.messageId}`),
            policySignature: sampleSig(`policy-${entry.messageId}`),
          })),
        };
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        for (const item of mails) {
          const list = accepted.get(item.mailId) ?? [];
          if (!list.includes(item.messageId)) list.push(item.messageId);
          accepted.set(item.mailId, list);
        }
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({
        ...mailDetail([
          ...mailDetail().messages,
          ...(accepted.get(target.mailId) ?? []).map(
            (id, index) =>
              ({ id, seq: index + 2, at: AT, by: "user" }) as unknown as MailMessageView,
          ),
        ]),
        id: target.mailId,
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      postUndoBatch: async (_env, items) => {
        for (const item of items) {
          accepted.set(
            item.mailId,
            (accepted.get(item.mailId) ?? []).filter((id) => id !== item.messageId),
          );
        }
        return { _tag: "Success", value: undefined };
      },
      clearSentDraft: (_ref, _mail, reply) => cleared.push(reply),
      putBackUndone: (_ref, undone) => restored.push(undone),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });
    expect(await restarted.sendMailReply(ref, mail, 1, typed)).toEqual({ state: "sent" });
    expect(signCalls).toHaveLength(1);
    expect(posted).toHaveLength(2);
    expect(posted[1]![0]).toEqual(posted[0]![0]);
    expect(cleared).toHaveLength(1);

    // 3. Undo restores unsigned draft; subsequent resend mints a new messageId and re-signs.
    const held = restarted.getHeldList()[0]!;
    expect(await restarted.undoMail(held)).toBeNull();
    expect(restored).toEqual([{ messageId: MailMessageId.make(uuidOf(901)), reply: typed }]);

    expect(await restarted.sendMailReply(ref, mail, 1, typed)).toEqual({ state: "sent" });
    expect(signCalls).toHaveLength(2);
    expect(signCalls[1]).toEqual([{ messageId: MailMessageId.make(uuidOf(902)), files: 1 }]);
    expect(posted[2]![0]?.messageId).toBe(MailMessageId.make(uuidOf(902)));
    expect(posted[2]![0]?.signature?.armored).toContain(uuidOf(902));
  });

  it("refuses to silently post unsigned when requireSigned is true and signReplies returns unsigned rows", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    let seq = 995;
    const posted: Array<ReadonlyArray<OneMail>> = [];
    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async (_env, entries) => ({
        _tag: "Success",
        value: entries.map(({ mail, ...entry }) => ({ ...entry, mailId: mail.id })),
      }),
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({ ...mailDetail(), id: target.mailId }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mail = {
      ...mailDetail(),
      id: ref.mailId,
      origin: {
        arrivedOver: { via: "this_machine", machine: "desk" },
        claimed: {
          environmentId: ref.environmentId,
          machine: "desk",
          origin: "internal",
          thread: { threadId: "thread-1", title: "Thread" },
        },
      },
    } as unknown as MailDetail;

    const result = await sender.sendMailBatch({
      environmentId: ref.environmentId,
      entries: [{ mail, lastSeen: 1, reply: { ...baseReply, text: "Retry signed" } }],
      requireSigned: true,
    });
    expect(result.state).toBe("signing_failed");
    expect(posted).toHaveLength(0);
    expect(v2.read()).toBeNull();
  });

  it("refuses send and keeps draft when withMarkedCopies rejects with an integrity error", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    const posted: Array<ReadonlyArray<OneMail>> = [];
    const cleared: Array<MailReply> = [];
    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(998),
      withMarkedCopies: async () => {
        throw Object.assign(new Error("The file changed before it could be signed."), {
          _tag: "MailFileIntegrityError",
        });
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({ ...mailDetail(), id: target.mailId }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (_ref, _mail, reply) => cleared.push(reply),
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mail = { ...mailDetail(), id: ref.mailId };
    const result = await sender.sendMailReply(ref, mail, 1, { ...baseReply, text: "Annotated" });
    expect(result).toMatchObject({ state: "refused", mailId: ref.mailId });
    expect(posted).toHaveLength(0);
    expect(cleared).toHaveLength(0);
  });

  it("returns signing_failed without writing unclear state or clearing draft, and allows sendUnsigned retry", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    let seq = 950;
    let signAttempts = 0;
    const posted: Array<ReadonlyArray<OneMail>> = [];
    const cleared: Array<MailReply> = [];

    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async () => {
        signAttempts += 1;
        return { _tag: "SigningFailed", message: "Touch ID canceled" };
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({ ...mailDetail(), id: target.mailId }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (_ref, _mail, reply) => cleared.push(reply),
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mail = { ...mailDetail(), id: ref.mailId };
    const typed: MailReply = { ...baseReply, text: "Proceed" };

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "signing_failed",
      message: "Touch ID canceled",
    });
    expect(signAttempts).toBe(1);
    expect(posted).toHaveLength(0);
    expect(cleared).toHaveLength(0);
    expect(v2.read()).toBeNull();

    // Send unsigned bypasses signReplies and posts cleanly without signature fields.
    expect(await sender.sendMailReply(ref, mail, 1, typed, true)).toEqual({ state: "sent" });
    expect(signAttempts).toBe(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]![0]?.signature).toBeUndefined();
    expect(posted[0]![0]?.policySignature).toBeUndefined();
    expect(cleared).toHaveLength(1);
  });

  it("signs multi-mail bundles together and replays per-mail signatures on unclear batch retry", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    let seq = 970;
    let signCalls = 0;
    const posted: Array<ReadonlyArray<OneMail>> = [];
    const accepted = new Map<MailId, Array<MailMessageId>>();
    let unknownOnce = true;

    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async (_env, entries) => {
        signCalls += 1;
        return {
          _tag: "Success",
          value: entries.map(({ mail, ...entry }) => ({
            ...entry,
            mailId: mail.id,
            signature: sampleSig(`${mail.id}-${entry.messageId}`),
          })),
        };
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        for (const item of mails) {
          const list = accepted.get(item.mailId) ?? [];
          if (!list.includes(item.messageId)) list.push(item.messageId);
          accepted.set(item.mailId, list);
        }
        if (unknownOnce) {
          unknownOnce = false;
          return { _tag: "Unknown" };
        }
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({
        ...mailDetail([
          ...mailDetail().messages,
          ...(accepted.get(target.mailId) ?? []).map(
            (id, index) =>
              ({ id, seq: index + 2, at: AT, by: "user" }) as unknown as MailMessageView,
          ),
        ]),
        id: target.mailId,
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mailA = { ...mailDetail(), id: MailId.make(uuidOf(401)) };
    const mailB = { ...mailDetail(), id: MailId.make(uuidOf(402)) };
    const entries = [
      { mail: mailA, lastSeen: 1, reply: { ...baseReply, text: "Yes A" } },
      { mail: mailB, lastSeen: 1, reply: { ...baseReply, text: "Yes B" } },
    ];

    expect(
      await sender.sendMailBatch({ environmentId: ref.environmentId, bundleId: "b-sig", entries }),
    ).toEqual({ state: "unclear", what: "reply" });
    expect(signCalls).toBe(1);
    expect(posted[0]?.map((m) => m.signature?.statement.id)).toEqual([
      `mail-reply:${mailA.id}-${uuidOf(971)}`,
      `mail-reply:${mailB.id}-${uuidOf(972)}`,
    ]);

    expect(
      await sender.sendMailBatch({ environmentId: ref.environmentId, bundleId: "b-sig", entries }),
    ).toEqual({ state: "sent" });
    expect(signCalls).toBe(1);
    expect(posted[1]).toEqual(posted[0]);
  });

  it("supports signing and unclear retry on the legacy single-mail path without unclearBatchSends", async () => {
    const v1 = makeBacking();
    let seq = 990;
    let signCalls = 0;
    const posted: Array<OneMail> = [];
    const accepted = new Map<MailId, Array<MailMessageId>>();
    let unknownOnce = true;

    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async (_env, entries) => {
        signCalls += 1;
        return {
          _tag: "Success",
          value: entries.map(({ mail, ...entry }) => ({
            ...entry,
            mailId: mail.id,
            signature: sampleSig(`legacy-${entry.messageId}`),
          })),
        };
      },
      postReply: async (_ref, message) => {
        posted.push(message);
        const list = accepted.get(message.mailId) ?? [];
        if (!list.includes(message.messageId)) list.push(message.messageId);
        accepted.set(message.mailId, list);
        if (unknownOnce) {
          unknownOnce = false;
          return { _tag: "Unknown" };
        }
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({
        ...mailDetail([
          ...mailDetail().messages,
          ...(accepted.get(target.mailId) ?? []).map(
            (id, index) =>
              ({ id, seq: index + 2, at: AT, by: "user" }) as unknown as MailMessageView,
          ),
        ]),
        id: target.mailId,
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: () => undefined,
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const mail = { ...mailDetail(), id: ref.mailId };
    const typed: MailReply = { ...baseReply, text: "Legacy reply" };

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({
      state: "unclear",
      what: "reply",
    });
    expect(signCalls).toBe(1);
    expect(posted[0]?.signature?.statement.id).toBe(`mail-reply:legacy-${uuidOf(991)}`);

    expect(await sender.sendMailReply(ref, mail, 1, typed)).toEqual({ state: "sent" });
    expect(signCalls).toBe(1);
    expect(posted[1]).toEqual(posted[0]);
  });

  it("preserves basedOn through signed and send-unsigned retries after a refused signature", async () => {
    const v1 = makeBacking();
    const v2 = makeBacking();
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    let seq = 995;
    let refuseNext = true;
    const seenBasedOns: Array<string | null | undefined> = [];
    const posted: Array<ReadonlyArray<OneMail>> = [];
    const cleared: Array<{ readonly mailId: MailId; readonly basedOn: string | null | undefined }> =
      [];

    const sender = createMailSender({
      unclearSends: createKeptPerMail(v1.backing, UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(v2.backing, UnclearBatchSendSchema),
      newId: () => uuidOf(++seq),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async (_env, entries) => {
        for (const entry of entries) seenBasedOns.push(entry.basedOn);
        if (refuseNext) {
          refuseNext = false;
          return { _tag: "SigningFailed", message: "Key locked" };
        }
        return {
          _tag: "Success",
          value: entries.map(({ mail, ...entry }) => ({
            ...entry,
            mailId: mail.id,
            signature: sampleSig(`${mail.id}-${entry.messageId}`),
          })),
        };
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async (target) => ({ ...mailDetail(), id: target.mailId }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      draftBasedOn: (_target, mail) => mail.draft?.savedAt ?? null,
      clearSentDraft: (target, _mail, _reply, basedOn) => {
        cleared.push({ mailId: target.mailId, basedOn });
      },
      putBackUndone: () => undefined,
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const internalOrigin = {
      arrivedOver: { via: "this_machine", machine: "desk" },
      claimed: {
        environmentId: ref.environmentId,
        machine: "desk",
        origin: "internal",
        thread: { threadId: "thread-1", title: "Thread" },
      },
    } as unknown as MailDetail["origin"];
    const mailA: MailDetail = {
      ...mailDetail(),
      id: MailId.make(uuidOf(411)),
      origin: internalOrigin,
      draft: { savedAt: t1, reply: { ...baseReply, text: "Draft A" } },
    };
    const mailB: MailDetail = {
      ...mailDetail(),
      id: MailId.make(uuidOf(412)),
      origin: internalOrigin,
      draft: { savedAt: t2, reply: { ...baseReply, text: "Draft B" } },
    };
    const entries = [
      { mail: mailA, lastSeen: 1, reply: { ...baseReply, text: "Draft A" } },
      { mail: mailB, lastSeen: 1, reply: { ...baseReply, text: "Draft B" } },
    ];

    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "b-retry",
        entries,
      }),
    ).toEqual({ state: "signing_failed", message: "Key locked" });
    expect(seenBasedOns).toEqual([t1, t2]);
    expect(posted).toHaveLength(0);
    expect(cleared).toHaveLength(0);

    expect(
      await sender.sendMailBatch({
        environmentId: ref.environmentId,
        bundleId: "b-retry",
        entries,
        requireSigned: true,
      }),
    ).toEqual({ state: "sent" });
    expect(seenBasedOns).toEqual([t1, t2, t1, t2]);
    expect(
      posted[0]?.map(({ mailId, basedOn, signature }) => ({
        mailId,
        basedOn,
        hasSignature: signature !== undefined,
      })),
    ).toEqual([
      { mailId: mailA.id, basedOn: t1, hasSignature: true },
      { mailId: mailB.id, basedOn: t2, hasSignature: true },
    ]);
    expect(cleared).toEqual([
      { mailId: mailA.id, basedOn: t1 },
      { mailId: mailB.id, basedOn: t2 },
    ]);
  });
});
