import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopSnapShotState,
  type ClientSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent, page } from "vite-plus/test/browser";
import { FakeEnvironmentConnection } from "../../../test/FakeEnvironmentConnection";
import { installFakeEnvironment } from "../../../test/fakeEnvironment";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { TooltipProvider } from "../ui/tooltip";
import { FireAndForgetSettings } from "./FireAndForgetSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import "~/index.css";

function setup(state: Partial<DesktopSnapShotState> = {}) {
  const cleanup = new DisposableStack();
  const previous = getClientSettings();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  const settings = {
    ...DEFAULT_CLIENT_SETTINGS,
    snapShotEnabled: false,
    snapShotFlash: false,
    snapShotPlaySound: false,
    snapShotAnimations: false,
  };
  __setClientSettingsForTests(settings);
  cleanup.use(installFakeEnvironment([]));
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  cleanup.defer(() => platform.mockRestore());
  const bridge = {
    getClientPlatform: () => "darwin",
    setClientSettings: vi.fn(async (_settings: ClientSettings) => {}),
    getClientSettings: async () => settings,
    getSnapShotState: async (): Promise<DesktopSnapShotState> => ({
      mode: "direct",
      shortcut: getClientSettings().snapShotShortcut,
      shortcutRegistered: true,
      shortcutMessage: null,
      message: null,
      ...state,
    }),
    setSnapShotShortcutSuppressed: vi.fn(async (_suppressed: boolean) => {}),
    checkSnapShotShortcut: vi.fn(async () => ({ available: true, message: null })),
    requestSnapShotPermissions: vi.fn(),
    setupSnapShot: vi.fn(),
    onCapture: vi.fn(),
    listPendingCaptures: vi.fn(),
  };
  cleanup.use(stubGlobal("desktopBridge", bridge));
  return { bridge, [Symbol.dispose]: () => cleanup.dispose() };
}

const renderSettings = () =>
  render(
    <FakeEnvironmentConnection>
      <SettingsScopeProvider search={{}} deviceOnly onChange={() => undefined}>
        <TooltipProvider>
          <FireAndForgetSettings />
        </TooltipProvider>
      </SettingsScopeProvider>
    </FakeEnvironmentConnection>,
    { router: "/settings/fire-and-forget" },
  );

it("names a taken command, blocks Save and preserves unrelated settings on a successful edit", async () => {
  using fixture = setup();
  await using screen = await renderSettings();
  const recorder = screen.getByRole("button", { name: /Record shortcut/ });
  await userEvent.click(recorder);
  await userEvent.keyboard("{Meta>}j{/Meta}");
  await expect
    .element(screen.getByText("T3 Code already uses this for “Terminal: Toggle”."))
    .toBeVisible();
  const save = screen.getByRole("button", { name: "Save" });
  await expect.element(save).toBeDisabled();
  expect(fixture.bridge.checkSnapShotShortcut).not.toHaveBeenCalled();
  await userEvent.click(recorder);
  await userEvent.keyboard("{Control>}{Alt>}9{/Alt}{/Control}");
  await expect.element(save).toBeEnabled();
  await userEvent.click(save);
  await expect.element(save).not.toBeInTheDocument();
  expect(getClientSettings()).toMatchObject({
    snapShotShortcut: { key: "9", ctrlKey: true, altKey: true },
    snapShotEnabled: false,
    snapShotAnimations: false,
    snapShotFlash: false,
    snapShotPlaySound: false,
    snapShotIncludeAccessibility: true,
  });
  expect(fixture.bridge.onCapture).not.toHaveBeenCalled();
  expect(fixture.bridge.listPendingCaptures).not.toHaveBeenCalled();
});

it("keeps the key and reminder usable without requesting screen access", async () => {
  using fixture = setup({ macPermissions: { screenRecording: false, accessibility: false } });
  await using screen = await renderSettings();
  await expect.element(screen.getByText("Screen Recording is off.")).toBeVisible();
  for (const name of [
    "From any app",
    "Screenshot",
    "Include app text",
    "Daily mail about unsent drafts",
  ]) {
    await expect.element(screen.getByRole("switch", { name })).toBeChecked();
  }
  const time = screen.getByLabelText("Daily mail time");
  await expect.element(time).toHaveValue("18:00");
  await userEvent.fill(time, "17:45");
  await userEvent.click(screen.getByRole("switch", { name: "Daily mail about unsent drafts" }));
  expect(getClientSettings().fireReminderAt).toBeNull();
  await userEvent.click(screen.getByRole("switch", { name: "Daily mail about unsent drafts" }));
  await expect.element(time).toHaveValue("17:45");
  await userEvent.click(screen.getByRole("switch", { name: "From any app" }));
  expect(getClientSettings().fireFromOtherApps).toBe(false);
  expect(getClientSettings().fireScreenshot).toBe(true);
  expect(fixture.bridge.requestSnapShotPermissions).not.toHaveBeenCalled();
  expect(fixture.bridge.setupSnapShot).not.toHaveBeenCalled();
});

it("offers the missing Accessibility permission beside app text once screen access is granted", async () => {
  using fixture = setup({ macPermissions: { screenRecording: true, accessibility: false } });
  await using screen = await renderSettings();
  await expect.element(screen.getByText("Accessibility is off.")).toBeVisible();
  const allow = screen.getByRole("button", { name: "Allow" });
  expect(allow.element().closest("#fire-app-text")).not.toBeNull();
  await userEvent.click(allow);
  await expect.element(page.getByRole("dialog", { name: "Include app text" })).toBeVisible();
  expect(fixture.bridge.setupSnapShot).not.toHaveBeenCalled();
});

it("opens Wayland shortcut setup without needing screenshot permission first", async () => {
  using fixture = setup({
    mode: "portal",
    linuxBackend: "gnome-extension",
    shortcutRegistered: false,
    gnomeExtension: { status: "not-installed", message: "Extension missing" },
  });
  await using screen = await renderSettings();
  await expect
    .element(screen.getByText("This desktop needs another shortcut outside T3 Code."))
    .toBeVisible();
  await userEvent.click(
    screen.container.querySelector<HTMLButtonElement>(
      "#fire-from-other-apps button:not([role=switch])",
    )!,
  );
  await expect.element(page.getByRole("dialog", { name: "Choose your shortcut" })).toBeVisible();
  expect(fixture.bridge.requestSnapShotPermissions).not.toHaveBeenCalled();
});
