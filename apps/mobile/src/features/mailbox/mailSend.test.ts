import {
  MAIL_REPLY_MAX_FILES,
  type MailFile,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { replyProblem } from "./mailReplyProblem";

const fileOf = (name: string) =>
  ({ sha256: name, name, mimeType: "text/plain", bytes: 10 }) as unknown as MailFile;

const messages = [
  {
    id: "agent-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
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
