import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { MailFileHash } from "./baseSchemas.ts";
import {
  MailboxSnapshot,
  MailDetail,
  MailDraft,
  MailMessageView,
  type MailQuestion,
  mailAsks,
  mailOpenAsks,
  MailReplyInput,
  mailReplyProblem,
  MailSaidDraft,
  MailUserMessage,
  mailWriteBackProblem,
  withoutPrediction,
} from "./mailbox.ts";
import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailReply,
} from "./mailReply.ts";

const option = (label: string) => ({ label });
const question = (fields: Partial<MailQuestion> = {}): MailQuestion => ({
  id: "q",
  header: "Ship",
  question: "Which ones?",
  options: [option("A"), option("B"), option("C")],
  ...fields,
});
const row = { id: "r", title: "Types", state: "passed" };
const card = (full: object) => ({
  title: "Checks",
  preview: { show: "bullets", bullets: ["All of them ran"] },
  full,
});

describe("a mail draft", () => {
  const decode = Schema.decodeUnknownSync(MailDraft);
  const draft = { title: "Ship it?", body: "", kind: "decision", questions: [question()] };

  it.each([
    [
      "a question nobody can answer",
      { questions: [question({ options: [] })] },
      "allowCustomAnswer: true",
    ],
    ["an update the user didn't ask for", { kind: "update", questions: [] }, "userAskedIn"],
    ["two questions with one id", { questions: [question(), question()] }, "share the id"],
    [
      "a combined answer to a question it doesn't ask",
      { combined: [{ label: "Yes", answers: { other: "A" } }] },
      "doesn't ask",
    ],
    ["a time without its offset", { deliverAt: "2026-12-27T08:00:00" }, "offset"],
    [
      "two files of one name",
      { files: [{ path: "/a/q.png" }, { path: "/b/q.png" }] },
      'Two files are called "q.png"',
    ],
    [
      "a phone version that isn't there",
      { files: [{ path: "/a/q.png", mobile: "phone.png" }] },
      'The file "q.png" names the file "phone.png"',
    ],
    [
      "a picture that is its own phone version",
      { files: [{ path: "/a/q.png", mobile: "q.png" }] },
      "names itself",
    ],
    [
      "a document without its file",
      { documents: [{ title: "Plan", file: "plan.md" }] },
      'The document "Plan" names the file "plan.md"',
    ],
    [
      "a document that isn't a Markdown file",
      {
        files: [{ path: "/a/report.pdf" }],
        documents: [{ title: "Report", file: "report.pdf" }],
      },
      'The document "Report" names "report.pdf", which isn\'t a Markdown file',
    ],
    [
      "an HTML page listed as a document",
      {
        files: [{ html: "<p>Hi</p>", name: "page.md", title: "Page", height: 200 }],
        documents: [{ title: "Page", file: "page.md" }],
      },
      'The document "Page" names "page.md", which is an HTML page',
    ],
    [
      "the same file listed twice in documents",
      {
        files: [{ path: "/a/plan.md" }],
        documents: [
          { title: "First", file: "plan.md" },
          { title: "Second", file: "plan.md" },
        ],
      },
      'The file "plan.md" is listed more than once in `documents`',
    ],
    [
      "a card without its file",
      { cards: { shots: card({ preset: "gallery", pictures: ["one.png"] }) } },
      'The card "shots" names the file "one.png"',
    ],
    [
      "a card that names a picture by its path",
      { cards: { shots: card({ preset: "gallery", pictures: ["/work/shots/one.png"] }) } },
      '"/work/shots/one.png" is a path. Put the path of every file into `files`, such as {"path":"/work/shots/one.png"}, and only its name here: "one.png".',
    ],
    [
      "a document that names a folder",
      { documents: [{ title: "Plans", file: "docs/" }] },
      "without a folder",
    ],
    [
      "several files it doesn't have, all named at once",
      {
        files: [{ path: "/a/one.png" }],
        documents: [{ title: "Plan", file: "plan.md" }],
        cards: { shots: card({ preset: "gallery", pictures: ["one.png", "two.png"] }) },
      },
      'Add these to `files`, each with its `path`: "plan.md", "two.png".',
    ],
    [
      "a question on a card that isn't there",
      { questions: [question({ card: "constructor" })] },
      'names the card "constructor"',
    ],
    [
      "a question whose picture isn't there",
      { questions: [question({ icon: { picture: "logo.png" } })] },
      'The question "q" names the file "logo.png"',
    ],
    [
      "a logo that is an address on this network",
      { questions: [question({ icon: { logo: "192.168.1.10" } })] },
      "a domain",
    ],
    [
      "two actions with one id",
      {
        actions: [
          { id: "go", label: "Go" },
          { id: "go", label: "Stop" },
        ],
      },
      'Two actions share the id "go"',
    ],
    [
      "two rows with one id",
      { cards: { checks: card({ preset: "results", rows: [row, row] }) } },
      'Two rows of the card "checks"',
    ],
    [
      "a card that nothing links",
      { cards: { checks: card({ preset: "results", rows: [row] }) } },
      'The card "checks" isn\'t linked',
    ],
    [
      "a card mentioned only in code or as an image",
      {
        body: "See `[Checks](card:checks)` and ![Checks](card:checks)",
        cards: { checks: card({ preset: "results", rows: [row] }) },
      },
      'The card "checks" isn\'t linked',
    ],
    [
      "a preview listing the same picture twice",
      {
        body: "See [Shots](card:shots)",
        files: [{ path: "/a/one.png" }],
        cards: {
          shots: {
            title: "Shots",
            preview: { show: "pictures", pictures: ["one.png", "one.png"] },
            full: { preset: "gallery", pictures: ["one.png"] },
          },
        },
      },
      'The card "shots" lists the picture "one.png" twice in its preview',
    ],
    [
      "a gallery card listing the same picture twice",
      {
        body: "See [Shots](card:shots)",
        files: [{ path: "/a/one.png" }],
        cards: { shots: card({ preset: "gallery", pictures: ["one.png", "one.png"] }) },
      },
      'The card "shots" lists the picture "one.png" twice',
    ],
    [
      "a before_after pair comparing a file with itself",
      {
        body: "See [Diff](card:diff)",
        files: [{ path: "/a/one.png" }],
        cards: {
          diff: card({ preset: "before_after", pairs: [{ before: "one.png", after: "one.png" }] }),
        },
      },
      'The card "diff" compares "one.png" with itself',
    ],
    ["a day that doesn't exist", { deliverAt: "2026-02-30T08:00:00Z" }, "offset"],
    [
      "a file name with a folder",
      { files: [{ path: "/work/q1.png", name: "charts/q1.png" }] },
      "without a folder",
    ],
  ])("is refused with %s", (_name, fields, message) => {
    expect(() => decode({ ...draft, ...fields })).toThrow(message);
  });

  it("accepts a card linked from the body or named by a question", () => {
    const checks = card({ preset: "results", rows: [row] });
    expect(
      decode({ ...draft, body: "See [Checks](card:checks).", cards: { checks } }).cards,
    ).toBeDefined();
    expect(
      decode({
        ...draft,
        questions: [question({ card: "checks" })],
        cards: { checks },
      }).cards,
    ).toBeDefined();
  });

  it.each([
    ["no question", {}, {}, "answers no question"],
    ["a value no option has", {}, { q: "Z" }, "isn't one of its options"],
    [
      "a label where the option has a value",
      { options: [{ label: "Yes", value: "yes" }] },
      { q: "Yes" },
      "isn't one of its options",
    ],
    ["two options of a question that takes one", {}, { q: ["A", "B"] }, "exactly one"],
    ["one option twice", { multiSelect: true }, { q: ["A", "A"] }, "twice"],
    ["too few options", { multiSelect: true, minSelections: 2 }, { q: ["A"] }, "at least 2"],
  ])("is refused with a combined answer that picks %s", (_name, fields, answers, message) => {
    const combined = [{ label: "All", answers }];
    expect(() => decode({ ...draft, questions: [question(fields)], combined })).toThrow(message);
  });

  it("may combine several options, or none of them", () => {
    const several = question({ multiSelect: true, minSelections: 2 });
    for (const picked of [["A", "C"], []]) {
      const combined = [{ label: "All", answers: { q: picked } }];
      expect(decode({ ...draft, questions: [several], combined }).combined).toEqual(combined);
    }
  });

  it("carries its time so that sorting it as text sorts it as an instant", () => {
    expect(decode({ ...draft, deliverAt: "2026-12-27T08:00:00-05:00" }).deliverAt).toBe(
      "2026-12-27T13:00:00.000Z",
    );
  });

  it("may leave the answer to the user's own words", () => {
    const open = question({ options: [], allowCustomAnswer: true });
    expect(decode({ ...draft, questions: [open] }).questions).toEqual([open]);
  });

  it("accepts .md and .markdown documents case-insensitively", () => {
    const documents = [
      { title: "Plan", file: "plan.MD" },
      { title: "Notes", file: "notes.markdown" },
    ];
    expect(
      decode({
        ...draft,
        files: [{ path: "/a/plan.MD" }, { path: "/a/notes.markdown" }],
        documents,
      }).documents,
    ).toEqual(documents);
  });
});

it("holds what the agent writes back to the same rules for questions and documents", () => {
  const decode = Schema.decodeUnknownSync(MailSaidDraft);
  expect(decode({ body: "As you said." })).toEqual({ body: "As you said." });
  expect(() => decode({ body: "", questions: [question({ options: [] })] })).toThrow(
    "allowCustomAnswer: true",
  );
  expect(() =>
    decode({
      body: "",
      files: [{ path: "/a/shot.png" }],
      documents: [{ title: "Shot", file: "shot.png" }],
    }),
  ).toThrow("isn't a Markdown file");
  expect(() =>
    decode({
      body: "",
      files: [{ path: "/a/plan.md" }],
      documents: [
        { title: "One", file: "plan.md" },
        { title: "Two", file: "plan.md" },
      ],
    }),
  ).toThrow("listed more than once");
});

describe("what the agent writes back", () => {
  const both = { label: "Yes to both", answers: { q: "A", r: "A" } };
  const first = { questions: [question(), question({ id: "r" })], combined: [both] };

  it("may not ask under an id the mail has used, even two messages ago", () => {
    const reused = { questions: [question({ question: "Which region?" })] };
    const other = { questions: [question({ id: "s" })] };
    expect(mailWriteBackProblem([first], reused)).toContain('already has a question "q"');
    expect(mailWriteBackProblem([first, other], reused)).toContain('already has a question "q"');
    expect(mailWriteBackProblem([first], other)).toBeNull();
  });

  it("takes the old combined answers away with the questions it replaces", () => {
    const next = question({ id: "s" });
    expect(mailAsks([first, {}])).toMatchObject(first);
    expect(mailAsks([first, { questions: [next] }])).toMatchObject({
      questions: [next],
      combined: [],
    });
    expect(mailAsks([first, { questions: [] }])).toMatchObject({ questions: [], combined: [] });
  });

  it("keeps the actions and the panel until it gives others or takes them away", () => {
    const offer = {
      actions: [{ id: "go", label: "Go on" }],
      panel: { title: "Budget", height: 200, page: { file: "budget.html" } },
    };
    expect(mailAsks([offer, {}])).toMatchObject(offer);
    expect(mailAsks([offer, { actions: [], panel: null }])).toMatchObject({
      actions: [],
      panel: null,
    });
  });

  it("may only combine answers to questions still asked", () => {
    const next = { questions: [question({ id: "s" })] };
    expect(mailWriteBackProblem([first], { combined: [both] })).toBeNull();
    expect(mailWriteBackProblem([first, next], { combined: [both] })).toContain("doesn't ask");
  });
});

describe("the user's reply", () => {
  const reply = (fields: Partial<MailReply>): MailReply => ({
    text: "",
    answers: {},
    comments: [],
    files: [],
    ...fields,
  });
  const file = (name: string) => ({
    sha256: MailFileHash.make("0".repeat(64)),
    name,
    mimeType: "image/png",
    bytes: 1,
  });
  const asked = {
    by: "agent",
    seq: 1,
    questions: [
      question(),
      question({ id: "many", multiSelect: true, minSelections: 2 }),
      question({ id: "own", options: [], allowCustomAnswer: true }),
    ],
    combined: [{ label: "All A", answers: { q: "A", many: ["A", "B"] } }],
    actions: [{ id: "go", label: "Go on" }],
    files: [file("shot.png")],
  } as const;
  const comment = (on: MailReply["comments"][number]["on"], seq = 1) =>
    reply({ comments: [{ id: "c", text: "Too small", seq, on }] });
  const pin = { what: "picture", file: "shot.png", x: 0.5, y: 0.5, pin: 1 } as const;

  it.each<[string, MailReply]>([
    ["only words", reply({ text: "Later." })],
    ["one of the options", reply({ answers: { q: { picked: ["A"] } } })],
    ["none of several options", reply({ answers: { many: { picked: [] } } })],
    ["the user's own words", reply({ answers: { own: { typed: "Friday" } } })],
    ["an action on offer", reply({ action: { id: "go", label: "Go on" } })],
    [
      "a pin with its marked copy",
      { ...comment({ ...pin, marked: "m.png" }), files: [file("m.png")] },
    ],
  ])("may be %s", (_name, sent) => {
    expect(mailReplyProblem([asked], sent)).toBeNull();
  });

  it.each<[string, MailReply, string]>([
    ["nothing at all", reply({ text: "  " }), "nothing in it"],
    ["an action nobody offered", reply({ action: { id: "go", label: "Pay" } }), "isn't offered"],
    ["an answer to no question", reply({ answers: { x: { picked: ["A"] } } }), "isn't open"],
    ["none of one option", reply({ answers: { q: { picked: [] } } }), "exactly one"],
    ["too few options", reply({ answers: { many: { picked: ["A"] } } }), "at least 2"],
    [
      "words where only options count",
      reply({ answers: { q: { typed: "D" } } }),
      "only its options",
    ],
    ["a blank answer", reply({ answers: { own: { typed: " " } } }), "is blank"],
    ["a comment on the user's own message", comment(pin, 2), "isn't one from the agent"],
    ["a pin on no picture", comment({ ...pin, file: "other.png" }), "doesn't have"],
    ["a pin whose marked copy is missing", comment({ ...pin, marked: "m.png" }), "marked copy"],
    ["a comment on no row", comment({ what: "result", card: "c", row: "r" }), "doesn't have"],
    ["a comment on no question", comment({ what: "question", question: "x" }), "never asked"],
    ["two files of one name", reply({ files: [file("m.png"), file("m.png")] }), "two files"],
    [
      "more words than a thread takes, comments included",
      {
        ...comment(pin),
        text: "a".repeat(MAIL_REPLY_MAX_CHARS),
      },
      "is the most",
    ],
    [
      "a comment longer than one may be",
      reply({
        comments: [{ id: "c", text: "a".repeat(MAIL_COMMENT_MAX_CHARS + 1), seq: 1, on: pin }],
      }),
      "a comment",
    ],
    [
      "an answer longer than one may be",
      reply({ answers: { own: { typed: "a".repeat(MAIL_COMMENT_MAX_CHARS + 1) } } }),
      "characters",
    ],
    [
      "more comments than it may hold",
      reply({
        comments: Array.from({ length: MAIL_REPLY_MAX_COMMENTS + 1 }, (_, index) => ({
          id: `c${index}`,
          text: "",
          seq: 1,
          on: pin,
        })),
      }),
      "comments",
    ],
  ])("is refused with %s", (_name, sent, problem) => {
    expect(mailReplyProblem([asked, { by: "user", reply: reply({ text: "Hi" }) }], sent)).toContain(
      problem,
    );
  });

  it("reads the same on a client, from the messages it gets", () => {
    const shown = decodeView({
      ...asked,
      id: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e3f",
      at: "2026-12-25T00:00:00.000Z",
      body: "",
      files: asked.files.map((each) => ({ ...each, state: "here" })),
    });
    expect(mailReplyProblem([shown], reply({ action: { id: "go", label: "Go on" } }))).toBeNull();
  });

  it("answers a mail once in one send", () => {
    const one = {
      mailId: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e3f",
      messageId: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e40",
      lastSeen: 1,
      reply: reply({ text: "Hi" }),
    };
    const again = { ...one, messageId: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e41" };
    expect(() => decodeReply({ surface: "web", mails: [one, again] })).toThrow("twice");
  });

  it("closes the questions it answers, and every combined answer that names one", () => {
    const answered = { by: "user", reply: reply({ answers: { q: { picked: ["A"] } } }) } as const;
    const open = mailOpenAsks([asked, answered]);
    expect(open.questions.map(({ id }) => id)).toEqual(["many", "own"]);
    expect(open.combined).toEqual([]);
    expect(mailReplyProblem([asked, answered], answered.reply)).toContain("isn't open");
  });

  it("is never told by a client that it is one of a bundle", () => {
    const sent: unknown = {
      surface: "web",
      mails: [
        {
          mailId: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e3f",
          messageId: "7b0c2f0e-4d5a-4a63-9c0f-0a7d1c1b2e40",
          lastSeen: 1,
          reply: reply({ text: "Hi" }),
          bundle: { mails: 2, row: 1 },
        },
      ],
    };
    expect(decodeReply(sent).mails[0]).not.toHaveProperty("bundle");
    expect(MailUserMessage.fields).toHaveProperty("bundle");
  });
});

const decodeView = Schema.decodeUnknownSync(MailMessageView);
const decodeReply = Schema.decodeUnknownSync(MailReplyInput);
const snapshot = Schema.decodeUnknownSync(MailboxSnapshot);

it("keeps the queue readable when one icon is of a kind this client doesn't know", () => {
  const known = { kind: "emoji", emoji: "📬" };
  const queue: unknown = {
    now: "2026-12-25T00:00:00.000Z",
    mails: [],
    newIcons: { a: known, b: { kind: "hologram" } },
    counts: { open: 0, incoming: 0 },
    closedRevision: 0,
    stuck: [],
  };
  expect(snapshot(queue).newIcons).toEqual({ a: known, b: null });
});

it("never sends a client the agent's prediction with an open question", () => {
  const questions = Schema.encodeUnknownSync(MailDetail.fields.questions);
  const guessed = question({ predicted: "A" });
  expect(() => questions([guessed])).toThrow();
  expect(questions([withoutPrediction(guessed)])).toEqual([question()]);
});
