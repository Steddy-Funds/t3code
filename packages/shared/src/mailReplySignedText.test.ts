import {
  MailId,
  MailMessageId,
  type MailAgentMessage,
  type MailReply,
  type MailCommentTarget,
  MailFileHash,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  composeSignedMailReply,
  computeMailReplyAskSha256,
  computeMailReplyContextSha256,
  formatMailReplySignedText,
  replyForPolicyAgent,
  replyForSender,
} from "./mailReplySignedText.ts";

const mailId = MailId.make("11111111-1111-4111-8111-111111111111");
const question = {
  id: "paint",
  header: "Paint",
  question: "What colour?",
  options: [
    { label: "Sky", value: "blue" },
    { label: "Rose", value: "pink" },
  ],
};
const click = { id: "paint", label: "Paint now", says: "Use the selected colour" };
const agent: MailAgentMessage = {
  id: MailMessageId.make(mailId),
  seq: 1,
  by: "agent",
  at: "2026-12-26T01:00:00.000Z",
  body: "Paint",
  questions: [question],
  actions: [click],
  files: [],
};
const targets: MailCommentTarget[] = [
  { what: "text", file: null, quote: "Paint", prefix: "", suffix: "", start: 0, end: 5 },
  { what: "picture", file: "door.png", x: 0.3, y: 0.5, pin: 1, marked: "marked.png" },
  { what: "question", question: "paint" },
  { what: "html", card: "preview", part: "header", quote: "Inventory" },
  { what: "result", card: "preview", row: "a" },
];
const reply: MailReply = {
  text: "Do this.  ",
  action: { id: click.id, label: click.label },
  answers: {
    paint: { picked: ["pink", "blue"] },
    another: { typed: "Not the frame" },
    skip: { picked: [] },
  },
  comments: targets.map((on, index) => ({ id: String(index), text: "Keep", seq: 1, on })),
  files: [
    {
      name: "marked.png",
      mimeType: "image/png",
      bytes: 4,
      sha256: MailFileHash.make("a".repeat(64)),
    },
  ],
};
const input = {
  scope: "sender" as const,
  mailId,
  title: "Door",
  lastSeen: 1,
  messages: [agent],
  reply,
};

describe("mail reply proofs", () => {
  it("binds original asks and actions without predictions, later mail or system classifications", () => {
    const base = composeSignedMailReply(input);
    expect(base.text).toContain("Answer (What colour?): Rose, Sky");
    expect(base.text).toContain("Answer (skip): none");
    expect(base.text).toContain("Answer (another): Not the frame");
    expect(base.text).toContain("Action: Paint now");
    expect(base.answers[0]?.id).toEqual(`mail:${mailId}:1`);
    expect(base.files).toEqual([{ name: "marked.png", sha256: "a".repeat(64) }]);
    for (const change of [
      { id: MailMessageId.make("22222222-2222-4222-8222-222222222222") },
      { questions: [{ ...question, question: "How much?" }] },
      { questions: [{ ...question, options: [{ label: "Navy", value: "blue" }] }] },
      { actions: [{ ...click, says: "Paint everything" }] },
    ])
      expect(computeMailReplyAskSha256({ ...input, messages: [{ ...agent, ...change }] })).not.toBe(
        base.answers[0]!.sha256,
      );
    const automatic = {
      ...input,
      kind: { by: "t3", is: "chat" } as const,
      basedOn: "2026-12-26T01:05:00.000Z",
      bundle: { row: 2, mails: 3 },
      messages: [
        { ...agent, questions: [{ ...question, predicted: "blue" }] },
        { ...agent, seq: 2, questions: [] },
      ],
    };
    expect(composeSignedMailReply(automatic)).toEqual(base);
    const manual = composeSignedMailReply({ ...input, kind: { by: "user", is: "chat" } });
    expect(manual.text).toMatch(/^Kind: chat\n/);
    expect(manual.contextSha256).not.toBe(base.contextSha256);
    expect(
      composeSignedMailReply({ ...input, kind: { by: "user", is: "answer" } }).contextSha256,
    ).not.toBe(manual.contextSha256);
  });

  it("binds unwrapped text, ordered picks, file metadata and every comment anchor", () => {
    const { contextSha256 } = composeSignedMailReply(input);
    const changes: Array<Partial<MailReply>> = [
      { text: reply.text.trimEnd() },
      { action: { id: "other", label: click.label } },
      { answers: { ...reply.answers, paint: { picked: ["blue", "pink"] } } },
      { files: [] },
      { files: [{ ...reply.files[0]!, sha256: MailFileHash.make("b".repeat(64)) }] },
      ...targets.map((_, i) => ({
        comments: reply.comments.map((c, n) => (n === i ? { ...c, seq: 2 } : c)),
      })),
      {
        comments: reply.comments.map((c) =>
          c.on.what === "picture" ? { ...c, on: { ...c.on, x: 0.9 } } : c,
        ),
      },
    ];
    for (const change of changes) {
      expect(computeMailReplyContextSha256({ ...input, reply: { ...reply, ...change } })).not.toBe(
        contextSha256,
      );
    }
    const text = "a".repeat(4095) + "🍃".repeat(6000) + "\r\n  end  ";
    const wrapped = formatMailReplySignedText({ ...input, reply: { ...reply, text } });
    const lines = wrapped.split("\n");
    expect(lines.every((line) => new TextEncoder().encode(line).length <= 4096)).toBe(true);
    expect(lines.join("")).toContain(text.replace("\r\n", ""));
    expect(wrapped).not.toContain("�");
  });

  it("keeps the policy answer and question comments separate from the sender's text and files", () => {
    const policy = replyForPolicyAgent(reply, "paint")!;
    expect(policy.answers).toEqual({ paint: reply.answers.paint });
    expect(policy.comments.map(({ on }) => on.what)).toEqual(["question"]);
    expect(policy.text).toBe("");
    expect(policy.files).toEqual([]);
    const sender = replyForSender(reply, "paint")!;
    expect(sender.answers).not.toHaveProperty("paint");
    expect(sender.comments).not.toContainEqual(policy.comments[0]);
    expect(sender.files).toEqual(reply.files);
    expect(replyForSender(policy, "paint")).toBeNull();
    expect(replyForPolicyAgent(sender, "paint")).toBeNull();
  });
});
