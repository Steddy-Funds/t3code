import { MailFileHash, MailId, MailMessageId, type MailReply } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mailPanelForReply, resolveComposerPanel, withoutPanelFile } from "./composerPanel.ts";

import {
  type AgentMailMessage,
  editedMailDraft,
  EMPTY_MAIL_REPLY,
  freeFileName,
  type LocalMailDraft,
  type MailMessages,
  mailChips,
  mailDraftAfterSave,
  mailDraftReply,
  mailFileNamesInUse,
  mailTakesDone,
  nextShownSeq,
  openMailReply,
  replyWithChip,
  restoredMailDraft,
  savingMailDraft,
  sentMailDraft,
  undoneMailDraft,
  type UserMailMessage,
} from "./mailReply.ts";

const at = "2026-12-25T12:00:00.000Z";

const messageId = (seq: number) =>
  MailMessageId.make(`00000000-0000-4000-8000-${`${seq}`.padStart(12, "0")}`);

const agent = (seq: number, said: Partial<AgentMailMessage> = {}): AgentMailMessage => ({
  id: messageId(seq),
  seq,
  at,
  by: "agent",
  body: "Words",
  files: [],
  ...said,
});

const user = (seq: number, text: string, lastSeen = seq - 1): UserMailMessage => ({
  id: messageId(seq),
  seq,
  at,
  by: "user",
  lastSeen,
  surface: "web",
  reply: { ...EMPTY_MAIL_REPLY, text },
  delivery: { reached: "not_yet" },
});

const later = (seconds: number) => `2026-12-25T12:00:${`${seconds}`.padStart(2, "0")}.000Z`;

const words = (text: string): MailReply => ({ ...EMPTY_MAIL_REPLY, text });

const mail = (messages: MailMessages, draft: string | null = null, savedAt = at) => ({
  messages,
  draft: draft === null ? null : { reply: words(draft), savedAt },
});

describe("which of the agent's messages are on screen", () => {
  it("keeps the shown panel while a replacement or a clear waits behind the draft", () => {
    const panel = { title: "First", height: 120, page: { file: "page.html" } };
    const first = agent(1, { panel });
    const kept = agent(2);
    const updated = agent(3, { panel: { ...panel, title: "New" } });
    const cleared = agent(4, { panel: null });
    const mail = { messages: [first, kept, updated, cleared] as const, panel: null };
    expect(mailPanelForReply(mail, [first, kept])).toEqual({ ...panel, seq: 1 });
    expect(mailPanelForReply(mail, [first, kept, updated])).toEqual({
      ...panel,
      title: "New",
      seq: 3,
    });
    expect(mailPanelForReply(mail, mail.messages)).toBeNull();
  });

  it("waits while a mail panel file is arriving and hides only page files matching the panel", () => {
    const hash = MailFileHash.make("c".repeat(64));
    const panel = { title: "Pick", height: 120, seq: 1, page: { file: "panel.html" } };
    const arriving = agent(1, {
      panel: { title: "Pick", height: 120, page: { file: "panel.html" } },
      files: [
        {
          name: "panel.html",
          state: "arriving",
          page: { title: "Pick", height: 120 },
          mimeType: "text/html",
          sha256: hash,
          bytes: 120,
        },
      ],
    });
    expect(
      resolveComposerPanel(panel, {
        id: MailId.make("00000000-0000-4000-8000-000000000099"),
        messages: [arriving],
      }),
    ).toEqual({ status: "arriving" });

    const nonPage = agent(1, {
      panel: { title: "Pick", height: 120, page: { file: "panel.html" } },
      files: [
        {
          name: "panel.html",
          state: "here",
          mimeType: "text/plain",
          sha256: hash,
          bytes: 40,
        },
      ],
    });
    expect(withoutPanelFile(nonPage).files).toHaveLength(1);
  });

  it.each([
    ["shows an answer at once in an empty composer", [agent(1), user(2, "Hi"), agent(3)], true, 3],
    ["holds it back while the user types", [agent(1), user(2, "Hi"), agent(3)], false, 1],
    ["holds back a second message on the user's own turn", [agent(1), agent(2)], true, 1],
    ["shows what the user read on another device", [agent(1), agent(2), user(3, "Hi")], false, 2],
  ] as const)("%s", (_, messages, composerEmpty, expected) => {
    expect(nextShownSeq(messages, 1, composerEmpty)).toBe(expected);
  });
});

describe("the draft", () => {
  const typed = (local: LocalMailDraft | undefined, on: ReturnType<typeof mail>, text: string) =>
    editedMailDraft(local, on, (reply) => ({ ...reply, text }));

  const saved = (local: LocalMailDraft, save = local, savedAt = later(1)) =>
    mailDraftAfterSave(savingMailDraft(local), save, {
      outcome: "saved",
      draft: { reply: save.reply, savedAt },
    });

  const refused = (local: LocalMailDraft, reply: MailReply, savedAt = later(9)) =>
    mailDraftAfterSave(savingMailDraft(local), local, {
      outcome: "newer_draft",
      draft: { reply, savedAt },
    });

  it("keeps the newest words while an older save of this device comes back", () => {
    const before = mail([agent(1)]);
    const first = typed(undefined, before, "one");
    const second = saved(typed(saved(first), before, "one two"), undefined, later(2));
    expect(mailDraftReply(second, mail([agent(1)], "one", later(1))).text).toBe("one two");
    const fromThePhone = mail([agent(1)], "from the phone", later(3));
    expect(mailDraftReply(second, fromThePhone).text).toBe("from the phone");
  });

  it("is saved, and known as this device's, when an older mailbox doesn't say what became of it", () => {
    const before = mail([agent(1)]);
    const local = savingMailDraft(typed(undefined, before, "one"));
    const known = mailDraftAfterSave(local, local, undefined);
    expect(known.unsaved).toBe(false);
    const more = typed(known, mail([agent(1)], "one", later(1)), "one two");
    expect(mailDraftReply(more, mail([agent(1)], "one", later(1))).text).toBe("one two");
  });

  it("is empty after a send, and its words don't return with the old copy", () => {
    const before = mail([agent(1)], "Ship it");
    const sent = sentMailDraft(before);
    expect(mailDraftReply(sent, before)).toEqual(EMPTY_MAIL_REPLY);
    expect(mailDraftReply(sent, mail([agent(1), user(2, "Ship it")])).text).toBe("");
    const undoneElsewhere = mail([agent(1)], "Ship it", "2026-12-25T12:00:09.000Z");
    expect(mailDraftReply(sent, undoneElsewhere).text).toBe("Ship it");
  });

  it("keeps words typed right after a send, equal ones too", () => {
    const before = mail([agent(1)], "ok");
    const next = typed(sentMailDraft(before), before, "ok");
    expect(next.newest).toBe(2);
    expect(mailDraftReply(next, mail([agent(1), user(2, "ok")])).text).toBe("ok");
  });

  it("drops what another device sent, and keeps what only this one has", () => {
    const before = mail([agent(1)]);
    const local = typed(undefined, before, "Ship it");
    const after = mail([agent(1), user(2, "Ship it")]);
    expect(mailDraftReply(saved(local), after).text).toBe("");
    expect(mailDraftReply(local, after).text).toBe("");
    const more = typed(local, before, "Ship it today");
    expect(mailDraftReply(more, after).text).toBe("Ship it today");
    const known = saved(more, { ...more, newest: 2 });
    expect(mailDraftReply(known, after).text).toBe("Ship it today");
  });

  it("gets an undone message back in front of newer words, without its action", () => {
    const reply = { ...words("First"), action: { id: "ship", label: "Ship" } };
    const on = mail([agent(1), { ...user(2, ""), reply }]);
    const undone = undoneMailDraft(typed(undefined, on, "Second"), on, {
      messageId: messageId(2),
      reply,
    });
    expect(undone.reply).toEqual(words("First\n\nSecond"));
    expect(undone.newest).toBe(1);
  });

  it("never brings an action back that the user took back, on another device either", () => {
    const reply = { ...words("Not yet"), action: { id: "ship", label: "Ship" } };
    const undoneElsewhere = { messages: [agent(1)], draft: { reply, savedAt: at } };
    expect(mailDraftReply(undefined, undoneElsewhere)).toEqual(words("Not yet"));
    expect(typed(undefined, undoneElsewhere, "Wait").reply).toEqual(words("Wait"));
  });

  it("stays through any number of saves, though the mail still has the draft it began with", () => {
    const on = mail([agent(1)], "Old");
    let local = typed(undefined, on, "0");
    for (let save = 1; save <= 30; save += 1) {
      local = saved(local, undefined, later(save));
      expect(mailDraftReply(local, on).text).toBe(`${save - 1}`);
      local = typed(local, on, `${save}`);
    }
  });

  it("shows an undone message at once, and only once when it is undone twice", () => {
    const on = mail([agent(1), user(2, "Hello")]);
    const undo = { messageId: messageId(2), reply: words("Hello") };
    const undone = undoneMailDraft(undefined, on, undo);
    expect(mailDraftReply(undone, on).text).toBe("Hello");
    expect(mailDraftReply(typed(undone, on, "Hello you"), on).text).toBe("Hello you");
    expect(undoneMailDraft(undefined, mail([agent(1)], "Hello"), undo).reply.text).toBe("Hello");
  });

  it.each([
    ["the longer of two versions", "half a sen", "half a sentence", "half a sentence"],
    ["both, when they differ", "from here", "from the phone", "from the phone\n\nfrom here"],
  ])("brings back after a reload %s", (_, here, there, expected) => {
    const restored = restoredMailDraft({ reply: words(here), newest: 1, basedOn: null });
    const on = mail([agent(1)], there);
    expect(mailDraftReply(restored, on).text).toBe(expected);
    expect(typed(restored, on, "next").reply.text).toBe("next");
    expect(mailDraftReply(restored, mail([agent(1)])).text).toBe(here);
  });

  const comment = (id: string, text: string): MailReply["comments"][number] => ({
    id,
    text,
    seq: 1,
    on: { what: "question", question: "colour" },
  });
  const picked = (label: string) => ({ picked: [label] });

  it("loses nothing of either device when another one saved first", () => {
    const base = {
      ...words("Hello"),
      answers: { colour: picked("Red"), size: picked("Small") },
      comments: [comment("a", "one"), comment("b", "two")],
    };
    const on = { messages: [agent(1)], draft: { reply: base, savedAt: at } };
    const ours = editedMailDraft(undefined, on, (reply) => ({
      ...reply,
      text: "Hello there",
      answers: { ...reply.answers, size: picked("Large") },
      comments: [comment("a", "one"), comment("c", "three")],
    }));
    const theirs = {
      ...words("Hello"),
      answers: { colour: picked("Blue"), size: picked("Small"), when: picked("Now") },
      comments: [comment("a", "one, but shorter"), comment("b", "two")],
    };
    const merged = {
      ...words("Hello there"),
      answers: { colour: picked("Blue"), size: picked("Large"), when: picked("Now") },
      comments: [comment("a", "one, but shorter"), comment("c", "three")],
    };
    const newer = { messages: [agent(1)], draft: { reply: theirs, savedAt: later(9) } };
    expect(mailDraftReply(ours, newer)).toEqual(merged);
    const after = refused(ours, theirs);
    expect(after).toMatchObject({ reply: merged, unsaved: true, basedOn: later(9) });
    expect(editedMailDraft(ours, newer, (reply) => reply)).toMatchObject({
      reply: merged,
      basedOn: later(9),
    });
  });

  it("puts what was typed before the mail was loaded beside the draft it didn't know", () => {
    const typedFirst = editedMailDraft(undefined, null, () => words("from here"));
    expect(typedFirst.basedOn).toBeNull();
    const after = refused(typedFirst, words("from the phone"));
    expect(after.reply.text).toBe("from the phone\n\nfrom here");
  });

  it("takes its own save back when the answer to it was lost", () => {
    const on = mail([agent(1)]);
    const sent = savingMailDraft(typed(undefined, on, "Hello world"));
    const shorter = typed(sent, on, "Hello");
    const after = refused(shorter, words("Hello world"));
    expect(after).toMatchObject({ reply: words("Hello"), unsaved: true, basedOn: later(9) });
  });

  it("rests when another device already has all of it, so two of them don't save in turn", () => {
    const on = mail([agent(1)]);
    const local = typed(undefined, on, "Hello");
    expect(refused(local, words("Hello world"))).toMatchObject({
      reply: words("Hello world"),
      unsaved: false,
    });
  });

  it("stays unsaved until this device has read the message another one sent", () => {
    const on = mail([agent(1)]);
    const local = typed(undefined, on, "And the shed");
    const after = mailDraftAfterSave(savingMailDraft(local), local, {
      outcome: "already_sent",
      draft: null,
    });
    expect(after.unsaved).toBe(true);
    const read = mail([agent(1), user(2, "Ship it")]);
    expect(mailDraftReply(after, read).text).toBe("And the shed");
  });

  it("names a new picture apart from those of earlier messages, so an undo never brings two of one name", () => {
    const image = {
      sha256: MailFileHash.make("a".repeat(64)),
      name: "image.png",
      mimeType: "image/png",
      bytes: 9,
    };
    const sent = user(2, "Look");
    const messages = [agent(1), { ...sent, reply: { ...sent.reply, files: [image] } }];
    const taken = mailFileNamesInUse(messages, EMPTY_MAIL_REPLY);
    expect(freeFileName("image.png", taken)).toBe("image-2.png");
    expect(freeFileName("notes", taken)).toBe("notes");
  });
});

it("sends a combined answer over what was picked, with the words beside it", () => {
  const question = (id: string) => ({
    id,
    header: id,
    question: `${id}?`,
    options: [{ label: "Yes" }, { label: "No" }],
    multiSelect: false,
  });
  const messages = [
    agent(1, {
      questions: [question("cert"), question("alerts")],
      combined: [{ label: "Yes to both", answers: { cert: "Yes", alerts: "Yes" } }],
    }),
  ];
  const [chip] = mailChips(messages);
  const draft = {
    ...words("Go"),
    answers: { cert: { picked: ["No"] }, gone: { picked: ["Yes"] } },
  };
  const open = openMailReply(draft, messages[0]!.questions!);
  expect(replyWithChip(open, chip!)).toEqual({
    ...words("Go"),
    answers: { cert: { picked: ["Yes"] }, alerts: { picked: ["Yes"] } },
  });
});

describe("closing a mail with Done", () => {
  const action = { id: "ship", label: "Ship it" };
  const question = {
    id: "when",
    header: "When",
    question: "When?",
    options: [{ label: "Now" }, { label: "Later" }],
    allowCustomAnswer: false,
    required: true,
  };
  it.each([
    ["a mail that asks nothing", [agent(1)], true],
    ["a mail with an action", [agent(1, { actions: [action] })], false],
    ["a mail with a question", [agent(1, { questions: [question] })], false],
    [
      "new actions after the user pushed back",
      [agent(1, { actions: [action] }), user(2, "Too much"), agent(3, { actions: [action] })],
      false,
    ],
    [
      "an action the user already answered",
      [agent(1, { actions: [action] }), user(2, "Not yet"), agent(3)],
      true,
    ],
  ])("%s", (_, messages, expected) => {
    expect(mailTakesDone({ status: { state: "open" }, messages })).toBe(expected);
    expect(
      mailTakesDone({
        status: { state: "delayed", until: "2026-12-25T15:00:00.000Z" },
        messages,
      }),
    ).toBe(expected);
  });
});
