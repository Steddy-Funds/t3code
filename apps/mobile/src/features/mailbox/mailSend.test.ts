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
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { replyProblem } from "./mailReplyProblem";
import {
  createMailSender,
  type MailCommandOutcome,
  type OneMail,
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
    expect(second.state).toBe("refused");
    expect(backing.raw).not.toBeNull();
    expect(cleared).toBe(0);

    const third = await reloaded.sender.sendMailReply(ref, mail, 1, typed);
    await reloaded.kept.flush();
    expect(third).toEqual({ state: "sent" });
    expect(cleared).toBe(1);
    expect(posted).toHaveLength(3);
    expect(posted.map((entry) => entry.messageId)).toEqual([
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
