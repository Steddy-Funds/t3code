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
  mailDraftReply,
  mailFileNamesInUse,
  mailTakesDone,
  nextShownSeq,
  openMailReply,
  replyWithChip,
  restoredMailDraft,
  savedMailDraft,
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

  it("keeps the newest words while an older save of this device comes back", () => {
    const before = mail([agent(1)]);
    const first = typed(undefined, before, "one");
    const second = typed(savedMailDraft(first, first), before, "one two");
    const saved = savedMailDraft(second, second);
    expect(mailDraftReply(saved, mail([agent(1)], "one")).text).toBe("one two");
    expect(mailDraftReply(saved, mail([agent(1)], "from the phone")).text).toBe("from the phone");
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
    expect(mailDraftReply(savedMailDraft(local, local), after).text).toBe("");
    expect(mailDraftReply(local, after).text).toBe("");
    const more = typed(local, before, "Ship it today");
    expect(mailDraftReply(more, after).text).toBe("Ship it today");
    const saved = savedMailDraft(more, { reply: more.reply, newest: 2 });
    expect(mailDraftReply(saved, after).text).toBe("Ship it today");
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
      local = savedMailDraft(local, local);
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
