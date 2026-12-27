import {
  EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  MailId,
  MailMessageId,
  type MailDetail,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { bundleVoiceOwnerKey } from "./mailBundle.ts";
import {
  type AskedInMail,
  isBundleMailTheirs,
  mailAnswerVoiceOwnerKey,
  mailReplyVoiceOwnerKey,
  readSpokenAnswerDraft,
  resolveSpokenAnswerWrite,
  resolveSpokenReplyWrite,
} from "./mailDictation.ts";
import { EMPTY_MAIL_REPLY } from "./mailReply.ts";

const ENV_ID = EnvironmentId.make("mail-dictation-env");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000001");
const MSG_1 = MailMessageId.make("00000000-0000-4000-8000-000000000011");
const MSG_2 = MailMessageId.make("00000000-0000-4000-8000-000000000012");
const MSG_3 = MailMessageId.make("00000000-0000-4000-8000-000000000013");
const AT = "2026-12-27T10:00:00.000Z";

const customQuestion = (id = "reason", question = "Why?"): OpenMailQuestion => ({
  id,
  header: "Details",
  question,
  allowCustomAnswer: true,
  options: [
    { label: "Approve", value: "approve" },
    { label: "Reject", value: "reject" },
  ],
});

const makeMail = (overrides?: Partial<MailDetail>): MailDetail =>
  ({
    id: MAIL_ID,
    revision: 1,
    kind: "decision",
    title: "Ship release",
    originalTitle: "Ship release",
    origin: {
      arrivedOver: { via: "this_machine", machine: "Desk" },
      claimed: {
        environmentId: ENV_ID,
        machine: "Desk",
        origin: "internal",
        client: "Builder",
      },
    },
    sentAt: AT,
    queuedAt: AT,
    status: { state: "open" },
    opened: true,
    questionCount: 1,
    fileCount: 0,
    written: null,
    questions: [customQuestion()],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [
      {
        id: MSG_1,
        seq: 1,
        at: AT,
        by: "agent",
        body: "Need a call",
        questions: [customQuestion()],
        files: [],
      },
    ],
    about: [],
    closing: null,
    ...overrides,
  }) as unknown as MailDetail;

const askedFor = (seq = 1, question = customQuestion()): AskedInMail => ({
  mailRef: { environmentId: ENV_ID, mailId: MAIL_ID },
  mailTitle: "Ship release",
  seq,
  question,
});

describe("mailDictation", () => {
  it("builds distinct owner keys for mail answers, single replies, and open bundled mails", () => {
    const asked = askedFor(2, customQuestion("q2"));
    expect(mailAnswerVoiceOwnerKey(asked)).toBe(
      JSON.stringify(["mail-answer", ENV_ID, MAIL_ID, 2, "q2"]),
    );

    const single = makeMail();
    expect(mailReplyVoiceOwnerKey(ENV_ID, single)).toBe(
      JSON.stringify(["mail-reply", ENV_ID, MAIL_ID]),
    );

    const openBundled = makeMail({
      bundle: { id: "bundle-1", title: "Reviews" },
    });
    expect(mailReplyVoiceOwnerKey(ENV_ID, openBundled)).toBe(
      bundleVoiceOwnerKey(ENV_ID, "bundle-1"),
    );

    const delayedBundled = makeMail({
      status: { state: "delayed", until: "2026-12-28T10:00:00.000Z" },
      bundle: { id: "bundle-1", title: "Reviews" },
    });
    expect(mailReplyVoiceOwnerKey(ENV_ID, delayedBundled)).toBe(
      JSON.stringify(["mail-reply", ENV_ID, MAIL_ID]),
    );
  });

  it("treats open and delayed bundle mails as still theirs", () => {
    expect(isBundleMailTheirs({ status: { state: "open" } })).toBe(true);
    expect(
      isBundleMailTheirs({ status: { state: "delayed", until: "2026-12-28T10:00:00.000Z" } }),
    ).toBe(true);
    expect(isBundleMailTheirs({ status: { state: "incoming", waitsFor: "writer" } })).toBe(false);
    expect(
      isBundleMailTheirs({
        status: { state: "held", outcome: "answered", undoUntil: AT },
      }),
    ).toBe(false);
    expect(
      isBundleMailTheirs({
        status: { state: "closed", outcome: "answered", closedAt: AT },
      }),
    ).toBe(false);
  });

  it("reads typed answer drafts only while the recorded seq is still the newest ask", () => {
    const q = customQuestion("q1");
    const mail = makeMail({
      messages: [
        {
          id: MSG_1,
          seq: 1,
          at: AT,
          by: "agent",
          body: "First",
          questions: [q],
          files: [],
        },
        {
          id: MSG_2,
          seq: 2,
          at: AT,
          by: "agent",
          body: "Again",
          questions: [q],
          files: [],
        },
      ],
    });
    const draft: MailReply = { ...EMPTY_MAIL_REPLY, answers: { q1: { typed: "keep this" } } };

    expect(readSpokenAnswerDraft(null, askedFor(2, q), () => draft)).toBe("");
    expect(readSpokenAnswerDraft(mail, askedFor(1, q), () => draft)).toBe("");
    expect(readSpokenAnswerDraft(mail, askedFor(2, q), () => draft)).toBe("keep this");
    expect(
      readSpokenAnswerDraft(mail, askedFor(2, q), () => ({
        ...EMPTY_MAIL_REPLY,
        answers: { q1: { picked: ["approve"] } },
      })),
    ).toBe("");
  });

  it("writes spoken answers to the question while still asked, including on delayed mails", () => {
    const delayed = makeMail({
      status: { state: "delayed", until: "2026-12-28T10:00:00.000Z" },
    });
    expect(
      resolveSpokenAnswerWrite({
        mail: delayed,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "",
        words: "ship tomorrow",
      }),
    ).toEqual({ ok: true, target: "answer", words: "ship tomorrow" });

    expect(
      resolveSpokenAnswerWrite({
        mail: delayed,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "",
        words: "x".repeat(MAIL_COMMENT_MAX_CHARS + 1),
      }),
    ).toEqual({ ok: false, why: "too_long" });
  });

  it("falls back to reply text when the question moved on but the mail is still the user's turn", () => {
    const movedOnSingle = makeMail({
      messages: [
        {
          id: MSG_1,
          seq: 1,
          at: AT,
          by: "agent",
          body: "First",
          questions: [customQuestion()],
          files: [],
        },
        {
          id: MSG_2,
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: { ...EMPTY_MAIL_REPLY, answers: { reason: { picked: ["approve"] } } },
          delivery: { reached: "not_yet" },
        },
        {
          id: MSG_3,
          seq: 3,
          at: AT,
          by: "agent",
          body: "Follow-up",
          files: [],
        },
      ],
    });
    expect(
      resolveSpokenAnswerWrite({
        mail: movedOnSingle,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "existing note",
        words: "spoken fallback",
      }),
    ).toEqual({ ok: true, target: "reply", text: "existing note\n\nspoken fallback" });

    const movedOnBundle = makeMail({
      ...movedOnSingle,
      bundle: { id: "bundle-1", title: "Reviews" },
    });
    expect(
      resolveSpokenAnswerWrite({
        mail: movedOnBundle,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "shared prefix",
        words: "spoken fallback",
      }),
    ).toEqual({ ok: true, target: "reply", text: "spoken fallback\n\nshared prefix" });
  });

  it("rejects spoken answers and replies when unloaded, sending, no longer user's turn, or too long", () => {
    const closed = makeMail({
      status: { state: "closed", outcome: "answered", closedAt: AT },
    });

    expect(
      resolveSpokenAnswerWrite({
        mail: null,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "",
        words: "hello",
      }),
    ).toEqual({ ok: false, why: "unknown" });

    expect(
      resolveSpokenAnswerWrite({
        mail: makeMail(),
        asked: askedFor(),
        isBeingAnswered: true,
        readDraftText: () => "",
        words: "hello",
      }),
    ).toEqual({ ok: false, why: "not_theirs" });

    expect(
      resolveSpokenAnswerWrite({
        mail: closed,
        asked: askedFor(),
        isBeingAnswered: false,
        readDraftText: () => "",
        words: "hello",
      }),
    ).toEqual({ ok: false, why: "not_theirs" });

    expect(
      resolveSpokenReplyWrite({
        mail: closed,
        wasTheirs: true,
        isBeingAnswered: false,
        text: "hello",
      }),
    ).toEqual({ ok: false, why: "not_theirs" });

    expect(
      resolveSpokenReplyWrite({
        mail: makeMail(),
        wasTheirs: true,
        isBeingAnswered: true,
        text: "hello",
      }),
    ).toEqual({ ok: false, why: "not_theirs" });

    expect(
      resolveSpokenReplyWrite({
        mail: makeMail({ status: { state: "delayed", until: "2026-12-28T10:00:00.000Z" } }),
        wasTheirs: true,
        isBeingAnswered: false,
        text: "kept on delay",
      }),
    ).toEqual({ ok: true, text: "kept on delay" });

    expect(
      resolveSpokenReplyWrite({
        mail: makeMail(),
        wasTheirs: true,
        isBeingAnswered: false,
        text: "x".repeat(MAIL_REPLY_MAX_CHARS + 1),
      }),
    ).toEqual({ ok: false, why: "too_long" });
  });
});
