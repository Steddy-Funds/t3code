import {
  type DesktopFireKeyEvent,
  type DesktopFireCaptureEvent,
  MailId,
  readView,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { dispatchCommandPalette } from "~/commandPaletteStore";
import { toastManager } from "~/components/ui/toast";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render, stubGlobal } from "../../../test/render";
import { FireHost } from "../FireHost";
import { fireView } from "../view/pieces";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import { fireEntries } from "../outbox";
import { FIRE_DATABASE } from "../outbox/database";
import { consumeFireFocusHandoff, openFireBox, openFireBoxFromPalette } from "./index";

const attic = EnvironmentId.make("attic");
const view: ViewContextRecord = {
  version: 1,
  kind: "view",
  contextId: toKindScopedComposerContextId("view", "release"),
  label: "Release captain",
  payload: {
    inFront: true,
    thread: {
      threadId: "release",
      environmentId: attic,
      title: "Release captain",
      atEnd: false,
      messageIds: ["a"],
      startsWith: "Two things are open for 2.4",
    },
    side: { focused: false, fullScreen: false, showing: "Diff" },
    terminal: { focused: false },
    lastLink: { url: "https://example.com/recipes/photo-limits", at: "2026-12-26T12:00:00.000Z" },
  },
};

function environment() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fireEnvironmentId: attic });
  return {
    async [Symbol.asyncDispose]() {
      __resetClientSettingsPersistenceForTests();
      await fireEntries.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(FIRE_DATABASE);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
    },
  };
}

function shift(target: HTMLElement, code: "ShiftLeft" | "ShiftRight", down = true) {
  target.dispatchEvent(
    new KeyboardEvent(down ? "keydown" : "keyup", {
      code,
      key: "Shift",
      shiftKey: down,
      bubbles: true,
      cancelable: true,
    }),
  );
}

it("listens only for two held Shift keys outside a shortcut recorder, saves offline and returns to the untouched composer", async () => {
  await using _environment = environment();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <div data-workspace-area="composer">
        <textarea aria-label="Original" defaultValue="Hold the release until" />
      </div>
      <button type="button" data-keybinding-capture="">
        Recorder
      </button>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  const recorder = screen.container.querySelector("button")!;
  recorder.focus();
  shift(recorder, "ShiftLeft");
  shift(recorder, "ShiftRight");
  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  composer.setSelectionRange(22, 22);
  shift(composer, "ShiftLeft");
  shift(composer, "ShiftLeft", false);
  shift(composer, "ShiftRight");
  await expect.element(dialog).not.toBeInTheDocument();
  shift(composer, "ShiftLeft");
  await expect.element(dialog).toBeVisible();
  const field = page.getByRole("textbox", { name: "Message" });
  await expect.element(field).toHaveFocus();
  await expect.element(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await userEvent.keyboard("The photo picker should remember the last album.{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByRole("textbox", { name: "Original" })).toHaveFocus();
  expect(composer.value).toBe("Hold the release until");
  expect(composer.selectionStart).toBe(22);
  expect(fireEntries.all()).toMatchObject([
    {
      state: "waiting",
      environmentId: attic,
      pictures: [],
      input: { text: "The photo picker should remember the last album." },
    },
  ]);
});

it("the footer keeps the hidden screenshot preview sharp, restores omitted view rows and takes pasted pictures without a Hide action", async () => {
  await using _environment = environment();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 72;
  const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
  const entry = await fireEntries.create(attic, view, {
    id: "aabb",
    captureId: "aabb",
    name: "browser.png",
    mimeType: "image/png",
    blob: png,
    source: {
      kind: "snap-shot",
      appName: "Browser",
      windowTitle: "Photo limits — Recipes",
      capturedAt: "2026-12-26T12:00:00.000Z",
    },
  });
  openFireBox({ entryId: entry.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Hide", exact: true }).click();
  await expect.element(dialog.getByRole("button", { name: "Show", exact: true })).toBeVisible();
  const pill = document.querySelector('[data-fire-picture="hidden"] img')!;
  expect(getComputedStyle(pill).filter).toContain("blur");
  await dialog.getByRole("button", { name: "Preview Browser screenshot" }).click();
  await expect.element(page.getByText("Hidden", { exact: true })).toBeVisible();
  const preview = page.getByRole("img", { name: "Photo limits — Recipes" });
  await expect.element(preview).toBeVisible();
  expect(getComputedStyle(preview.element()).filter).toBe("none");
  await page
    .getByRole("dialog", { name: "Photo limits — Recipes" })
    .getByRole("button", { name: "Show" })
    .click();
  await expect.element(page.getByText("Hidden", { exact: true })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await dialog.getByRole("button", { name: "Release captain" }).click();
  await expect.element(page.getByText("“Two things are open for 2.4”")).toBeVisible();
  await dialog.getByRole("button", { name: "Leave out Last link" }).click();
  await expect.element(dialog.getByRole("button", { name: "Restore Last link" })).toBeVisible();
  for (const label of ["Scrolled to", "Thread", "Side workspace", "Terminal", "T3 Code"]) {
    await dialog.getByRole("button", { name: "Leave out " + label }).click();
  }
  await dialog.getByRole("button", { name: "View left out" }).click();
  await expect.element(dialog.getByRole("button", { name: "Release captain" })).toBeVisible();
  const data = new DataTransfer();
  data.items.add(new File([png], "pasted.png", { type: "image/png" }));
  const field = dialog.getByRole("textbox", { name: "Message" }).element();
  field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  await expect.element(dialog.getByRole("button", { name: "Remove pasted.png" })).toBeVisible();
  expect(dialog.getByRole("button", { name: "Hide", exact: true }).elements()).toHaveLength(1);
  await dialog.getByRole("button", { name: "Remove Browser screenshot" }).click();
  await expect.element(dialog.getByRole("button", { name: "Hide" })).not.toBeInTheDocument();
  expect(fireEntries.all()[0]?.pictures.map((item) => item.name)).toEqual(["pasted.png"]);
});

function desktop() {
  let pressed: ((event: DesktopFireKeyEvent) => void) | undefined;
  let completed: ((event: DesktopFireCaptureEvent) => void) | undefined;
  const allowed: boolean[] = [];
  const discarded: string[] = [];
  return {
    press: (event: DesktopFireKeyEvent) => pressed!(event),
    finish: (event: DesktopFireCaptureEvent) => completed!(event),
    allowed,
    discarded,
    bridge: {
      onFireKey(listener: typeof pressed) {
        pressed = listener;
        return () => {
          pressed = undefined;
        };
      },
      onCapture(listener: typeof completed) {
        completed = listener;
        return () => {
          completed = undefined;
        };
      },
      requestSnapShotPermissions: async (text: boolean) => {
        allowed.push(text);
      },
      discardCapture: async (id: string) => {
        discarded.push(id);
      },
      onSnapShotEvent: () => () => {},
      getLocalEnvironmentBootstraps: () => [],
      getLocalEnvironmentEnabled: () => false,
      getSnapShotState: async () => ({ shortcutRegistered: true }),
    },
  };
}

it("buffers desktop permission and failure events, never prompts on its own and queues Enter during capture", async () => {
  await using _environment = environment();
  const ipc = desktop();
  using _bridge = stubGlobal("desktopBridge", ipc.bridge);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  ipc.finish({ id: "aa", state: "off", reason: "permission" });
  ipc.press({ captureId: "aa", inFront: false });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog.getByRole("button", { name: "Allow", exact: true })).toBeVisible();
  expect(ipc.allowed).toEqual([]);
  await dialog.getByRole("button", { name: "Allow", exact: true }).click();
  expect(ipc.allowed).toEqual([false]);
  expect(readView(fireView(fireEntries.all()[0]!.input)?.payload).inFront).toBe(false);
  ipc.press({ captureId: "bb", inFront: true });
  await expect.element(dialog.getByText("Capturing…")).toBeVisible();
  ipc.finish({ id: "bb", state: "failed", reason: "failed" });
  await expect.element(dialog.getByText("Couldn't capture")).toBeVisible();
  ipc.press({ captureId: "cc", inFront: true });
  await expect.element(dialog.getByText("Capturing…")).toBeVisible();
  await expect.element(dialog.getByText("Couldn't capture")).not.toBeInTheDocument();
  await dialog.getByRole("textbox", { name: "Message" }).fill("Check this");
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(fireEntries.all()).toMatchObject([
    { state: "capturing", pictures: [{ captureId: "cc", pendingCapture: true }] },
  ]);
});

it("lets the local shortcut request a capture once when native shortcuts are off, despite a simultaneous native event", async () => {
  await using _environment = environment();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    fireEnvironmentId: attic,
    fireFromOtherApps: false,
  });
  const ipc = desktop();
  const captures: string[] = [];
  using _bridge = stubGlobal("desktopBridge", {
    ...ipc.bridge,
    requestFireCapture: async () => {
      captures.push("aa");
      ipc.finish({ id: "aa", state: "off", reason: "disabled" });
      return { captureId: "aa" };
    },
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <textarea aria-label="Original" />
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const target = screen.container.querySelector("textarea")!;
  target.focus();
  shift(target, "ShiftLeft");
  shift(target, "ShiftRight");
  ipc.press({ captureId: "bb", inFront: true });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Capturing…")).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("button", { name: "Allow", exact: true }))
    .not.toBeInTheDocument();
  expect(captures).toEqual(["aa"]);
  expect(ipc.discarded).toEqual(["bb"]);
  expect(fireEntries.all()[0]?.pictures).toHaveLength(0);
});

it("keeps capture results received while opening a shared panel and hides the panel on Escape", async () => {
  await using _environment = environment();
  const ipc = desktop();
  const frame = document.body.appendChild(document.createElement("iframe"));
  const child = frame.contentWindow!;
  using _child = {
    [Symbol.dispose]: () => {
      child.dispatchEvent(new Event("pagehide"));
      frame.remove();
    },
  };
  const allowed = Promise.withResolvers<void>();
  const showed = Promise.withResolvers<void>();
  const hidden = Promise.withResolvers<void>();
  const calls: string[] = [];
  const staged = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  let seen = false;
  const remove = fireEntries.subscribe(() => {
    const row = fireEntries.all()[0];
    if (!row) return;
    if (row.pictures.some((item) => item.pendingCapture)) {
      seen = true;
      staged.resolve();
    } else if (seen) done.resolve();
  });
  using _unsubscribe = { [Symbol.dispose]: remove };
  using _open = stubGlobal("open", (url: string, name: string) => {
    calls.push("open " + url + " " + name);
    return child;
  });
  using _bridge = stubGlobal("desktopBridge", {
    ...ipc.bridge,
    allowFirePanel: async (name: string) => {
      calls.push("allow " + name);
      await allowed.promise;
    },
    showFirePanel: async (name: string) => {
      calls.push("show " + name + " " + child.document.title);
      showed.resolve();
    },
    resizeFirePanel: async () => {},
    hideFirePanel: async (name: string) => {
      calls.push("hide " + name);
      hidden.resolve();
    },
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  ipc.press({ captureId: "ee", inFront: false });
  await staged.promise;
  ipc.finish({ id: "ee", state: "failed", reason: "failed" });
  await done.promise;
  allowed.resolve();
  await showed.promise;
  expect(child.document.querySelector("[data-fire-box]")?.textContent).toContain(
    "Couldn't capture",
  );
  expect(document.querySelector("[data-fire-box]")).toBeNull();
  child.document
    .querySelector("textarea")!
    .dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  await hidden.promise;
  expect(calls).toEqual([
    "allow t3-fire-panel",
    "open about:blank t3-fire-panel",
    "show t3-fire-panel Fire and forget",
    "hide t3-fire-panel",
  ]);
});

it.each(["typing", "Enter"] as const)(
  "saves microphone audio before transcription when %s stops recording",
  async (action) => {
    await using _environment = environment();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    using _microphone = vi
      .spyOn(navigator.mediaDevices, "getUserMedia")
      .mockResolvedValue(new MediaStream());
    using _context = stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    );
    const samples = Float32Array.from([0.15, 0.25, 0.1]);
    using _worklet = stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          onmessage: (_: { data: Float32Array | "stopped" }) => {},
          postMessage(message: string) {
            if (message === "start") this.onmessage({ data: samples });
            if (message === "stop") this.onmessage({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    );
    const ipc = desktop();
    const received = Promise.withResolvers<Uint8Array>();
    const result = Promise.withResolvers<string>();
    using _bridge = stubGlobal("desktopBridge", {
      ...ipc.bridge,
      appleSpeech: {
        supportedLocales: async () => ["en-US"],
        prepare: async () => ({ ok: true, value: "en-US" }),
        transcribe: async ({ pcm }: { pcm: Uint8Array }) => {
          received.resolve(pcm);
          return { ok: true, value: await result.promise };
        },
      },
    });
    chooseAudioDestination({ kind: "device" });
    using _reset = { [Symbol.dispose]: () => chooseAudioDestination(null) };
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <FireHost />
      </AppAtomRegistryProvider>,
    );
    ipc.press({ inFront: true });
    const dialog = page.getByRole("dialog", { name: "Fire and forget" });
    await expect.element(dialog.getByRole("button", { name: "Stop recording" })).toBeVisible();
    const waiting = Promise.withResolvers<void>();
    const stop = fireEntries.subscribe(() => {
      if (fireEntries.all()[0]?.state === "waiting") waiting.resolve();
    });
    using _unsubscribe = { [Symbol.dispose]: stop };
    await userEvent.keyboard(action === "typing" ? "x" : "{Enter}");
    expect(Array.from(await received.promise)).toEqual(Array.from(new Uint8Array(samples.buffer)));
    const stored = fireEntries.all()[0]!;
    expect(stored.recording?.size).toBe(samples.byteLength);
    expect(stored.state).toBe("transcribing");
    if (action === "Enter") await expect.element(dialog).not.toBeInTheDocument();
    result.resolve("Remember the album");
    if (action === "typing") {
      await expect
        .element(dialog.getByRole("textbox", { name: "Message" }))
        .toHaveValue("Remember the album x");
      await userEvent.keyboard("{Enter}");
    }
    await waiting.promise;
    await expect.element(dialog).not.toBeInTheDocument();
    expect(fireEntries.all()).toHaveLength(1);
    expect(fireEntries.all()[0]!.input.text).toBe(
      action === "typing" ? "Remember the album x" : "Remember the album",
    );
  },
);

it("preserves and transcribes an active browser recording on Escape instead of cancelling it", async () => {
  await using _environment = environment();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using _microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue(new MediaStream());
  using _context = stubGlobal(
    "AudioContext",
    class {
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() {
        return { connect() {} };
      }
      resume = async () => {};
      close = async () => {};
    },
  );
  const samples = Float32Array.from([0.2, 0.3, 0.1]);
  using _worklet = stubGlobal(
    "AudioWorkletNode",
    class {
      port = {
        onmessage: (_: { data: Float32Array | "stopped" }) => {},
        postMessage(message: string) {
          if (message === "start") this.onmessage({ data: samples });
          if (message === "stop") this.onmessage({ data: "stopped" });
        },
        close() {},
      };
      connect() {}
      disconnect() {}
    },
  );
  const ipc = desktop();
  const transcribed = Promise.withResolvers<void>();
  using _bridge = stubGlobal("desktopBridge", {
    ...ipc.bridge,
    appleSpeech: {
      supportedLocales: async () => ["en-US"],
      prepare: async () => ({ ok: true, value: "en-US" }),
      transcribe: async () => {
        transcribed.resolve();
        return { ok: true, value: "Keep this thought" };
      },
    },
  });
  chooseAudioDestination({ kind: "device" });
  using _reset = { [Symbol.dispose]: () => chooseAudioDestination(null) };
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  ipc.press({ inFront: true });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog.getByRole("button", { name: "Stop recording" })).toBeVisible();
  const field = dialog.getByRole("textbox", { name: "Message" }).element();
  field.focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await transcribed.promise;
  await expect.poll(() => fireEntries.all()[0]?.input.text).toBe("Keep this thought");
  expect(fireEntries.all()[0]?.state).toBe("draft");
});

it("converts unsupported pasted image formats such as BMP to PNG so upload succeeds", async () => {
  await using _environment = environment();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const entry = await fireEntries.create(attic, view);
  openFireBox({ entryId: entry.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  // Minimal valid 1x1 24-bit BMP (58 bytes).
  const bmpBytes = new Uint8Array([
    0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00, 0x28, 0x00,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x18, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x13, 0x0b, 0x00, 0x00, 0x13, 0x0b, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0x00,
  ]);
  const data = new DataTransfer();
  data.items.add(new File([bmpBytes], "pixel.bmp", { type: "image/bmp" }));
  const field = dialog.getByRole("textbox", { name: "Message" }).element();
  field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  await expect.poll(() => fireEntries.all()[0]?.pictures.length).toBe(1);
  expect(fireEntries.all()[0]?.pictures[0]?.mimeType).toBe("image/png");
});

it("still closes on Escape after a failed paste attempt", async () => {
  await using _environment = environment();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const entry = await fireEntries.create(attic, view);
  openFireBox({ entryId: entry.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  using _updateSpy = vi
    .spyOn(fireEntries, "updatePictures")
    .mockRejectedValueOnce(new Error("disk full"));
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 4;
  const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
  const data = new DataTransfer();
  data.items.add(new File([png], "broken.png", { type: "image/png" }));
  const field = dialog.getByRole("textbox", { name: "Message" }).element();
  field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("records a second dictation in the same box and includes both takes on Enter", async () => {
  await using _environment = environment();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  using _microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue(new MediaStream());
  using _context = stubGlobal(
    "AudioContext",
    class {
      audioWorklet = { addModule: async () => {} };
      createMediaStreamSource() {
        return { connect() {} };
      }
      resume = async () => {};
      close = async () => {};
    },
  );
  let takeIndex = 0;
  using _worklet = stubGlobal(
    "AudioWorkletNode",
    class {
      port = {
        onmessage: (_: { data: Float32Array | "stopped" }) => {},
        postMessage(message: string) {
          if (message === "start") {
            takeIndex += 1;
            this.onmessage({ data: Float32Array.from([takeIndex * 0.1, 0.2]) });
          }
          if (message === "stop") this.onmessage({ data: "stopped" });
        },
        close() {},
      };
      connect() {}
      disconnect() {}
    },
  );
  const ipc = desktop();
  let calls = 0;
  using _bridge = stubGlobal("desktopBridge", {
    ...ipc.bridge,
    appleSpeech: {
      supportedLocales: async () => ["en-US"],
      prepare: async () => ({ ok: true, value: "en-US" }),
      transcribe: async () => {
        calls += 1;
        return { ok: true, value: calls === 1 ? "First part" : "second part" };
      },
    },
  });
  chooseAudioDestination({ kind: "device" });
  using _reset = { [Symbol.dispose]: () => chooseAudioDestination(null) };
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  ipc.press({ inFront: true });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog.getByRole("button", { name: "Stop recording" })).toBeVisible();
  await userEvent.keyboard("and");
  await expect
    .element(dialog.getByRole("textbox", { name: "Message" }))
    .toHaveValue("First part and");
  const field = dialog.getByRole("textbox", { name: "Message" }).element();
  field.focus();
  field.dispatchEvent(
    new KeyboardEvent("keydown", {
      code: "KeyD",
      key: "d",
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await expect.element(dialog.getByRole("button", { name: "Stop recording" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.poll(() => fireEntries.all()[0]?.state).toBe("waiting");
  expect(fireEntries.all()[0]?.input.text).toBe("First part and second part");
});

it("preserves mid-text caret position across the command palette handoff and restores it on close", async () => {
  await using _environment = environment();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <textarea aria-label="Original" defaultValue="Hold the release until Friday" />
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  composer.setSelectionRange(9, 16);
  dispatchCommandPalette({ _tag: "SetOpen", open: true });
  await openFireBoxFromPalette();
  expect(consumeFireFocusHandoff()).toBe(true);
  expect(consumeFireFocusHandoff()).toBe(false);
  dispatchCommandPalette({ _tag: "SetOpen", open: false });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(screen.getByRole("textbox", { name: "Original" })).toHaveFocus();
  expect(composer.selectionStart).toBe(9);
  expect(composer.selectionEnd).toBe(16);
});

it("gates live notices to the originating tab and warns instead of saying Fired behind a blocked item", async () => {
  await using _environment = environment();
  const added: Array<{ id: string | undefined; title: unknown }> = [];
  using _toastSpy = vi.spyOn(toastManager, "add").mockImplementation((options) => {
    added.push({ id: options.id, title: options.title });
    return options.id ?? "toast";
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const foreign = await fireEntries.create(attic, view);
  await fireEntries.edit(foreign.id, { text: "from another tab" });
  const foreignRow = fireEntries.record(foreign.id)!;
  localStorage.setItem(
    "t3:fire:origin-threads",
    JSON.stringify({
      [foreign.input.threadId]: { at: Date.parse(foreign.createdAt), tabId: "other-tab-id" },
    }),
  );
  await fireEntries.commit(foreignRow, {
    ...foreignRow,
    order: 1,
    entry: { ...foreignRow.entry, state: "waiting", sendError: "Refused" },
  });
  expect(added.some((item) => item.id === "fire:" + foreign.input.threadId)).toBe(false);

  const second = await fireEntries.create(attic, view);
  await fireEntries.edit(second.id, { text: "second message" });
  await fireEntries.fire(second.id);
  const secondToast = added.find((item) => item.id === "fire:" + second.input.threadId);
  expect(secondToast?.title).toBe("Waiting behind an earlier message");
});

it("renders the Mail row and source thread when opened from a mail view", async () => {
  await using _environment = environment();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <FireHost />
    </AppAtomRegistryProvider>,
  );
  const mailView: ViewContextRecord = {
    version: 1,
    kind: "view",
    contextId: toKindScopedComposerContextId("view", "mail-test"),
    label: "Which photos should stay full size?",
    payload: {
      inFront: true,
      page: "mailbox",
      thread: null,
      mail: {
        mailId: MailId.make("7a9851c6-2855-406e-809b-a1fc02e35bcd"),
        title: "Which photos should stay full size?",
        from: { environmentId: attic, threadId: "photo-upload", title: "Photo upload" },
      },
    },
  };
  const entry = await fireEntries.create(attic, mailView);
  openFireBox({ entryId: entry.id });
  const dialog = page.getByRole("dialog", { name: "Fire and forget" });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Which photos should stay full size?" }).click();
  await expect
    .element(dialog.getByText("Which photos should stay full size? · Photo upload"))
    .toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Leave out Mail" })).toBeVisible();
});

it("keeps the Fire and forget heading legible at 390px when Transcription failed and Retry show", async () => {
  await using _environment = environment();
  await page.viewport(390, 844);
  try {
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <FireHost />
      </AppAtomRegistryProvider>,
    );
    const entry = await fireEntries.create(attic, view);
    openFireBox({ entryId: entry.id });
    const dialog = page.getByRole("dialog", { name: "Fire and forget" });
    await expect.element(dialog).toBeVisible();
    const row = fireEntries.record(entry.id)!;
    await fireEntries.commit(row, {
      ...row,
      entry: {
        ...row.entry,
        state: "untranscribed",
        transcriptionError: "Microphone audio could not be transcribed.",
      },
    });
    const heading = dialog.getByRole("heading", { name: "Fire and forget" });
    await expect.element(heading).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeVisible();
    const status = dialog.getByRole("status");
    await expect.element(status).toBeVisible();
    expect(status.element().textContent).toContain("Transcription failed");

    const boxRect = dialog.element().getBoundingClientRect();
    const headingEl = heading.element() as HTMLElement;
    const headingRect = headingEl.getBoundingClientRect();
    const statusRect = status.element().getBoundingClientRect();
    const retryRect = retry.element().getBoundingClientRect();

    expect(headingEl.scrollWidth).toBeLessThanOrEqual(headingEl.clientWidth + 1);
    expect(headingRect.width).toBeGreaterThanOrEqual(80);
    expect(statusRect.right).toBeLessThanOrEqual(boxRect.right + 1);
    expect(retryRect.right).toBeLessThanOrEqual(boxRect.right + 1);
    expect(
      Math.abs(statusRect.top + statusRect.height / 2 - (retryRect.top + retryRect.height / 2)),
    ).toBeLessThan(4);
    expect(statusRect.top).toBeGreaterThanOrEqual(headingRect.bottom - 1);
  } finally {
    await page.viewport(1280, 720);
  }
});
