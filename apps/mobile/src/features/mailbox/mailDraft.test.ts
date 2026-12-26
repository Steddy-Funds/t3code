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
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createMailDraftStore, StoredMailDraftSchema } from "./mailDraftCore";
import { createMailSender, type OneMail, UnclearSendSchema } from "./mailSendCore";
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
        return { _tag: "Success" };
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
      clearSentDraft: (mailRef, mail) => drafts.clearSentMailDraft(mailRef, mail),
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
      saveDraft: async () => {
        saves += 1;
        return { _tag: "Success" };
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
        return { _tag: "Success" };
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
        return { _tag: "Success" };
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
        return { _tag: "Success" };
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
        return { _tag: "Success" };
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
});
