import { EMPTY_MAIL_REPLY } from "@t3tools/client-runtime/state/mailReply";
import {
  EnvironmentId,
  IsoDateTime,
  type MailDetail,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  type MailSaveDraftResult,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMailDraftStore, StoredMailDraftSchema } from "./mailDraftCore";
import {
  createMailSender,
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
  mailId: MailId.make(uuidOf(200)),
};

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

const makeMail = (
  draftText: string | null = null,
  savedAt: string = AT,
  extraMessages: ReadonlyArray<MailMessageView> = [],
): MailDetail =>
  ({
    id: ref.mailId,
    title: "Approval",
    messages: [
      {
        id: MailMessageId.make(uuidOf(1)),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Approve?",
        files: [],
        actions: [{ id: "approve", label: "Approve" }],
      } as unknown as MailMessageView,
      ...extraMessages,
    ],
    draft: draftText === null ? null : { reply: { ...EMPTY_MAIL_REPLY, text: draftText }, savedAt },
    closing: null,
  }) as unknown as MailDetail;

const makeMailWithDraft = (
  draft: MailDetail["draft"],
  extraMessages: ReadonlyArray<MailMessageView> = [],
): MailDetail => ({
  ...makeMail(null, AT, extraMessages),
  draft,
});

const savedResult = (
  reply: MailReply,
  savedAt: string = AT,
): { readonly _tag: "Success"; readonly value: MailSaveDraftResult } => ({
  _tag: "Success",
  value: { outcome: "saved", draft: { reply, savedAt: IsoDateTime.make(savedAt) } },
});

afterEach(() => {
  vi.useRealTimers();
});

describe("mobile mail drafts", () => {
  it("never keeps an undone chip action in the draft or sends it on the next Send", async () => {
    const draftBacking = memoryBacking();
    const sendBacking = memoryBacking();
    const keptDrafts = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const savedOnServer: Array<MailReply> = [];
    const posted: Array<OneMail> = [];
    let currentMail = makeMail();
    let nextId = 50;

    const drafts = createMailDraftStore({
      kept: keptDrafts,
      readMail: () => currentMail,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });

    const sender = createMailSender({
      unclearSends: createKeptPerMail(sendBacking, UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async (_ref, message) => {
        posted.push(message);
        return { _tag: "Success", value: HELD };
      },
      readMail: async () => currentMail,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        drafts.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => drafts.putBackUndoneMail(mailRef, undone),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const chipReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      text: "Hold on",
      action: { id: "approve", label: "Approve" },
    };

    expect(await sender.sendMailReply(ref, currentMail, 1, chipReply)).toEqual({ state: "sent" });
    const held = sender.getHeldList()[0];
    if (held?.kind !== "reply") throw new Error("Expected a held reply");
    expect(held.reply.action).toEqual({ id: "approve", label: "Approve" });

    currentMail = makeMail(null, AT, [
      {
        id: held.messageId,
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "mobile",
        reply: chipReply,
        delivery: { reached: "not_yet" },
      } as unknown as MailMessageView,
    ]);

    expect(await sender.undoMail(held)).toBeNull();
    expect(drafts.readMailDraft(ref)).toEqual({ ...EMPTY_MAIL_REPLY, text: "Hold on" });
    expect(keptDrafts.read()[mailKey(ref)]?.reply.action).toBeUndefined();

    await drafts.saveMailDraft(ref);
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.action).toBeUndefined();

    currentMail = makeMail();
    const nextReply = drafts.readMailDraft(ref);
    expect(await sender.sendMailReply(ref, currentMail, 1, nextReply)).toEqual({ state: "sent" });
    expect(posted).toHaveLength(2);
    expect(posted[1]?.reply.text).toBe("Hold on");
    expect(posted[1]?.reply.action).toBeUndefined();

    drafts.dispose();
  });

  it("never jumps back to older words after many consecutive saves", async () => {
    const draftBacking = memoryBacking();
    const initialMail = makeMail("Old server words", "2026-12-25T19:00:00.000Z");
    let saves = 0;

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => initialMail,
      saveDraft: async (_ref, input) => {
        saves += 1;
        return savedResult(input.reply, `2026-12-25T19:${`${saves}`.padStart(2, "0")}:00.000Z`);
      },
      saveAfterMs: 60_000,
    });

    for (let step = 1; step <= 30; step += 1) {
      drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: `draft ${step}` }));
      await drafts.saveMailDraft(ref);
      expect(drafts.readMailDraft(ref).text).toBe(`draft ${step}`);
    }
    expect(saves).toBe(30);

    drafts.dispose();
  });

  it("restores an unsaved draft from storage with its basedOn intact and resumes saving on open", async () => {
    const draftBacking = memoryBacking();
    const savedOnServer: Array<MailReply> = [];
    const mailOnServer = makeMail("From desktop", "2026-12-25T20:05:00.000Z");

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => makeMail("Initial", "2026-12-25T20:00:00.000Z"),
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "From phone" }));
    await firstKept.flush();
    firstSession.dispose();

    const secondSession = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });
    await secondSession.hydrate();
    expect(secondSession.readMailDraft(ref).text).toBe("From desktop\n\nFrom phone");

    secondSession.resumeMailDraft(ref);
    await secondSession.saveMailDraft(ref);
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.text).toBe("From desktop\n\nFrom phone");

    secondSession.dispose();
  });

  it("resumes a restored draft after cold-start storage hydrates even when the mail opened first", async () => {
    const draftBacking = memoryBacking();
    const savedOnServer: Array<MailReply> = [];
    const mailOnServer = makeMail("From desktop", "2026-12-25T20:05:00.000Z");

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => makeMail("Initial", "2026-12-25T20:00:00.000Z"),
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "From phone" }));
    await firstKept.flush();
    firstSession.dispose();

    let releaseRead!: (raw: string | null) => void;
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: draftBacking.write,
    };
    let resolveSave!: () => void;
    const saved = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });

    const secondSession = createMailDraftStore({
      kept: createKeptPerMail(delayedBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        resolveSave();
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });

    const hydrating = secondSession.hydrate();
    secondSession.resumeMailDraft(ref);
    releaseRead(draftBacking.raw);
    await hydrating;

    expect(secondSession.getLocal(ref)?.restored).not.toBe(true);
    expect(secondSession.readMailDraft(ref).text).toBe("From desktop\n\nFrom phone");
    secondSession.flushAllMailDrafts();
    await saved;
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.text).toBe("From desktop\n\nFrom phone");

    secondSession.dispose();
  });

  it("stays restored until the mail loads, then resumes and flushes to the mailbox", async () => {
    const draftBacking = memoryBacking();
    const savedOnServer: Array<MailReply> = [];
    let loadedMail: MailDetail | null = null;

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => makeMail("Initial", "2026-12-25T20:00:00.000Z"),
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "From phone" }));
    await firstKept.flush();
    firstSession.dispose();

    let resolveSave!: () => void;
    const saved = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });

    const secondSession = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => loadedMail,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        resolveSave();
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });

    await secondSession.hydrate();
    expect(secondSession.getLocal(ref)?.restored).toBe(true);
    secondSession.flushAllMailDrafts();
    expect(savedOnServer).toHaveLength(0);

    loadedMail = makeMail("From desktop", "2026-12-25T20:05:00.000Z");
    secondSession.resumeMailDraft(ref);
    expect(secondSession.getLocal(ref)?.restored).not.toBe(true);
    secondSession.flushAllMailDrafts();
    await saved;
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.text).toBe("From desktop\n\nFrom phone");

    secondSession.dispose();
  });

  it("flushes registered overlay editors before saving on background or delay and keeps comments on delayed mails", async () => {
    const draftBacking = memoryBacking();
    const kept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const savedOnServer: Array<MailReply> = [];
    let mailOnServer = makeMail(null);

    const store = createMailDraftStore({
      kept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });
    await store.hydrate();

    let pendingComment: string | null = "Check retry count";
    const unregister = store.registerMailDraftEditor(ref, () => {
      if (pendingComment === null) return;
      const text = pendingComment;
      pendingComment = null;
      store.changeMailDraft(ref, (reply) => ({
        ...reply,
        comments: [
          ...reply.comments,
          { id: "c-result-1", seq: 1, text, on: { what: "result", card: "checks", row: "r1" } },
        ],
      }));
    });

    await store.saveMailDraft(ref);
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.comments).toEqual([
      {
        id: "c-result-1",
        seq: 1,
        text: "Check retry count",
        on: { what: "result", card: "checks", row: "r1" },
      },
    ]);

    mailOnServer = {
      ...mailOnServer,
      status: { state: "delayed", until: IsoDateTime.make("2026-12-26T12:00:00.000Z") },
    };
    expect(store.readMailDraft(ref).comments).toHaveLength(1);

    pendingComment = "Updated after reopen";
    store.flushAllMailDrafts();
    await Promise.resolve();
    expect(savedOnServer).toHaveLength(2);
    expect(savedOnServer[1]?.comments).toHaveLength(2);

    unregister();
    store.dispose();
  });

  it("sends basedOn and merges a newer_draft answer, showing it immediately and saving on the new basis", async () => {
    vi.useFakeTimers();
    const draftBacking = memoryBacking();
    const t0 = IsoDateTime.make("2026-12-25T20:00:00.000Z");
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const baseReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      text: "Shared intro",
      answers: { q1: { picked: ["keep"] } },
    };
    const desktopReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      text: "Desktop note",
      answers: { q1: { picked: ["keep"] }, qDesktop: { picked: ["yes"] } },
      comments: [
        {
          id: "c-desktop",
          seq: 1,
          text: "Desktop pin",
          on: { what: "picture", file: "shot.png", x: 0.2, y: 0.3, pin: 1 },
        },
      ],
    };
    const mailOnServer = makeMailWithDraft({ reply: baseReply, savedAt: t0 });
    const calls: Array<{
      readonly newest: number;
      readonly reply: MailReply;
      readonly basedOn: string | null;
    }> = [];

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        calls.push(input);
        if (calls.length === 1) {
          return {
            _tag: "Success",
            value: { outcome: "newer_draft", draft: { reply: desktopReply, savedAt: t1 } },
          };
        }
        return savedResult(input.reply, t2);
      },
      saveAfterMs: 500,
    });

    const phoneComment = {
      id: "c-phone",
      seq: 1,
      text: "Phone pin",
      on: { what: "picture", file: "shot.png", x: 0.7, y: 0.8, pin: 2 },
    } as const;
    drafts.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Phone note",
      answers: { ...reply.answers, qPhone: { picked: ["ship"] } },
      comments: [...reply.comments, phoneComment],
    }));

    await drafts.saveMailDraft(ref);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.basedOn).toBe(t0);
    expect(drafts.readMailDraft(ref)).toEqual({
      text: "Desktop note\n\nPhone note",
      answers: {
        q1: { picked: ["keep"] },
        qDesktop: { picked: ["yes"] },
        qPhone: { picked: ["ship"] },
      },
      comments: [desktopReply.comments[0], phoneComment],
      files: [],
    });
    expect(drafts.getLocal(ref)?.unsaved).toBe(true);
    expect(drafts.getLocal(ref)?.basedOn).toBe(t1);

    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.basedOn).toBe(t1);
    expect(calls[1]?.reply).toEqual(drafts.readMailDraft(ref));
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);
    expect(drafts.getLocal(ref)?.basedOn).toBe(t2);

    drafts.dispose();
  });

  it("remembers in-flight saves via savingMailDraft so our own earlier draft does not overwrite newer edits", async () => {
    vi.useFakeTimers();
    const draftBacking = memoryBacking();
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const mailOnServer = makeMail(null);
    let releaseFirst!: () => void;
    const calls: Array<{ readonly reply: MailReply; readonly basedOn: string | null }> = [];

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        calls.push({ reply: input.reply, basedOn: input.basedOn });
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return {
            _tag: "Success",
            value: { outcome: "newer_draft", draft: { reply: input.reply, savedAt: t1 } },
          };
        }
        return savedResult(input.reply, t2);
      },
      saveAfterMs: 500,
    });

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "First words" }));
    const savingFirst = drafts.saveMailDraft(ref);
    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Edited words" }));
    releaseFirst();
    await savingFirst;

    expect(drafts.readMailDraft(ref).text).toBe("Edited words");
    expect(drafts.getLocal(ref)?.basedOn).toBe(t1);

    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.basedOn).toBe(t1);
    expect(calls[1]?.reply.text).toBe("Edited words");
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);

    drafts.dispose();
  });

  it("retries already_sent with backoff and saves once the mail catches up or drops if already sent", async () => {
    vi.useFakeTimers();
    const draftBacking = memoryBacking();
    let mailOnServer = makeMail(null);
    const seenNewest: Array<number> = [];

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        seenNewest.push(input.newest);
        if (input.newest < 2) {
          return { _tag: "Success", value: { outcome: "already_sent", draft: null } };
        }
        return savedResult(input.reply, "2026-12-25T20:03:00.000Z");
      },
      saveAfterMs: 500,
      retryAfterMs: 2_000,
    });

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Follow-up on phone" }));
    await drafts.saveMailDraft(ref);
    expect(seenNewest).toEqual([1]);
    expect(drafts.readMailDraft(ref).text).toBe("Follow-up on phone");
    expect(drafts.getLocal(ref)?.unsaved).toBe(true);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(seenNewest).toEqual([1, 1]);

    mailOnServer = makeMail(null, AT, [
      {
        id: MailMessageId.make(uuidOf(2)),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, text: "Sent from desktop" },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView,
    ]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(seenNewest).toEqual([1, 1, 2]);
    expect(drafts.readMailDraft(ref).text).toBe("Follow-up on phone");
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Already sent elsewhere" }));
    await drafts.saveMailDraft(ref);
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);

    const dropBacking = memoryBacking();
    let dropMail = makeMail(null);
    let dropCalls = 0;
    const dropStore = createMailDraftStore({
      kept: createKeptPerMail(dropBacking, StoredMailDraftSchema),
      readMail: () => dropMail,
      saveDraft: async () => {
        dropCalls += 1;
        return { _tag: "Success", value: { outcome: "already_sent", draft: null } };
      },
      saveAfterMs: 500,
      retryAfterMs: 1_000,
    });
    dropStore.changeMailDraft(ref, (reply) => ({ ...reply, text: "Sent on desktop" }));
    await dropStore.saveMailDraft(ref);
    expect(dropCalls).toBe(1);

    dropMail = makeMail(null, AT, [
      {
        id: MailMessageId.make(uuidOf(3)),
        seq: 2,
        at: AT,
        by: "user",
        lastSeen: 1,
        surface: "web",
        reply: { ...EMPTY_MAIL_REPLY, text: "Sent on desktop" },
        delivery: { reached: "thread" },
      } as unknown as MailMessageView,
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dropCalls).toBe(1);
    expect(dropStore.getLocal(ref)).toBeUndefined();

    drafts.dispose();
    dropStore.dispose();
  });

  it("treats an undefined saveDraft response from an older mailbox as saved and resaves in-flight edits", async () => {
    vi.useFakeTimers();
    const draftBacking = memoryBacking();
    const mailOnServer = makeMail("Older words", "2026-12-25T19:00:00.000Z");
    let releaseFirst!: () => void;
    const calls: Array<string> = [];

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        calls.push(input.reply.text);
        if (calls.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { _tag: "Success", value: undefined };
      },
      saveAfterMs: 400,
    });

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Part one" }));
    const firstSave = drafts.saveMailDraft(ref);
    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Part one and two" }));
    releaseFirst();
    await firstSave;

    expect(calls).toEqual(["Part one"]);
    expect(drafts.getLocal(ref)?.unsaved).toBe(true);
    expect(drafts.readMailDraft(ref).text).toBe("Part one and two");

    await vi.advanceTimersByTimeAsync(400);
    expect(calls).toEqual(["Part one", "Part one and two"]);
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);
    expect(drafts.readMailDraft(ref).text).toBe("Part one and two");

    drafts.dispose();
  });

  it("persists base in storage so 3-way merge keeps per-field removals across a cold restart and still decodes legacy storage without base", async () => {
    const draftBacking = memoryBacking();
    const t0 = IsoDateTime.make("2026-12-25T20:00:00.000Z");
    const t1 = IsoDateTime.make("2026-12-25T20:05:00.000Z");
    const baseReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      answers: { q1: { picked: ["a"] }, q2: { picked: ["b"] } },
    };
    const desktopReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      answers: { q1: { picked: ["a"] }, q2: { picked: ["b"] }, q3: { picked: ["c"] } },
    };

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => makeMailWithDraft({ reply: baseReply, savedAt: t0 }),
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => {
      const { q1: _removed, ...rest } = reply.answers;
      return { ...reply, answers: rest };
    });
    await firstKept.flush();
    firstSession.dispose();

    const secondSession = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => makeMailWithDraft({ reply: desktopReply, savedAt: t1 }),
      saveDraft: async (_ref, input) => savedResult(input.reply, t1),
      saveAfterMs: 60_000,
    });
    await secondSession.hydrate();
    expect(secondSession.readMailDraft(ref).answers).toEqual({
      q2: { picked: ["b"] },
      q3: { picked: ["c"] },
    });
    secondSession.dispose();

    const legacyBacking = memoryBacking();
    legacyBacking.raw = JSON.stringify({
      [mailKey(ref)]: {
        reply: { ...EMPTY_MAIL_REPLY, text: "Legacy phone note" },
        newest: 1,
        basedOn: t0,
      },
    });
    const legacySession = createMailDraftStore({
      kept: createKeptPerMail(legacyBacking, StoredMailDraftSchema),
      readMail: () => makeMail("Desktop note", t1),
      saveDraft: async (_ref, input) => savedResult(input.reply, t1),
      saveAfterMs: 60_000,
    });
    await legacySession.hydrate();
    expect(legacySession.readMailDraft(ref).text).toBe("Desktop note\n\nLegacy phone note");
    legacySession.dispose();
  });

  it("flushes registered open editors before saveMailDraft and flushAllMailDrafts and stops after unregister", async () => {
    const draftBacking = memoryBacking();
    const savedOnServer: Array<MailReply> = [];
    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => makeMail(null),
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });

    let openText = "Pending editor note";
    const unregister = drafts.registerMailDraftEditor(ref, () => {
      drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: openText }));
    });

    await drafts.saveMailDraft(ref);
    expect(savedOnServer.at(-1)?.text).toBe("Pending editor note");

    openText = "Updated before background";
    drafts.flushAllMailDrafts();
    await Promise.resolve();
    expect(savedOnServer.at(-1)?.text).toBe("Updated before background");

    unregister();
    openText = "Should not flush after unregister";
    await drafts.saveMailDraft(ref);
    expect(savedOnServer.at(-1)?.text).toBe("Updated before background");

    drafts.dispose();
  });

  it("preserves stored offline text and comments when typing before storage finishes loading", async () => {
    const otherRef: MailRef = {
      environmentId: EnvironmentId.make("env-1"),
      mailId: MailId.make(uuidOf(201)),
    };
    const sentRef: MailRef = {
      environmentId: EnvironmentId.make("env-1"),
      mailId: MailId.make(uuidOf(202)),
    };
    const draftBacking = memoryBacking();
    const savedOnServer: Array<MailReply> = [];
    const mailOnServer = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "From yesterday",
      comments: [
        {
          id: "c-disk",
          seq: 1,
          text: "Old pin",
          on: { what: "picture", file: "shot.png", x: 0.2, y: 0.3, pin: 1 },
        },
      ],
    }));
    firstSession.changeMailDraft(otherRef, (reply) => ({ ...reply, text: "Other mail note" }));
    firstSession.changeMailDraft(sentRef, (reply) => ({ ...reply, text: "Already sent draft" }));
    await firstKept.flush();
    firstSession.dispose();

    let releaseRead!: (raw: string | null) => void;
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(delayedBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });

    const hydrating = secondSession.hydrate();
    secondSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Today's note",
      comments: [
        ...reply.comments,
        {
          id: "c-today",
          seq: 1,
          text: "New pin",
          on: { what: "picture", file: "shot.png", x: 0.7, y: 0.8, pin: 2 },
        },
      ],
    }));
    secondSession.clearSentMailDraft(sentRef, mailOnServer, {
      ...EMPTY_MAIL_REPLY,
      text: "Already sent draft",
    });
    releaseRead(draftBacking.raw);
    await hydrating;
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("From yesterday\n\nToday's note");
    expect(secondSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual([
      "c-disk",
      "c-today",
    ]);
    expect(secondSession.readMailDraft(otherRef).text).toBe("Other mail note");
    expect(secondSession.readMailDraft(sentRef).text).toBe("");

    await secondSession.saveMailDraft(ref);
    expect(savedOnServer).toHaveLength(1);
    expect(savedOnServer[0]?.text).toBe("From yesterday\n\nToday's note");
    expect(savedOnServer[0]?.comments.map(({ id }) => id)).toEqual(["c-disk", "c-today"]);

    const persisted = JSON.parse(draftBacking.raw ?? "{}") as Record<
      string,
      { readonly reply: MailReply }
    >;
    expect(persisted[mailKey(otherRef)]?.reply.text).toBe("Other mail note");
    expect(persisted[mailKey(sentRef)]).toBeUndefined();

    secondSession.dispose();
  });

  it("recovers and merges stored drafts on a later write after a failed first read", async () => {
    const otherRef: MailRef = {
      environmentId: EnvironmentId.make("env-1"),
      mailId: MailId.make(uuidOf(203)),
    };
    const draftBacking = memoryBacking();
    const mailOnServer = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Saved offline" }));
    firstSession.changeMailDraft(otherRef, (reply) => ({ ...reply, text: "Untouched mail" }));
    await firstKept.flush();
    firstSession.dispose();

    let shouldFailRead = true;
    const flakyBacking: MailStorageBacking = {
      read: async () => {
        if (shouldFailRead) throw new Error("EIO");
        return draftBacking.raw;
      },
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(flakyBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });

    await secondSession.hydrate();
    shouldFailRead = false;
    secondSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Typed after EIO" }));
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Saved offline\n\nTyped after EIO");
    expect(secondSession.readMailDraft(otherRef).text).toBe("Untouched mail");

    secondSession.dispose();
  });

  it("returns false from changeMailDraft when an update refuses the edit and true when it applies", () => {
    const draftBacking = memoryBacking();
    const mailOnServer = makeMail(null);
    const drafts = createMailDraftStore({
      kept: createKeptPerMail(draftBacking, StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });

    expect(drafts.changeMailDraft(ref, (reply) => reply)).toBe(false);
    expect(drafts.getLocal(ref)).toBeUndefined();

    expect(drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Applied" }))).toBe(true);
    expect(drafts.readMailDraft(ref).text).toBe("Applied");

    drafts.dispose();
  });

  it("keeps unseen stored words when sending a different reply after a failed disk read", async () => {
    const sentRef: MailRef = {
      environmentId: EnvironmentId.make("env-1"),
      mailId: MailId.make(uuidOf(204)),
    };
    const draftBacking = memoryBacking();
    const sendBacking = memoryBacking();
    const mailOnServer = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Unseen offline note",
      comments: [
        {
          id: "c-unseen",
          seq: 1,
          text: "Offline pin",
          on: { what: "picture", file: "shot.png", x: 0.2, y: 0.3, pin: 1 },
        },
      ],
    }));
    firstSession.changeMailDraft(sentRef, (reply) => ({ ...reply, text: "Already sent draft" }));
    await firstKept.flush();
    firstSession.dispose();

    let shouldFailRead = true;
    const flakyBacking: MailStorageBacking = {
      read: async () => {
        if (shouldFailRead) throw new Error("EIO");
        return draftBacking.raw;
      },
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(flakyBacking, StoredMailDraftSchema);
    const savedOnServer: Array<MailReply> = [];
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => {
        savedOnServer.push(input.reply);
        return savedResult(input.reply);
      },
      saveAfterMs: 60_000,
    });
    let nextId = 80;
    const sender = createMailSender({
      unclearSends: createKeptPerMail(sendBacking, UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      readMail: async () => mailOnServer,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        secondSession.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => secondSession.putBackUndoneMail(mailRef, undone),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    await secondSession.hydrate();
    shouldFailRead = false;
    expect(
      await sender.sendMailReply(ref, mailOnServer, 1, {
        ...EMPTY_MAIL_REPLY,
        text: "Quick reply",
      }),
    ).toEqual({ state: "sent" });
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Unseen offline note");
    expect(secondSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-unseen"]);

    const thirdKept = createKeptPerMail(
      {
        read: async () => {
          if (shouldFailRead) throw new Error("EIO");
          return draftBacking.raw;
        },
        write: draftBacking.write,
      },
      StoredMailDraftSchema,
    );
    shouldFailRead = true;
    const thirdSession = createMailDraftStore({
      kept: thirdKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });
    await thirdSession.hydrate();
    shouldFailRead = false;
    thirdSession.clearSentMailDraft(sentRef, mailOnServer, {
      ...EMPTY_MAIL_REPLY,
      text: "Already sent draft",
    });
    await thirdKept.flush();
    expect(thirdSession.readMailDraft(sentRef).text).toBe("");

    secondSession.dispose();
    thirdSession.dispose();
  });

  it("keeps newly saved words when disk recovers right after a save before mail refreshes", async () => {
    const draftBacking = memoryBacking();
    const staleMail = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => staleMail,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Saved offline earlier",
      comments: [
        {
          id: "c-earlier",
          seq: 1,
          text: "Earlier pin",
          on: { what: "picture", file: "shot.png", x: 0.1, y: 0.2, pin: 1 },
        },
      ],
    }));
    await firstKept.flush();
    firstSession.dispose();

    let shouldFailRead = true;
    const flakyBacking: MailStorageBacking = {
      read: async () => {
        if (shouldFailRead) throw new Error("EIO");
        return draftBacking.raw;
      },
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(flakyBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => staleMail,
      saveDraft: async (_ref, input) => savedResult(input.reply, "2026-12-25T21:00:00.000Z"),
      saveAfterMs: 60_000,
    });

    await secondSession.hydrate();
    secondSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Freshly saved words" }));
    await secondSession.saveMailDraft(ref);
    await secondKept.flush();
    expect(secondSession.readMailDraft(ref).text).toBe("Freshly saved words");

    shouldFailRead = false;
    await secondKept.ready();
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe(
      "Saved offline earlier\n\nFreshly saved words",
    );
    expect(secondSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-earlier"]);

    secondSession.dispose();
  });

  it("keeps the earlier stored copy on disk when merging pushes a draft past schema limits", async () => {
    const otherRef: MailRef = {
      environmentId: EnvironmentId.make("env-1"),
      mailId: MailId.make(uuidOf(205)),
    };
    const draftBacking = memoryBacking();
    const mailOnServer = makeMail(null);
    const makeComment = (index: number) => ({
      id: `c-${index}`,
      seq: 1,
      text: `Note ${index}`,
      on: { what: "picture" as const, file: "shot.png", x: 0.2, y: 0.3, pin: index + 1 },
    });

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      comments: Array.from({ length: 60 }, (_, index) => makeComment(index)),
    }));
    await firstKept.flush();
    firstSession.dispose();

    let releaseRead!: (raw: string | null) => void;
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(delayedBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });

    const hydrating = secondSession.hydrate();
    secondSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      comments: Array.from({ length: 50 }, (_, index) => makeComment(60 + index)),
    }));
    secondSession.changeMailDraft(otherRef, (reply) => ({ ...reply, text: "Still stored" }));
    releaseRead(draftBacking.raw);
    await hydrating;
    await secondKept.flush();

    const persisted = JSON.parse(draftBacking.raw ?? "{}") as Record<
      string,
      { readonly reply: MailReply }
    >;
    expect(persisted[mailKey(ref)]?.reply.comments).toHaveLength(60);
    expect(persisted[mailKey(otherRef)]?.reply.text).toBe("Still stored");

    secondSession.dispose();
  });

  it("defers a disk load that finishes during a send so stored words stay on disk and return after send succeeds or merge after refusal", async () => {
    const draftBacking = memoryBacking();
    const sendBacking = memoryBacking();
    const mailOnServer = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Offline yesterday",
      comments: [
        {
          id: "c-disk",
          seq: 1,
          text: "Yesterday pin",
          on: { what: "picture", file: "shot.png", x: 0.2, y: 0.3, pin: 1 },
        },
      ],
    }));
    await firstKept.flush();
    const initialStoredRaw = draftBacking.raw;
    firstSession.dispose();

    let releaseRead!: (raw: string | null) => void;
    let releasePost!: (outcome: { readonly _tag: "Success"; readonly value: typeof HELD }) => void;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(delayedBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });
    let nextId = 90;
    const sender = createMailSender({
      unclearSends: createKeptPerMail(sendBacking, UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: () => {
        markPostStarted();
        return new Promise((resolve) => {
          releasePost = resolve;
        });
      },
      readMail: async () => mailOnServer,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        secondSession.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => secondSession.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => secondSession.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const hydrating = secondSession.hydrate();
    secondSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Quick reply" }));
    const sending = sender.sendMailReply(ref, mailOnServer, 1, secondSession.readMailDraft(ref));
    await postStarted;

    releaseRead(draftBacking.raw);
    await hydrating;
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Quick reply");
    expect(secondSession.readMailDraft(ref).comments).toEqual([]);
    const persistedMidSend = JSON.parse(draftBacking.raw ?? "{}") as Record<
      string,
      { readonly reply: MailReply }
    >;
    expect(persistedMidSend[mailKey(ref)]?.reply.text).toBe("Offline yesterday");
    expect(persistedMidSend[mailKey(ref)]?.reply.comments.map(({ id }) => id)).toEqual(["c-disk"]);

    releasePost({ _tag: "Success", value: HELD });
    expect(await sending).toEqual({ state: "sent" });
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Offline yesterday");
    expect(secondSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-disk"]);
    secondSession.dispose();

    let releaseRefusedRead!: (raw: string | null) => void;
    let releaseRefusedPost!: (outcome: {
      readonly _tag: "Failure";
      readonly error: { readonly _tag: "MailReplyRefusedError" };
    }) => void;
    let markRefusedPostStarted!: () => void;
    const refusedPostStarted = new Promise<void>((resolve) => {
      markRefusedPostStarted = resolve;
    });
    const refusedBacking = memoryBacking();
    refusedBacking.raw = initialStoredRaw;
    const refusedKept = createKeptPerMail(
      {
        read: () =>
          new Promise((resolve) => {
            releaseRefusedRead = resolve;
          }),
        write: refusedBacking.write,
      },
      StoredMailDraftSchema,
    );
    const refusedSession = createMailDraftStore({
      kept: refusedKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });
    const refusedSender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: () => {
        markRefusedPostStarted();
        return new Promise((resolve) => {
          releaseRefusedPost = resolve;
        });
      },
      readMail: async () => mailOnServer,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        refusedSession.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => refusedSession.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => refusedSession.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const refusedHydrating = refusedSession.hydrate();
    refusedSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Blocked reply" }));
    const refusedSending = refusedSender.sendMailReply(
      ref,
      mailOnServer,
      1,
      refusedSession.readMailDraft(ref),
    );
    await refusedPostStarted;
    releaseRefusedRead(initialStoredRaw);
    await refusedHydrating;
    expect(refusedSession.readMailDraft(ref).text).toBe("Blocked reply");

    releaseRefusedPost({ _tag: "Failure", error: { _tag: "MailReplyRefusedError" } });
    expect((await refusedSending).state).toBe("refused");
    expect(refusedSession.readMailDraft(ref).text).toBe("Offline yesterday\n\nBlocked reply");
    expect(refusedSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-disk"]);
    refusedSession.dispose();

    const chipDraftBacking = memoryBacking();
    chipDraftBacking.raw = initialStoredRaw;
    let releaseChipRead!: (raw: string | null) => void;
    let releaseChipPost!: (outcome: {
      readonly _tag: "Success";
      readonly value: typeof HELD;
    }) => void;
    let markChipPostStarted!: () => void;
    const chipPostStarted = new Promise<void>((resolve) => {
      markChipPostStarted = resolve;
    });
    const chipKept = createKeptPerMail(
      {
        read: () =>
          new Promise((resolve) => {
            releaseChipRead = resolve;
          }),
        write: chipDraftBacking.write,
      },
      StoredMailDraftSchema,
    );
    const chipSession = createMailDraftStore({
      kept: chipKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });
    const chipSender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: () => {
        markChipPostStarted();
        return new Promise((resolve) => {
          releaseChipPost = resolve;
        });
      },
      readMail: async () => mailOnServer,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        chipSession.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => chipSession.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => chipSession.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const chipHydrating = chipSession.hydrate();
    const chipReply: MailReply = {
      ...EMPTY_MAIL_REPLY,
      action: { id: "approve", label: "Approve" },
    };
    const chipSending = chipSender.sendMailReply(ref, mailOnServer, 1, chipReply);
    await chipPostStarted;
    releaseChipRead(chipDraftBacking.raw);
    await chipHydrating;
    expect(chipSession.readMailDraft(ref).text).toBe("");

    releaseChipPost({ _tag: "Success", value: HELD });
    expect(await chipSending).toEqual({ state: "sent" });
    await chipKept.flush();
    expect(chipSession.readMailDraft(ref).text).toBe("Offline yesterday");
    expect(chipSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-disk"]);
    chipSession.dispose();
  });

  it("defers a disk load after an unclear send so retrying keeps the same messageId and restores stored words once sent", async () => {
    const draftBacking = memoryBacking();
    const sendBacking = memoryBacking();
    const mailOnServer = makeMail(null);

    const firstKept = createKeptPerMail(draftBacking, StoredMailDraftSchema);
    const firstSession = createMailDraftStore({
      kept: firstKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    firstSession.changeMailDraft(ref, (reply) => ({
      ...reply,
      text: "Stored from earlier",
      comments: [
        {
          id: "c-earlier",
          seq: 1,
          text: "Earlier pin",
          on: { what: "picture", file: "shot.png", x: 0.4, y: 0.5, pin: 1 },
        },
      ],
    }));
    await firstKept.flush();
    firstSession.dispose();

    let releaseRead!: (raw: string | null) => void;
    const delayedBacking: MailStorageBacking = {
      read: () =>
        new Promise((resolve) => {
          releaseRead = resolve;
        }),
      write: draftBacking.write,
    };
    const secondKept = createKeptPerMail(delayedBacking, StoredMailDraftSchema);
    const secondSession = createMailDraftStore({
      kept: secondKept,
      readMail: () => mailOnServer,
      saveDraft: async (_ref, input) => savedResult(input.reply),
      saveAfterMs: 60_000,
    });
    const postedIds: Array<MailMessageId> = [];
    let attempt = 0;
    let nextId = 100;
    const sender = createMailSender({
      unclearSends: createKeptPerMail(sendBacking, UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async (_mailRef, message) => {
        postedIds.push(message.messageId);
        attempt += 1;
        return attempt === 1 ? { _tag: "Unknown" } : { _tag: "Success", value: HELD };
      },
      readMail: async () => ({
        ...mailOnServer,
        messages: [
          ...mailOnServer.messages,
          {
            id: postedIds[0]!,
            seq: 2,
            at: AT,
            by: "user",
            lastSeen: 1,
            surface: "mobile",
            reply: { ...EMPTY_MAIL_REPLY, text: "Unclear reply" },
            delivery: { reached: "thread" },
          } as unknown as MailMessageView,
        ],
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        secondSession.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => secondSession.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => secondSession.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const hydrating = secondSession.hydrate();
    secondSession.changeMailDraft(ref, (reply) => ({ ...reply, text: "Unclear reply" }));
    expect(
      await sender.sendMailReply(ref, mailOnServer, 1, secondSession.readMailDraft(ref)),
    ).toEqual({ state: "unclear", what: "reply" });

    releaseRead(draftBacking.raw);
    await hydrating;
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Unclear reply");
    expect(secondSession.readMailDraft(ref).comments).toEqual([]);
    const persistedAfterUnclear = JSON.parse(draftBacking.raw ?? "{}") as Record<
      string,
      { readonly reply: MailReply }
    >;
    expect(persistedAfterUnclear[mailKey(ref)]?.reply.text).toBe("Stored from earlier");
    expect(persistedAfterUnclear[mailKey(ref)]?.reply.comments.map(({ id }) => id)).toEqual([
      "c-earlier",
    ]);

    expect(
      await sender.sendMailReply(ref, mailOnServer, 1, secondSession.readMailDraft(ref)),
    ).toEqual({ state: "sent" });
    expect(postedIds).toHaveLength(2);
    expect(postedIds[1]).toBe(postedIds[0]);
    await secondKept.flush();

    expect(secondSession.readMailDraft(ref).text).toBe("Stored from earlier");
    expect(secondSession.readMailDraft(ref).comments.map(({ id }) => id)).toEqual(["c-earlier"]);

    secondSession.dispose();
  });

  it("saves drafts typed after an unclear send while keeping active sends paused and unchanged retries on the same messageId", async () => {
    vi.useFakeTimers();

    const mailOnServer = makeMail(null);
    const savedTexts: Array<string> = [];
    let releasePost!: (outcome: { readonly _tag: "Unknown" }) => void;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>((resolve) => {
      markPostStarted = resolve;
    });

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(memoryBacking(), StoredMailDraftSchema),
      readMail: () => mailOnServer,
      saveDraft: async (_mailRef, input) => {
        savedTexts.push(input.reply.text);
        return savedResult(input.reply);
      },
      saveAfterMs: 400,
    });
    let nextId = 120;
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: () => {
        markPostStarted();
        return new Promise((resolve) => {
          releasePost = resolve;
        });
      },
      readMail: async () => mailOnServer,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        drafts.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => drafts.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => drafts.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "First try" }));
    const sending = sender.sendMailReply(ref, mailOnServer, 1, drafts.readMailDraft(ref));
    await postStarted;

    await vi.advanceTimersByTimeAsync(500);
    expect(savedTexts).toEqual([]);

    releasePost({ _tag: "Unknown" });
    expect(await sending).toEqual({ state: "unclear", what: "reply" });

    await vi.advanceTimersByTimeAsync(500);
    expect(savedTexts).toEqual(["First try"]);

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "First try, plus follow-up" }));
    await vi.advanceTimersByTimeAsync(500);
    expect(savedTexts).toEqual(["First try", "First try, plus follow-up"]);
    drafts.dispose();

    const retryDraftBacking = memoryBacking();
    const retrySeedKept = createKeptPerMail(retryDraftBacking, StoredMailDraftSchema);
    const retrySeed = createMailDraftStore({
      kept: retrySeedKept,
      readMail: () => mailOnServer,
      saveDraft: async () => ({ _tag: "Failure", error: { _tag: "MailboxUnreachableError" } }),
      saveAfterMs: 60_000,
    });
    retrySeed.changeMailDraft(ref, (reply) => ({ ...reply, text: "Earlier offline note" }));
    await retrySeedKept.flush();
    retrySeed.dispose();

    let releaseRetryRead!: (raw: string | null) => void;
    const retryKept = createKeptPerMail(
      {
        read: () =>
          new Promise((resolve) => {
            releaseRetryRead = resolve;
          }),
        write: retryDraftBacking.write,
      },
      StoredMailDraftSchema,
    );
    const retrySavedTexts: Array<string> = [];
    const retryDrafts = createMailDraftStore({
      kept: retryKept,
      readMail: () => mailOnServer,
      saveDraft: async (_mailRef, input) => {
        retrySavedTexts.push(input.reply.text);
        return savedResult(input.reply);
      },
      saveAfterMs: 400,
    });
    const postedIds: Array<MailMessageId> = [];
    let retryAttempt = 0;
    const retrySender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      newId: () => uuidOf(nextId++),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async (_mailRef, message) => {
        postedIds.push(message.messageId);
        retryAttempt += 1;
        return retryAttempt === 1 ? { _tag: "Unknown" } : { _tag: "Success", value: HELD };
      },
      readMail: async () => ({
        ...mailOnServer,
        messages: [
          ...mailOnServer.messages,
          {
            id: postedIds[0]!,
            seq: 2,
            at: AT,
            by: "user",
            lastSeen: 1,
            surface: "mobile",
            reply: { ...EMPTY_MAIL_REPLY, text: "Same reply" },
            delivery: { reached: "thread" },
          } as unknown as MailMessageView,
        ],
      }),
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      clearSentDraft: (mailRef, mail, sentReply) =>
        retryDrafts.clearSentMailDraft(mailRef, mail, sentReply),
      putBackUndone: (mailRef, undone) => retryDrafts.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => retryDrafts.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    const retryHydrating = retryDrafts.hydrate();
    retryDrafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Same reply" }));
    expect(
      await retrySender.sendMailReply(ref, mailOnServer, 1, retryDrafts.readMailDraft(ref)),
    ).toEqual({ state: "unclear", what: "reply" });

    releaseRetryRead(retryDraftBacking.raw);
    await retryHydrating;
    await retryKept.flush();

    expect(retryDrafts.readMailDraft(ref).text).toBe("Same reply");
    await vi.advanceTimersByTimeAsync(500);
    expect(retrySavedTexts).toEqual(["Same reply"]);
    const persistedBeforeRetry = JSON.parse(retryDraftBacking.raw ?? "{}") as Record<
      string,
      { readonly reply: MailReply }
    >;
    expect(persistedBeforeRetry[mailKey(ref)]?.reply.text).toBe("Earlier offline note");

    expect(
      await retrySender.sendMailReply(ref, mailOnServer, 1, retryDrafts.readMailDraft(ref)),
    ).toEqual({ state: "sent" });
    expect(postedIds).toHaveLength(2);
    expect(postedIds[1]).toBe(postedIds[0]);
    expect(retryDrafts.readMailDraft(ref).text).toBe("Earlier offline note");

    retryDrafts.dispose();
  });

  it("caps waiting on a hanging draft save at 2 seconds and keeps a newer web draft visible after phone send", async () => {
    vi.useFakeTimers();
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    let currentMail: MailDetail = makeMail("Initial draft", t1);
    const posted: Array<OneMail> = [];
    let releaseHangingSave!: () => void;
    const hangingSave = new Promise<void>((resolve) => {
      releaseHangingSave = resolve;
    });

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(memoryBacking(), StoredMailDraftSchema),
      readMail: () => currentMail,
      saveDraft: async () => {
        await hangingSave;
        return { _tag: "Success", value: { outcome: "saved", draft: null } };
      },
      saveAfterMs: 400,
    });
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(910),
      withMarkedCopies: async ({ reply }) => reply,
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(...mails);
        currentMail = {
          ...currentMail,
          draft: { savedAt: t2, reply: { ...EMPTY_MAIL_REPLY, text: "Web edit during send" } },
        };
        return { _tag: "Success", value: HELD };
      },
      readMail: async () => currentMail,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      draftBasedOn: (mailRef, mail) => drafts.mailDraftBasedOn(mailRef, mail),
      awaitInFlightDraftSave: (mailRef) => drafts.awaitInFlightMailDraftSave(mailRef),
      clearSentDraft: (mailRef, mail, sentReply, basedOn) =>
        drafts.clearSentMailDraft(mailRef, mail, sentReply, basedOn),
      putBackUndone: (mailRef, undone) => drafts.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => drafts.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    await drafts.hydrate();
    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Phone edit" }));
    await vi.advanceTimersByTimeAsync(400);

    let finished = false;
    const sending = sender
      .sendMailReply(ref, currentMail, 1, drafts.readMailDraft(ref))
      .then((result) => {
        finished = true;
        return result;
      });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(finished).toBe(false);
    expect(posted).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(await sending).toEqual({ state: "sent" });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.basedOn).toBe(t1);
    expect(drafts.readMailDraft(ref, currentMail).text).toBe("Web edit during send");

    releaseHangingSave();
    drafts.dispose();
  });

  it("lets go of an ordinary hanging autosave after 30 seconds so later edits reach the mailbox and ignores its late answer", async () => {
    vi.useFakeTimers();
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const currentMail: MailDetail = makeMail(null, AT);
    const savedTexts: Array<string> = [];
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(memoryBacking(), StoredMailDraftSchema),
      readMail: () => currentMail,
      saveDraft: async (_mailRef, input) => {
        savedTexts.push(input.reply.text);
        if (savedTexts.length === 1) {
          await firstSaveGate;
          return {
            _tag: "Success",
            value: { outcome: "saved", draft: { savedAt: t1, reply: input.reply } },
          };
        }
        return {
          _tag: "Success",
          value: { outcome: "saved", draft: { savedAt: t2, reply: input.reply } },
        };
      },
      saveAfterMs: 400,
    });

    await drafts.hydrate();
    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "First hanging edit" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(savedTexts).toEqual(["First hanging edit"]);

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Edited after hang" }));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(savedTexts).toEqual(["First hanging edit"]);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(400);
    expect(savedTexts).toEqual(["First hanging edit", "Edited after hang"]);
    expect(drafts.getLocal(ref)?.basedOn).toBe(t2);
    expect(drafts.getLocal(ref)?.unsaved).toBe(false);

    releaseFirstSave();
    await Promise.resolve();
    await Promise.resolve();
    expect(drafts.getLocal(ref)?.basedOn).toBe(t2);
    expect(drafts.readMailDraft(ref).text).toBe("Edited after hang");

    drafts.dispose();
  });

  it("runs the 2-second save wait before prompting for a signature, keeps the draft on cancel, and lets subsequent edits save", async () => {
    vi.useFakeTimers();
    const t1 = IsoDateTime.make("2026-12-25T20:01:00.000Z");
    const t2 = IsoDateTime.make("2026-12-25T20:02:00.000Z");
    const t3 = IsoDateTime.make("2026-12-25T20:03:00.000Z");
    let currentMail: MailDetail = makeMail("Initial", t1);
    const saveCalls: Array<string> = [];
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let releaseSignConfirm!: (
      outcome:
        | { readonly _tag: "SigningFailed"; readonly message: string }
        | { readonly _tag: "Success"; readonly value: ReadonlyArray<OneMail> },
    ) => void;
    const signCalls: Array<ReadonlyArray<{ readonly basedOn?: string | null }>> = [];
    const posted: Array<OneMail> = [];

    const drafts = createMailDraftStore({
      kept: createKeptPerMail(memoryBacking(), StoredMailDraftSchema),
      readMail: () => currentMail,
      saveDraft: async (_mailRef, input) => {
        saveCalls.push(input.reply.text);
        if (saveCalls.length === 1) {
          await firstSaveGate;
          return {
            _tag: "Success",
            value: { outcome: "saved", draft: { savedAt: t2, reply: input.reply } },
          };
        }
        currentMail = {
          ...currentMail,
          draft: { savedAt: t3, reply: input.reply },
        };
        return {
          _tag: "Success",
          value: { outcome: "saved", draft: { savedAt: t3, reply: input.reply } },
        };
      },
      saveAfterMs: 400,
    });
    const sender = createMailSender({
      unclearSends: createKeptPerMail(memoryBacking(), UnclearSendSchema),
      unclearBatchSends: createKeptPerMail(memoryBacking(), UnclearBatchSendSchema),
      newId: () => uuidOf(920),
      withMarkedCopies: async ({ reply }) => reply,
      signReplies: async (_env, entries) => {
        signCalls.push(entries.map(({ basedOn }) => ({ basedOn })));
        return await new Promise((resolve) => {
          releaseSignConfirm = resolve;
        });
      },
      postReply: async () => ({ _tag: "Success", value: HELD }),
      postReplyBatch: async (_env, mails) => {
        posted.push(...mails);
        return { _tag: "Success", value: HELD };
      },
      readMail: async () => currentMail,
      postDone: async () => ({ _tag: "Success", value: HELD }),
      postDelay: async () => ({ _tag: "Success", value: undefined }),
      postUndo: async () => ({ _tag: "Success", value: undefined }),
      draftBasedOn: (mailRef, mail) => drafts.mailDraftBasedOn(mailRef, mail),
      awaitInFlightDraftSave: (mailRef) => drafts.awaitInFlightMailDraftSave(mailRef),
      clearSentDraft: (mailRef, mail, sentReply, basedOn) =>
        drafts.clearSentMailDraft(mailRef, mail, sentReply, basedOn),
      putBackUndone: (mailRef, undone) => drafts.putBackUndoneMail(mailRef, undone),
      onSendStateChange: (mailRef, state) => drafts.setSendState(mailRef, state),
      schedule: () => 0 as unknown as ReturnType<typeof setTimeout>,
    });

    await drafts.hydrate();
    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Before sign" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(saveCalls).toEqual(["Before sign"]);

    const firstAttempt = sender.sendMailReply(ref, currentMail, 1, drafts.readMailDraft(ref));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(signCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(signCalls).toEqual([[{ basedOn: t1 }]]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(posted).toHaveLength(0);

    releaseSignConfirm({ _tag: "SigningFailed", message: "Touch ID canceled" });
    expect(await firstAttempt).toEqual({
      state: "signing_failed",
      message: "Touch ID canceled",
    });
    expect(posted).toHaveLength(0);
    expect(drafts.readMailDraft(ref).text).toBe("Before sign");

    drafts.changeMailDraft(ref, (reply) => ({ ...reply, text: "Edited after cancel" }));
    await vi.advanceTimersByTimeAsync(400);
    expect(saveCalls).toEqual(["Before sign", "Edited after cancel"]);
    expect(drafts.getLocal(ref)?.basedOn).toBe(t3);

    releaseFirstSave();
    await Promise.resolve();
    await Promise.resolve();
    expect(drafts.getLocal(ref)?.basedOn).toBe(t3);
    expect(drafts.readMailDraft(ref).text).toBe("Edited after cancel");

    const retryAttempt = sender.sendMailReply(
      ref,
      currentMail,
      1,
      drafts.readMailDraft(ref),
      false,
      false,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(signCalls).toEqual([[{ basedOn: t1 }], [{ basedOn: t3 }]]);
    releaseSignConfirm({
      _tag: "Success",
      value: [
        {
          mailId: ref.mailId,
          messageId: MailMessageId.make(uuidOf(921)),
          lastSeen: 1,
          reply: drafts.readMailDraft(ref),
          basedOn: t3,
        },
      ],
    });
    expect(await retryAttempt).toEqual({ state: "sent" });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.basedOn).toBe(t3);

    drafts.dispose();
  });
});
