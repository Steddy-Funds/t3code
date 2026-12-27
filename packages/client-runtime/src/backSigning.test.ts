import {
  EnvironmentId,
  IdentityError,
  MessageId,
  ThreadId,
  type IdentityConfirmPayloadResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { backSignMessage } from "./backSigning.ts";

const payload: IdentityConfirmPayloadResult = {
  environmentId: EnvironmentId.make("host"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  text: " raw\r\n",
  sentAt: "2026-01-01T00:00:00.000Z",
  files: [{ name: "voice.wav", sha256: "a".repeat(64) }],
  contextSha256: "b".repeat(64),
};

function setup(changes: Partial<IdentityConfirmPayloadResult> = {}) {
  const getConfirmPayload = vi.fn(async () => AsyncResult.success({ ...payload, ...changes }));
  const confirmMessage = vi.fn(async () => AsyncResult.success({}));
  const sign = vi.fn<Parameters<typeof backSignMessage>[1]>(async (input) => ({
    ok: true,
    statement: {
      version: 1,
      signers: ["github:alice"],
      id: input.messageId,
      to: { environmentId: input.environmentId, threadId: input.threadId },
      kind: input.kind,
      sent: input.sent,
      date: input.date,
      files: input.files,
      contextSha256: input.contextSha256,
    },
    armored: "proof",
  }));
  return {
    input: { ...payload, attachmentCount: 1, getConfirmPayload, confirmMessage },
    sign,
  };
}

describe("back-signing", () => {
  it("binds the original text, time, files and context to a new confirmation", async () => {
    const { input, sign } = setup();
    const now = "2026-02-01T00:00:00.000Z";
    vi.setSystemTime(Date.parse(now));
    try {
      expect(await backSignMessage(input, sign)).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
    expect(input.confirmMessage).toHaveBeenCalledWith({
      environmentId: payload.environmentId,
      input: {
        statement: {
          version: 1,
          signers: ["github:alice"],
          id: payload.messageId,
          to: { environmentId: payload.environmentId, threadId: payload.threadId },
          kind: "confirm",
          sent: payload.sentAt,
          date: now,
          files: payload.files,
          contextSha256: payload.contextSha256,
        },
        text: payload.text,
        armored: "proof",
      },
    });
  });

  it.each([
    { environmentId: EnvironmentId.make("other") },
    { threadId: ThreadId.make("other") },
    { messageId: MessageId.make("other") },
    { text: "raw\n" },
    { sentAt: "2025-01-01T00:00:00.000Z" },
    { files: [] },
  ])("rejects a different displayed message %o", async (changes) => {
    const { input, sign } = setup(changes);
    expect(await backSignMessage(input, sign)).toMatchObject({ ok: false, reason: "mismatch" });
    expect(sign).not.toHaveBeenCalled();
    expect(input.confirmMessage).not.toHaveBeenCalled();
  });

  it.each([
    { files: [{ ...payload.files[0]!, name: "another.wav" }] },
    { files: [{ name: "voice.wav", sha256: "d".repeat(64) }] },
    { contextSha256: "c".repeat(64) },
  ])("rejects changes after preview %o", async (changes) => {
    const { input, sign } = setup(changes);
    expect(await backSignMessage({ ...input, preview: payload }, sign)).toMatchObject({
      reason: "stale",
    });
    expect(sign).not.toHaveBeenCalled();
  });

  it("handles an ineligible request and a stale signature on save", async () => {
    const { input, sign } = setup();
    const failure = (code: IdentityError["code"]) =>
      AsyncResult.fail(new IdentityError({ code, message: "Rejected" }));
    expect(
      await backSignMessage(
        { ...input, getConfirmPayload: async () => failure("invalid_input") },
        sign,
      ),
    ).toMatchObject({ reason: "ineligible" });
    expect(sign).not.toHaveBeenCalled();
    expect(
      await backSignMessage(
        { ...input, confirmMessage: async () => failure("verification_failed") },
        sign,
      ),
    ).toMatchObject({ reason: "stale" });
  });

  it("never submits a failed or cancelled signature", async () => {
    const { input, sign } = setup();
    sign
      .mockResolvedValueOnce({ ok: false, message: "Cancelled" })
      .mockRejectedValueOnce(new Error("Locked"));
    for (const message of ["Cancelled", "Locked"]) {
      expect(await backSignMessage(input, sign)).toMatchObject({
        ok: false,
        reason: "sign",
        message,
      });
    }
    expect(input.confirmMessage).not.toHaveBeenCalled();
  });
});
