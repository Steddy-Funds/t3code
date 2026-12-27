import { describe, expect, it } from "vite-plus/test";

import {
  ComposerContextId,
  EnvironmentId,
  FireDeliveryId,
  GuestMessageId,
  MessageId,
  type QuoteContextRecord,
  ThreadId,
} from "@t3tools/contracts";

import { resolveUserMessageFileCards, resolveUserMessagePresentation } from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });

  const environmentId = EnvironmentId.make("environment-1");
  const threadId = ThreadId.make("thread-fired");
  const quote = {
    found: "original" as const,
    source: { environmentId, threadId, messageId: MessageId.make("message-1") },
    text: "The login page is slow again",
    author: { createdBy: "user" as const },
    sentAt: "2026-01-01T00:00:00.000Z",
    laterFromSigner: { signed: 0, unsigned: 0 },
  };
  const fired = {
    by: { environmentId, threadId, title: "Fired from the phone" },
    deliveryId: FireDeliveryId.make("delivery-1"),
    note: "This looks like your login thread.",
  };
  const delivered = (record: Partial<QuoteContextRecord>) => ({
    role: "user",
    createdBy: "agent" as const,
    text: "[Fired message](t3-context://v1/quote/ctx_1)",
    context: {
      records: [
        {
          version: 1 as const,
          contextId: ComposerContextId.make("ctx_1"),
          kind: "quote" as const,
          label: "Fired message",
          request: { messageId: MessageId.make("message-1") },
          ...record,
        },
      ],
    },
  });
  const plain = resolveUserMessagePresentation(delivered({ quote }));

  it("adds a fired message's own words and origin, and leaves the rest as an ordinary quote", () => {
    expect(plain).not.toHaveProperty("fired");
    expect(resolveUserMessagePresentation(delivered({ quote, fired }))).toEqual({
      ...plain,
      fired: {
        text: quote.text,
        focus: undefined,
        firedAt: quote.sentAt,
        from: fired.by,
        note: fired.note,
        deliveryId: fired.deliveryId,
        quote,
      },
    });
  });

  it("keeps the source of a forwarded unsigned quote distinct from the user's own message", () => {
    for (const record of [{ quote }, { quote, fired }]) {
      expect(resolveUserMessagePresentation(delivered({ ...record, forwardedFire: true }))).toEqual(
        plain,
      );
    }
    const screenshots = { passed: 1, of: 3 };
    expect(
      resolveUserMessagePresentation(delivered({ quote, fired: { ...fired, screenshots } })),
    ).toMatchObject({
      attribution: "agent",
      fired: { screenshots },
    });
  });

  it("never shows an agent's or a missing message as fired by the user", () => {
    for (const other of [
      { ...quote, author: { createdBy: "agent" as const } },
      { found: "not_found" as const, text: "gone" },
    ]) {
      expect(resolveUserMessagePresentation(delivered({ quote: other, fired }))).toEqual(plain);
    }
  });
});
