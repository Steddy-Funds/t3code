import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  COMPOSER_CONTEXT_KINDS,
  ComposerContextRecord,
  OrchestrationMessageContext,
  readView,
} from "./composerContext.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const base = { version: 1, contextId: "ctx_1" } as const;

const knownRecords: Record<(typeof COMPOSER_CONTEXT_KINDS)[number], Record<string, unknown>> = {
  view: { ...base, kind: "view", label: "View", payload: { page: "mailbox" } },
  image: {
    ...base,
    kind: "image",
    label: "checkout-error.png",
    attachmentId: "att_1",
    name: "checkout-error.png",
    mimeType: "image/png",
    sizeBytes: 1234,
  },
  file: {
    ...base,
    kind: "file",
    label: "notes.txt",
    attachmentId: "att_2",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
  },
  terminal: {
    ...base,
    kind: "terminal",
    label: "Terminal 1 lines 509-514",
    terminalId: "term-1",
    terminalLabel: "Terminal 1",
    lineStart: 509,
    lineEnd: 514,
    text: "error: boom\n  at main.ts:1",
  },
  element: {
    ...base,
    kind: "element",
    label: "<Button>",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    tagName: "button",
    selector: "#pay",
    htmlPreview: '<button id="pay">Pay</button>',
    componentName: "Button",
    source: { functionName: "Button", fileName: "Button.tsx", lineNumber: 12, columnNumber: 3 },
    styles: "color: red;",
  },
  "preview-annotation": {
    ...base,
    kind: "preview-annotation",
    label: "Checkout",
    annotationId: "ann_1",
    pageUrl: "http://localhost:3000/checkout",
    pageTitle: "Checkout",
    comment: "Make this bigger",
    targetSummary: "1 selected element",
    styleChanges: ["font-size: 20px"],
    elements: [
      {
        pageUrl: "http://localhost:3000/checkout",
        pageTitle: "Checkout",
        tagName: "button",
        selector: "#pay",
        htmlPreview: "<button>Pay</button>",
        componentName: "Button",
        source: null,
        styles: "",
      },
    ],
    screenshotContextId: "ctx_2",
  },
  "review-comment": {
    ...base,
    kind: "review-comment",
    label: "ChatComposer.tsx L4118",
    sectionId: "diff-1",
    sectionTitle: "Changes",
    filePath: "apps/web/src/ChatComposer.tsx",
    startIndex: 4118,
    endIndex: 4118,
    rangeLabel: "L4118",
    text: "Why is this here?",
    diff: "+ const x = 1;",
    fenceLanguage: "diff",
    pullRequest: {
      number: 42,
      title: "Improve context chips",
      url: "https://github.com/pingdotgg/t3code/pull/42",
      headBranch: "feat/context-chips",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
  },
  mention: { ...base, kind: "mention", label: "@src/index.ts", path: "src/index.ts" },
  skill: { ...base, kind: "skill", label: "$pinchtab", name: "pinchtab" },
  thread: {
    ...base,
    kind: "thread",
    label: "Fix login flow",
    environmentId: "environment-1",
    threadId: "thread-1",
    title: "Fix login flow",
  },
  environment: {
    ...base,
    kind: "environment",
    label: "vps",
    environmentId: "environment-vps",
  },
  response: {
    ...base,
    kind: "response",
    label: "Reviewer (search) finished",
    citation: {
      version: 1,
      environmentId: "environment-1",
      threadId: "thread-1",
      messageId: "message-1",
      text: "Reviewer (search) finished and returned blocked on one finding.",
      start: 0,
      end: 63,
      prefix: "",
      suffix: " I read its report",
    },
    itemId: "turn-item-1",
    subagents: [
      { threadId: "thread-2", title: "review pr 412 (search)" },
      { threadId: "thread-3", title: "review pr 413", environmentId: "environment-2" },
    ],
  },
  quote: {
    ...base,
    kind: "quote",
    label: "Quoted message",
    request: { messageId: "message-1", threadId: "thread-1", environmentId: "environment-1" },
  },
};

describe("ComposerContextRecord", () => {
  it("keeps the full view on the wire and reads supported fields independently", () => {
    const place = { environmentId: "here", threadId: "thread", title: "Build" };
    const visible = { ...place, where: "side" };
    const view = {
      takenAt: "2026-12-27T00:00:00.000Z",
      client: "desktop",
      page: "thread",
      inFront: false,
      thread: { ...place, atEnd: false, messageIds: ["a"], startsWith: "Hello" },
      mail: { mailId: "ce2d24d7-0c76-4409-8314-869079a5e3dd", title: "Hello", from: place },
      side: null,
      lastLink: {
        url: "https://example.com",
        at: "now",
        in: { environmentId: "here", threadId: "thread" },
      },
      threadsInView: [visible],
      leftOut: ["terminal"],
    };
    const payload = {
      ...view,
      focus: "future",
      threadsInView: [visible, { ...place, where: "new" }],
      future: { nested: 1 },
    };
    const record = { ...knownRecords.view, payload };
    expect(decodeContext({ version: 1, records: [record] }).records).toEqual([record]);
    expect(readView(payload)).toStrictEqual(view);
    expect(readView({ focus: null, terminal: { focused: false }, thread: 42 })).toStrictEqual({
      focus: null,
      terminal: { focused: false },
    });
    expect(readView(null)).toEqual({});
  });

  it("applies the opaque JSON limit to views", () => {
    const view = (payload: unknown) => decodeRecord({ ...knownRecords.view, payload });
    expect(Option.isSome(view("a".repeat(63_998)))).toBe(true);
    expect(Option.isNone(view("a".repeat(63_999)))).toBe(true);
    expect(Option.isNone(view({ page: undefined }))).toBe(true);
  });

  it("keeps unknown kinds with their payload", () => {
    const decoded = decodeRecord({
      ...base,
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
    expect(Option.getOrThrow(decoded)).toEqual({
      version: 1,
      contextId: "ctx_1",
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
  });
});

describe("review-comment image anchor", () => {
  const encodeContext = Schema.encodeUnknownSync(Schema.toCodecJson(OrchestrationMessageContext));
  const pin = {
    name: "mock.png",
    x: 0.25,
    y: 0.75,
    pin: 2,
    markedContextId: "ctx_marked",
  };
  const sources = [
    { source: "attachment", attachmentId: "att_1" },
    { source: "file", path: "docs/mock.png" },
    { source: "tool-output", itemId: "turn-item-1", index: 0 },
    { source: "url", url: "https://example.com/mock.png" },
  ] as const;
  const withImage = (anchor: Record<string, unknown>) => ({
    ...knownRecords["review-comment"],
    image: { image: sources[0], ...pin, ...anchor },
  });

  it.each(sources)("round-trips a pin on a $source image", (image) => {
    const record = withImage({ image });
    const context = decodeContext({ version: 1, records: [record] });
    expect(context.records).toEqual([record]);
    expect(decodeContext(encodeContext(context)).records).toEqual([record]);
  });

  it("leaves a record without an image as it was", () => {
    const record = knownRecords["review-comment"];
    const decoded = Option.getOrThrow(decodeRecord(record));
    expect(decoded).toEqual(record);
    expect(decoded).not.toHaveProperty("image");
    const { markedContextId: _marked, ...unmarked } = pin;
    expect(Option.isSome(decodeRecord(withImage(unmarked)))).toBe(true);
  });

  it.each([
    { x: -0.01 },
    { x: 1.01 },
    { y: -0.01 },
    { y: 1.01 },
    { pin: 0 },
    { image: { source: "file", path: "" } },
  ])("fails the record, and drops only it from a message, for %j", (bad) => {
    const record = withImage(bad);
    expect(Option.isNone(decodeRecord(record))).toBe(true);
    const sibling = { ...knownRecords.skill, contextId: "ctx_skill" };
    expect(decodeContext({ version: 1, records: [record, sibling] }).records).toEqual([sibling]);
  });

  it("keeps a pin at the image's corners", () => {
    for (const corner of [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ]) {
      expect(Option.isSome(decodeRecord(withImage(corner)))).toBe(true);
    }
  });
});

describe("OrchestrationMessageContext", () => {
  it("drops undecodable records and keeps valid siblings", () => {
    const context = decodeContext({
      version: 1,
      records: [
        knownRecords.skill,
        { version: 1, kind: "image" },
        { ...knownRecords.terminal, contextId: "ctx_2" },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual(["skill", "terminal"]);
  });
});

describe("ReviewCommentContextRecord", () => {
  it("accepts a section id derived from a maximum-length file path", () => {
    const filePath = `src/${"a".repeat(2_044)}`;
    const decoded = decodeRecord({
      ...knownRecords["review-comment"],
      sectionId: `pull-request-guide:${filePath}`,
      filePath,
    });
    expect(Option.getOrThrow(decoded)).toMatchObject({ kind: "review-comment", filePath });
  });
});
