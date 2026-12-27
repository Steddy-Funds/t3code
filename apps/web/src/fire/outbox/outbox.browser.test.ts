import { MessageSigningFailedError } from "@t3tools/client-runtime/operations";
import {
  EnvironmentId,
  FireError,
  FireInput,
  readView,
  type SnapShotSource,
  ThreadId,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { randomUUID } from "~/lib/utils";
import { fireView } from "../view/pieces";
import { createFireCaptures } from "./captures";
import type { FireEntryPicture } from "./database";
import { deliverNext } from "./delivery";
import { isLocallyFiredThread } from "./index";
import { startFireOutbox, transcribeRecording } from "./runner";
import { createFireEntries, pendingPicture } from "./store";
import type { FireTransport } from "./submission";

const isInput = Schema.is(FireInput);
const attic = EnvironmentId.make("attic");
const time = "2026-12-26T12:00:00.000Z";
const source: SnapShotSource = {
  kind: "snap-shot",
  capturedAt: time,
  appName: "Banking",
  windowTitle: "Private receipts",
  accessibleText: "invoice number",
};
const view: ViewContextRecord = {
  version: 1,
  kind: "view",
  label: "Release captain",
  contextId: toKindScopedComposerContextId("view", "example"),
  payload: {
    client: "desktop",
    page: "thread",
    inFront: false,
    lastLink: { url: "https://example.org/secret", at: time },
    future: { id: 3 },
  },
};
const paste = { id: "paste", name: "pasted.png", mimeType: "image/png", blob: new Blob(["paste"]) };
const capture = {
  id: "aa",
  captureId: "aa",
  name: "Banking.png",
  mimeType: "image/png",
  blob: new Blob(["screen"]),
  source,
};
const signal = new AbortController().signal;

function device() {
  const database = "fire-test-" + randomUUID();
  const clients = new Set<ReturnType<typeof createFireEntries>>();
  const originKey = "t3:fire:origin-threads";
  const original = localStorage.getItem(originKey);
  function connect() {
    const client = createFireEntries(database);
    clients.add(client);
    return client;
  }
  return {
    connect,
    async [Symbol.asyncDispose]() {
      for (const client of clients) await client.close();
      if (original !== null) localStorage.setItem(originKey, original);
      else localStorage.removeItem(originKey);
      await new Promise<void>((resolve, reject) => {
        const remove = indexedDB.deleteDatabase(database);
        remove.onsuccess = () => resolve();
        remove.onerror = () => reject(remove.error);
      });
    },
  };
}

function connection() {
  const uploaded: string[] = [];
  const released: string[] = [];
  const signed: Array<{ input: FireInput; pictures: readonly FireEntryPicture[] }> = [];
  const sent: FireInput[] = [];
  const target = { connected: true, label: "attic", desktop: true, signedOnly: false };
  const transport: FireTransport = {
    target: () => target,
    upload: async (_id, picture) => {
      uploaded.push(picture.name);
      return "file-" + uploaded.length;
    },
    release: (_id, file) => {
      released.push(file);
    },
    sign: async (environmentId, input, pictures) => {
      signed.push({ input, pictures });
      return {
        statement: {
          version: 1,
          signers: ["person:test"],
          kind: "message",
          date: input.firedAt,
          to: { environmentId, threadId: input.threadId },
          id: input.messageId,
          files: [],
        },
        armored: "submission-" + signed.length,
      };
    },
    send: async (_id, input) => {
      sent.push(input);
    },
  };
  return { transport, target, uploaded, signed, sent, released };
}

it("leaves delivery notices with the firing tab until pagehide and accepts older records", async () => {
  await using disk = device();
  const key = "t3:fire:origin-threads";
  const elsewhere = ThreadId.make("elsewhere");
  const legacy = ThreadId.make("legacy");
  const stale = ThreadId.make("stale");
  const writer = disk.connect();
  const entry = await writer.create(attic, view);
  const now = Date.parse(entry.createdAt);
  const foreign = { at: now, tabId: randomUUID() };
  localStorage.setItem(
    key,
    JSON.stringify({ elsewhere: foreign, legacy: now, stale: now - 86_400_001 }),
  );
  const { threadId } = entry.input;
  await writer.edit(entry.id, { text: "look" });
  const at = now - 10_000;
  await writer.fire(entry.id, new Date(at).toISOString());
  expect(isLocallyFiredThread(threadId)).toBe(true);
  expect(isLocallyFiredThread(elsewhere)).toBe(false);
  expect(isLocallyFiredThread(legacy)).toBe(true);
  expect(isLocallyFiredThread(stale)).toBe(false);
  const tabId = sessionStorage.getItem("t3:fire:tab-id");
  expect(tabId).toBeTruthy();
  expect(JSON.parse(localStorage.getItem(key)!)[threadId]).toEqual({ at, tabId });
  window.dispatchEvent(new PageTransitionEvent("pagehide"));
  const after = JSON.parse(localStorage.getItem(key)!);
  expect(after[threadId]).toEqual({ at });
  expect(after[elsewhere]).toEqual(foreign);
  expect(sessionStorage.getItem("t3:fire:tab-id")).toBe(tabId);
  const next = disk.connect();
  await next.refresh();
  const { transport } = connection();
  expect(await deliverNext(next, transport, attic, signal)).toBe("sent");
  expect(isLocallyFiredThread(threadId)).toBe(true);
  expect(JSON.parse(localStorage.getItem(key)!)[threadId]).toEqual({ at });
});

it("keeps hidden bytes on disk through an offline restart, but never uploads or signs their metadata", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, target, uploaded, signed, sent } = connection();
  target.connected = false;
  const entry = await store.create(attic, view);
  await store.edit(entry.id, {
    text: "/review this",
    viewLeftOut: ["lastLink"],
    pictures: [{ ...capture, hidden: true }, paste],
  });
  const queued = await store.fire(entry.id);
  expect(await deliverNext(store, transport, attic, signal)).toBe("offline");
  expect(uploaded).toEqual([]);
  await store.close();
  const again = disk.connect();
  await again.refresh();
  expect(await again.all()[0]!.pictures[0]!.blob.text()).toBe("screen");
  target.connected = true;
  expect(await deliverNext(again, transport, attic, signal)).toBe("sent");
  expect(uploaded).toEqual(["pasted.png"]);
  expect(signed[0]!.pictures.map((p) => p.id)).toEqual(["paste"]);
  expect(signed[0]!.input.text).toMatch(/^\[Release captain\].*\n\/review this$/);
  expect(fireView(signed[0]!.input)?.payload).toMatchObject({
    future: { id: 3 },
    leftOut: ["lastLink"],
  });
  expect(JSON.stringify(sent)).not.toMatch(/Banking|Private receipts|invoice number|example.org/);
  expect(isInput(sent[0])).toBe(true);
  expect(sent[0]!.signature?.statement.date).toBe(queued!.input.firedAt);
  expect(isLocallyFiredThread(entry.input.threadId)).toBe(true);
  expect(again.all()).toHaveLength(0);
});

it("signs just words and pastes on a fire-only server, and reuses exactly that wire message after a lost reply", async () => {
  await using disk = device();
  const first = disk.connect();
  const { transport, target, uploaded, signed, sent } = connection();
  const entry = await first.create(attic, view);
  await first.edit(entry.id, { text: "What is this?", pictures: [capture, paste] });
  await first.fire(entry.id);
  target.desktop = false;
  const uncertain = {
    ...transport,
    send: async (env: EnvironmentId, input: FireInput) => {
      await transport.send(env, input);
      throw new DOMException("disconnected", "NetworkError");
    },
  };
  await expect(deliverNext(first, uncertain, attic, signal)).rejects.toThrow("disconnected");
  expect(signed[0]!.input.text).toBe("What is this?");
  expect(signed[0]!.input.context).toBeUndefined();
  expect(signed[0]!.pictures.map((item) => item.id)).toEqual(["paste"]);
  expect(await first.open(entry.id)).toBeUndefined();
  await first.edit(entry.id, { text: "too late" });
  await first.remove(entry.id);
  expect(first.all()[0]!.state).toBe("sending");
  await first.close();
  const restarted = disk.connect();
  await restarted.refresh();
  target.desktop = true;
  expect(await deliverNext(restarted, transport, attic, signal)).toBe("sent");
  expect(sent).toEqual([sent[0], sent[0]]);
  expect(uploaded).toEqual(["pasted.png"]);
  expect(signed).toHaveLength(1);
  expect(restarted.all()).toHaveLength(0);
});

it("keeps queue order and drops the obsolete signature when an edit races with reconnection", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent, signed, released } = connection();
  const first = await store.create(attic, view, capture);
  const second = await store.create(attic, view);
  await store.edit(first.id, { text: "old" });
  await store.edit(second.id, { text: "next" });
  await store.fire(first.id);
  await store.fire(second.id);
  const signing = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const draft = deliverNext(
    store,
    {
      ...transport,
      sign: async (...args) => {
        signing.resolve();
        await unlock.promise;
        return transport.sign(...args);
      },
    },
    attic,
    signal,
  );
  await signing.promise;
  const otherTab = disk.connect();
  await otherTab.open(first.id);
  await otherTab.edit(first.id, { text: "new", pictures: [{ ...capture, hidden: true }] });
  unlock.resolve();
  expect(await draft).toBe("changed");
  expect(released).toEqual(["file-1"]);
  expect(sent).toEqual([]);
  await store.refresh();
  expect(await deliverNext(store, transport, attic, signal)).toBe("idle");
  await otherTab.fire(first.id);
  await store.refresh();
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent.map((message) => message.text.split("\n").at(-1))).toEqual(["new", "next"]);
  expect(sent[0]!.commandId).toBe(first.input.commandId);
  expect(sent[0]!.threadId).toBe(first.input.threadId);
  expect(sent[0]!.messageId).toBe(first.input.messageId);
  expect(sent[0]!.signature!.armored).toBe("submission-2");
  expect(sent[0]!.attachments).toHaveLength(0);
  expect(signed).toHaveLength(3);
});

it("never turns a failed signature into an unsigned retry after restart, even if the key disappears", async () => {
  await using disk = device();
  const first = disk.connect();
  const { transport, sent } = connection();
  const entry = await first.create(attic, view);
  await first.edit(entry.id, { text: "review" });
  await first.fire(entry.id);
  const locked: FireTransport = {
    ...transport,
    sign: async () => {
      throw new MessageSigningFailedError({ message: "Keychain locked" });
    },
  };
  expect(await deliverNext(first, locked, attic, signal)).toBe("stuck");
  await first.close();
  const again = disk.connect();
  await again.refresh();
  expect(again.all()[0]).toMatchObject({ state: "not_signed", signingError: "Keychain locked" });
  expect(await deliverNext(again, transport, attic, signal)).toBe("idle");
  await again.retry(entry.id);
  expect(
    await deliverNext(again, { ...transport, sign: async () => undefined }, attic, signal),
  ).toBe("stuck");
  expect(sent).toEqual([]);
  await again.sendUnsigned(entry.id);
  expect(await deliverNext(again, locked, attic, signal)).toBe("sent");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.signature).toBeUndefined();
});

it("a signed-only refusal stays editable and only retries with a signature", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent } = connection();
  const entry = await store.create(attic, view);
  await store.edit(entry.id, { text: "review" });
  await store.fire(entry.id);
  const guarded: FireTransport = {
    ...transport,
    sign: async () => undefined,
    send: async () => {
      throw new FireError({
        reason: "refused",
        detail: "Signed messages only",
        signedOnly: { reason: "unsigned" },
      });
    },
  };
  expect(await deliverNext(store, guarded, attic, signal)).toBe("stuck");
  await store.sendUnsigned(entry.id);
  expect(store.all()[0]).toMatchObject({ state: "not_signed", signedOnly: { reason: "unsigned" } });
  await store.retry(entry.id);
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent[0]!.signature).toBeDefined();
});

it("saves the recording before transcription and inserts recovered speech before the first typed key", async () => {
  await using disk = device();
  const first = disk.connect();
  const { transport, sent } = connection();
  const entry = await first.create(attic, view);
  await first.recordSpeech(entry.id, new Blob(["audio"]), 9100, 0, "grant");
  await first.type(entry.id, "a");
  await first.fire(entry.id);
  await transcribeRecording(
    first,
    first.record(entry.id)!,
    async () => {
      throw new Error("Offline");
    },
    signal,
  );
  expect(first.all()[0]).toMatchObject({ state: "untranscribed", recordingDurationMs: 9100 });
  await first.close();
  const store = disk.connect();
  await store.refresh();
  expect(await deliverNext(store, transport, attic, signal)).toBe("idle");
  await store.retry(entry.id);
  await transcribeRecording(
    store,
    store.record(entry.id)!,
    async (blob, grant) => {
      expect(grant).toBe("grant");
      expect(await blob.text()).toBe("audio");
      return "Please add";
    },
    signal,
  );
  expect(store.all()[0]!.input.text).toBe("Please add a");
  expect(await store.all()[0]!.recording!.text()).toBe("audio");
  await deliverNext(store, transport, attic, signal);
  expect(sent[0]!.text.endsWith("Please add a")).toBe(true);
});

it("acknowledges only durable captures, deduplicates consecutive screenshots, and drops a late capture after four seconds", async () => {
  await using disk = device();
  const store = disk.connect();
  const observer = disk.connect();
  const { transport, uploaded, sent } = connection();
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 4;
  const dataUrl = canvas.toDataURL();
  const acknowledged: string[] = [];
  const discarded: string[] = [];
  const captures = createFireCaptures(
    store,
    {
      readCapture: async (id) => ({
        id,
        name: capture.name,
        mimeType: "image/png",
        dataUrl,
        source,
        sizeBytes: 1,
      }),
      acknowledgeCapture: async (id) => {
        await observer.refresh();
        const saved = observer.all()[0]!.pictures.find((picture) => picture.id === id);
        expect(saved?.blob.size).toBeGreaterThan(0);
        expect(saved?.source).toEqual(source);
        acknowledged.push(id);
      },
      discardCapture: async (id) => {
        discarded.push(id);
      },
    },
    () => {},
    () => {},
  );
  await captures.receive({ id: "aa", state: "ready" });
  const entry = await store.create(attic, view, pendingPicture("aa"));
  await captures.attached("aa");
  await store.updatePictures(entry.id, (current) => [
    ...current,
    pendingPicture("bb"),
    pendingPicture("cc"),
  ]);
  await captures.receive({ id: "bb", state: "ready" });
  expect(acknowledged).toEqual(["aa"]);
  expect(discarded).toEqual(["bb"]);
  await store.fire(entry.id);
  expect(store.all()[0]!.state).toBe("draft");
  await store.edit(entry.id, { text: "look" });
  const queued = await store.fire(entry.id);
  expect(queued!.state).toBe("capturing");
  const now = Date.parse(queued!.input.firedAt);
  await captures.expire(entry.id, now + 3999);
  expect(await deliverNext(store, transport, attic, signal)).toBe("idle");
  await captures.expire(entry.id, now + 4000);
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(uploaded).toEqual(["Banking.png"]);
  expect(discarded).toContain("cc");
  expect(sent[0]!.attachments[0]).toMatchObject({ source });
  expect(readView(fireView(sent[0]!)!.payload)).toMatchObject({ inFront: false });
});

it("keeps a screenshot hidden when an identical earlier capture finishes late", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, uploaded, sent } = connection();
  const dataUrl = document.createElement("canvas").toDataURL();
  const captures = createFireCaptures(
    store,
    {
      readCapture: async (id) => ({
        id,
        name: capture.name,
        mimeType: "image/png",
        dataUrl,
        source,
        sizeBytes: 1,
      }),
    },
    () => {},
    () => {},
  );
  const entry = await store.create(attic, view, pendingPicture("aa"));
  await store.edit(entry.id, { text: "look" });
  await store.updatePictures(entry.id, (current) => [...current, pendingPicture("bb")]);
  await captures.receive({ id: "bb", state: "ready" });
  await store.updatePictures(entry.id, (current) =>
    current.map((item) => (item.id === "bb" ? { ...item, hidden: true } : item)),
  );
  await store.fire(entry.id);
  await captures.receive({ id: "aa", state: "ready" });
  expect(store.all()[0]!.pictures).toMatchObject([{ id: "bb", hidden: true }]);
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(uploaded).toEqual([]);
  expect(sent[0]?.attachments).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain("Banking");
});

it("restores a deleted waiting message in place, with its capture, and never sends it while deleted", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, uploaded, sent } = connection();
  const entry = await store.create(attic, view, capture);
  await store.edit(entry.id, { text: "first" });
  await store.fire(entry.id);
  const order = store.record(entry.id)!.order;
  await store.remove(entry.id);
  expect(await deliverNext(store, transport, attic, signal)).toBe("idle");
  expect(store.record(entry.id)?.entry.deletedAt).toBeDefined();
  const next = await store.create(attic, view);
  await store.edit(next.id, { text: "next" });
  await store.fire(next.id);
  await store.close();
  const restart = disk.connect();
  await restart.restore(entry.id);
  await restart.refresh();
  const restored = restart.record(entry.id)!;
  expect(restored.order).toBe(order);
  expect(restored.entry.deletedAt).toBeUndefined();
  expect(await restored.entry.pictures[0]!.blob.text()).toBe("screen");
  await deliverNext(restart, transport, attic, signal);
  await deliverNext(restart, transport, attic, signal);
  expect(sent.map((input) => input.commandId)).toEqual([
    entry.input.commandId,
    next.input.commandId,
  ]);
  expect(uploaded).toEqual(["Banking.png"]);
});

it("exposes a server refusal to the list and clears it only when editing or retrying", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent } = connection();
  const entry = await store.create(attic, view);
  await store.edit(entry.id, { text: "review" });
  await store.fire(entry.id);
  const refused = {
    ...transport,
    send: async () => {
      throw new FireError({ reason: "refused", detail: "Attachment unavailable" });
    },
  };
  expect(await deliverNext(store, refused, attic, signal)).toBe("stuck");
  expect(store.all()[0]).toMatchObject({ sendError: "Attachment unavailable" });
  expect(await deliverNext(store, transport, attic, signal)).toBe("idle");
  await store.remove(entry.id);
  const restored = await store.restore(entry.id);
  expect(restored).toMatchObject({ sendError: "Attachment unavailable" });
  await store.retry(entry.id);
  expect(store.all()[0]).not.toHaveProperty("sendError");
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent).toHaveLength(1);
});

it("queues through a restart, drains connected machines independently and preserves the order within each one", async () => {
  await using disk = device();
  const page = disk.connect();
  const desk = EnvironmentId.make("desk");
  const ids = [];
  for (const machine of [attic, desk, attic]) {
    const entry = await page.create(machine, view);
    ids.push(entry.input.commandId);
    await page.edit(entry.id, { text: "look", pictures: [paste] });
    await page.fire(entry.id);
  }
  await page.close();
  const entries = disk.connect();
  const { transport, target, sent } = connection();
  const offline = { ...target, connected: false };
  const first = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const stop = entries.subscribe(() => {
    if (entries.all().length === 2) first.resolve();
    if (entries.all().length === 0) drained.resolve();
  });
  let reconnect = () => {};
  const worker = startFireOutbox({
    entries,
    captures: createFireCaptures(entries, {}, () => {}, errors.push.bind(errors)),
    transport: { ...transport, target: (machine) => (machine === attic ? offline : target) },
    transcribe: async () => "",
    onError: errors.push.bind(errors),
    onWaiting: () => {},
    connections: (wake) => {
      reconnect = wake;
      return () => {};
    },
  });
  using _cleanup = {
    [Symbol.dispose]: () => {
      worker.stop();
      stop();
    },
  };
  await worker.ready;
  await first.promise;
  expect(sent.map((item) => item.commandId)).toEqual([ids[1]]);
  offline.connected = true;
  reconnect();
  await drained.promise;
  expect(errors).toEqual([]);
  expect(sent.map((item) => item.commandId)).toEqual([ids[1], ids[0], ids[2]]);
  expect(sent.every((item) => item.attachments.length === 1)).toBe(true);
});

it("keeps a capture that finishes during Undo and acknowledges only its committed bytes", async () => {
  await using disk = device();
  const entries = disk.connect();
  const entry = await entries.create(attic, view, pendingPicture("aa"));
  await entries.edit(entry.id, { text: "please check" });
  await entries.fire(entry.id);
  await entries.remove(entry.id);
  const events: string[] = [];
  const bridge = createFireCaptures(
    entries,
    {
      readCapture: async (id) => ({
        id,
        name: "window-01.png",
        mimeType: "image/png",
        dataUrl: document.createElement("canvas").toDataURL(),
        source,
        sizeBytes: 10,
      }),
      acknowledgeCapture: async () => {
        events.push("saved");
      },
      discardCapture: async () => {
        events.push("discard");
      },
    },
    () => {},
    () => {},
  );
  await bridge.receive({ id: "aa", state: "ready" });
  const restored = await entries.restore(entry.id);
  expect(events).toEqual(["saved"]);
  expect(restored?.pictures[0]?.blob.size).toBeGreaterThan(0);
  expect(restored?.state).toBe("waiting");
});

it("never downgrades an unexpected signer failure to an unsigned automatic retry", async () => {
  await using disk = device();
  const entries = disk.connect();
  const entry = await entries.create(attic, view);
  await entries.edit(entry.id, { text: "send" });
  await entries.fire(entry.id);
  const { transport, sent } = connection();
  const error = new Error("Signing device disconnected");
  expect(
    await deliverNext(
      entries,
      {
        ...transport,
        sign: async () => {
          throw error;
        },
      },
      attic,
      signal,
    ),
  ).toBe("stuck");
  expect(entries.all()[0]).toMatchObject({ state: "not_signed", signingError: error.message });
  expect(
    await deliverNext(entries, { ...transport, sign: async () => undefined }, attic, signal),
  ).toBe("idle");
  expect(sent).toHaveLength(0);
});

it("sends typed text when a silent recording returns no speech, keeps empty Escape silent, and only flags voice-only silence", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent } = connection();

  const typed = await store.create(attic, view);
  await store.recordSpeech(typed.id, new Blob(["silence"]), 400, 0, "grant");
  await store.type(typed.id, "Ship 2.4");
  await store.fire(typed.id);
  await transcribeRecording(store, store.record(typed.id)!, async () => "   ", signal);
  expect(store.record(typed.id)?.entry.state).toBe("waiting");
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent[0]?.text.endsWith("Ship 2.4")).toBe(true);

  const escaped = await store.create(attic, view);
  await store.recordSpeech(escaped.id, new Blob(["silence"]), 400, 0, "grant");
  await store.shelve(escaped.id);
  await transcribeRecording(store, store.record(escaped.id)!, async () => "", signal);
  expect(store.record(escaped.id)?.entry.state).toBe("draft");
  expect(store.record(escaped.id)?.entry.transcriptionError).toBeUndefined();

  const voiceOnly = await store.create(attic, view);
  await store.recordSpeech(voiceOnly.id, new Blob(["silence"]), 900, 0, "grant", time);
  await transcribeRecording(store, store.record(voiceOnly.id)!, async () => "", signal);
  expect(store.record(voiceOnly.id)?.entry.state).toBe("untranscribed");
  expect(store.record(voiceOnly.id)?.entry.transcriptionError).toBeTruthy();
});

it("keeps both speech takes in order when a second recording starts before the first finishes transcribing", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent } = connection();
  const entry = await store.create(attic, view);
  await store.recordSpeech(entry.id, new Blob(["first"]), 1200, 0, "grant");
  await store.type(entry.id, "middle");
  await store.recordSpeech(entry.id, new Blob(["second"]), 1200, 6, "grant", time);
  const firstTake = store.record(entry.id)!;
  await transcribeRecording(
    store,
    firstTake,
    async (blob) => ((await blob.text()) === "first" ? "Hello" : "world"),
    signal,
  );
  const secondTake = store.record(entry.id)!;
  expect(secondTake.entry.state).toBe("transcribing");
  await transcribeRecording(
    store,
    secondTake,
    async (blob) => ((await blob.text()) === "second" ? "world" : "unexpected"),
    signal,
  );
  expect(store.record(entry.id)?.entry.input.text).toBe("Hello middle world");
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent[0]?.text.endsWith("Hello middle world")).toBe(true);
});

it("unblocks queued messages when an edited head-of-line entry is shelved", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, sent } = connection();
  const first = await store.create(attic, view);
  const second = await store.create(attic, view);
  await store.edit(first.id, { text: "first" });
  await store.edit(second.id, { text: "second" });
  await store.fire(first.id);
  await store.fire(second.id);
  await store.open(first.id);
  await store.shelve(first.id);
  expect(await deliverNext(store, transport, attic, signal)).toBe("sent");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.commandId).toBe(second.input.commandId);
  expect(store.record(first.id)?.entry.state).toBe("draft");
  expect(store.record(first.id)?.entry.input.commandId).toBe(first.input.commandId);
});

it("marks local tab ownership before publishing the queued transition to subscribers", async () => {
  await using disk = device();
  const store = disk.connect();
  const entry = await store.create(attic, view);
  await store.edit(entry.id, { text: "hello" });
  let ownedAtNotification: boolean | undefined;
  const stop = store.subscribe(() => {
    const row = store.record(entry.id);
    if (row?.entry.state === "waiting") {
      ownedAtNotification = isLocallyFiredThread(row.entry.input.threadId);
    }
  });
  using _unsub = { [Symbol.dispose]: stop };
  await store.fire(entry.id);
  expect(ownedAtNotification).toBe(true);
});

it("discards a ready native capture when reading or preparing it fails", async () => {
  await using disk = device();
  const store = disk.connect();
  const discarded: string[] = [];
  const captures = createFireCaptures(
    store,
    {
      readCapture: async () => {
        throw new Error("corrupt screenshot");
      },
      discardCapture: async (id) => {
        discarded.push(id);
      },
    },
    () => {},
    () => {},
  );
  await store.create(attic, view, pendingPicture("bad-capture"));
  await captures.receive({ id: "bad-capture", state: "ready" });
  expect(store.all()[0]?.pictures).toEqual([]);
  expect(discarded).toEqual(["bad-capture"]);
});

it("does not resume an unclosed stale draft past the five-minute window", async () => {
  await using disk = device();
  const store = disk.connect();
  const entry = await store.create(attic, view);
  const sixMinutesLater = Date.parse(entry.updatedAt) + 6 * 60_000;
  expect(store.current(sixMinutesLater)).toBeUndefined();
});

it("clears drafts and queued entries for a removed environment without touching other machines", async () => {
  await using disk = device();
  const store = disk.connect();
  const desk = EnvironmentId.make("desk");
  const removed = await store.create(attic, view, pendingPicture("orphan"));
  const kept = await store.create(desk, view);
  await store.edit(removed.id, { text: "gone" });
  await store.edit(kept.id, { text: "stays" });
  const discarded: string[] = [];
  const originalBridge = window.desktopBridge;
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      discardCapture: async (id: string) => {
        discarded.push(id);
      },
    },
  });
  try {
    await store.clearEnvironment(attic);
  } finally {
    Object.defineProperty(window, "desktopBridge", { configurable: true, value: originalBridge });
  }
  expect(store.all().map((item) => item.id)).toEqual([kept.id]);
  expect(discarded).toEqual(["orphan"]);
});

it("marks a connected read-only destination as stuck with a permission error instead of waiting offline", async () => {
  await using disk = device();
  const store = disk.connect();
  const { transport, target, sent } = connection();
  const entry = await store.create(attic, view);
  await store.edit(entry.id, { text: "cannot operate" });
  await store.fire(entry.id);
  const deniedTransport: FireTransport = {
    ...transport,
    target: () => ({ ...target, connected: false, denied: true }),
  };
  expect(await deliverNext(store, deniedTransport, attic, signal)).toBe("stuck");
  expect(store.all()[0]?.sendError).toMatch(/permission/i);
  expect(sent).toEqual([]);
});
