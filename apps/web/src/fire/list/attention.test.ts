import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { makeThreadFixture } from "~/test-fixtures";
import { fireAttentionItems } from "./attention";
import { isLocallyFiredThread, type FireEntry } from "./outboxAdapter";

const environmentId = EnvironmentId.make("office");
const at = "2026-12-26T15:00:00.000Z";

function localEntry(id: string, fields: Partial<FireEntry> = {}): FireEntry {
  return {
    id,
    environmentId,
    rev: 1,
    state: "waiting",
    createdAt: at,
    updatedAt: at,
    pictures: [],
    input: {
      commandId: CommandId.make(id),
      threadId: ThreadId.make(id),
      messageId: MessageId.make(id),
      text: id,
      firedAt: at,
      attachments: [],
    },
    ...fields,
  };
}

it("counts a local send only once across acknowledgements and keeps deleted items and drafts out", () => {
  const shell = makeThreadFixture({ environmentId, id: ThreadId.make("received") });
  const thread = {
    ...shell,
    source: {
      ...shell.source,
      status: "failed" as const,
      fired: { messageId: MessageId.make("received"), firedAt: at, deliveries: [] },
    },
  };
  const entries = [
    localEntry("Ask the import checker"),
    localEntry("Already fired", { state: "sending", input: localEntry("received").input }),
    localEntry("Draft", { state: "draft" }),
    localEntry("Removed", { deletedAt: at }),
    localEntry("Refused", { sendError: "This thread is no longer available." }),
    localEntry("Locked", { state: "not_signed", signingError: "Keychain is locked." }),
    localEntry("Unsigned", { state: "not_signed", signedOnly: { reason: "unsigned" } }),
  ];
  const { waiting, stuck } = fireAttentionItems(entries, [thread, thread]);
  expect(waiting.map((item) => item.key)).toEqual(["Ask the import checker"]);
  expect(stuck).toMatchObject([
    { type: "list-fired-thread", source: { id: "received" } },
    { key: "Refused" },
    { key: "Locked" },
    { key: "Unsigned" },
  ]);
});

it("accepts plain numbers, released entries, and matching tabIds for local origin threads", ({
  onTestFinished,
}) => {
  const storage = new Map<string, string>();
  const session = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  });
  vi.setSystemTime(at);
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const now = Date.parse(at);
  storage.set(
    "t3:fire:origin-threads",
    JSON.stringify({
      plain: now,
      released: { at: now },
      sameTab: { at: now, tabId: "tab-a" },
      otherTab: { at: now, tabId: "tab-b" },
      nullTab: { at: now, tabId: null },
      expired: { at: now - 86_400_000 },
    }),
  );
  expect(isLocallyFiredThread(ThreadId.make("plain"))).toBe(true);
  expect(isLocallyFiredThread(ThreadId.make("released"))).toBe(true);
  expect(isLocallyFiredThread(ThreadId.make("sameTab"))).toBe(false);
  expect(isLocallyFiredThread(ThreadId.make("nullTab"))).toBe(false);
  expect(isLocallyFiredThread(ThreadId.make("expired"))).toBe(false);
  session.set("t3:fire:tab-id", "tab-a");
  expect(isLocallyFiredThread(ThreadId.make("sameTab"))).toBe(true);
  expect(isLocallyFiredThread(ThreadId.make("otherTab"))).toBe(false);
});
