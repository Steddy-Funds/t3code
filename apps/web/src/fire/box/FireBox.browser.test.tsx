import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, type ViewContextRecord } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { FireHost } from "../FireHost";
import { fireEntries } from "../outbox";
import { FIRE_DATABASE } from "../outbox/database";
import { openFireBox } from "./index";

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
