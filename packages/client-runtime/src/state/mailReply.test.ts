import {
  MailFileHash,
  MailMessageId,
  type MailReply,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { answeredMailQuestions, isPolicyOnlyReply, mailQuestionsAreRows } from "./mailQuestions.ts";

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

describe("policy agent questions", () => {
  const agentQ = {
    id: "deploy",
    header: "Deploy",
    question: "Ship to staging?",
    options: [{ label: "Yes" }, { label: "No" }],
  };
  const secondAgentQ = {
    id: "notify",
    header: "Notify",
    question: "Post in Slack?",
    options: [{ label: "Yes" }, { label: "No" }],
  };
  const policyQ = {
    id: "standing-rule",
    header: "Standing rule",
    question: "Allow staging deploys without asking next time?",
    options: [{ label: "Always" }, { label: "Ask me" }],
    askedBy: "policy_agent" as const,
  };

  it("never collapses a policy agent question into compact rows", () => {
    expect(mailQuestionsAreRows([agentQ, secondAgentQ])).toBe(true);
    expect(mailQuestionsAreRows([agentQ, policyQ])).toBe(false);
    expect(mailQuestionsAreRows([policyQ, { ...policyQ, id: "second-rule" }])).toBe(false);
  });

  it("attaches an answered policy question only to the latest agent message before the answer", () => {
    const first = agent(1, { questions: [agentQ, policyQ] });
    const pushback = user(2, "Wait a minute");
    const followUp = agent(3, { questions: [policyQ] });
    const policyReply: UserMailMessage = {
      ...user(4, ""),
      reply: { ...EMPTY_MAIL_REPLY, answers: { [policyQ.id]: { picked: ["Always"] } } },
    };
    const messages = [first, pushback, followUp, policyReply];
    expect(answeredMailQuestions(first, messages)).toEqual([]);
    expect(answeredMailQuestions(followUp, messages)).toEqual([
      { question: policyQ, answer: { picked: ["Always"] } },
    ]);
  });

  it("distinguishes policy-only replies from replies that also go to the sending agent", () => {
    const messages = [agent(1, { questions: [agentQ, policyQ] })];
    const policyAnswer: MailReply = {
      ...EMPTY_MAIL_REPLY,
      answers: { [policyQ.id]: { picked: ["Always"] } },
    };
    const policyComment: MailReply = {
      ...EMPTY_MAIL_REPLY,
      comments: [
        {
          id: TrimmedNonEmptyString.make("c-1"),
          seq: 1,
          text: "Only for read-only deploys.",
          on: { what: "question", question: policyQ.id },
        },
      ],
    };
    const file = {
      sha256: MailFileHash.make("b".repeat(64)),
      name: "note.txt",
      mimeType: "text/plain",
      bytes: 12,
    };

    expect(isPolicyOnlyReply(messages, policyAnswer)).toBe(true);
    expect(isPolicyOnlyReply(messages, policyComment)).toBe(true);
    expect(isPolicyOnlyReply(messages, EMPTY_MAIL_REPLY)).toBe(false);
    expect(isPolicyOnlyReply(messages, { ...policyAnswer, text: "Also ship it" })).toBe(false);
    expect(
      isPolicyOnlyReply(messages, {
        ...policyAnswer,
        action: { id: "ship", label: "Ship" },
      }),
    ).toBe(false);
    expect(isPolicyOnlyReply(messages, { ...policyAnswer, files: [file] })).toBe(false);
    expect(
      isPolicyOnlyReply(messages, {
        ...policyAnswer,
        answers: { ...policyAnswer.answers, [agentQ.id]: { picked: ["Yes"] } },
      }),
    ).toBe(false);
    expect(
      isPolicyOnlyReply(messages, {
        ...policyAnswer,
        comments: [
          {
            id: TrimmedNonEmptyString.make("c-2"),
            seq: 1,
            text: "Clarify staging",
            on: { what: "question", question: agentQ.id },
          },
        ],
      }),
    ).toBe(false);
  });
});
