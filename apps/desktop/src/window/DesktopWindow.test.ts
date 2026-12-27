import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DesktopSnapShotId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/1.2.3"),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ]),
    getCursorScreenPoint: () => ({ x: 250, y: 250 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1100, height: 780 } }),
    getDisplayMatching: vi.fn(() => ({ workAreaSize: { width: 1024, height: 1040 } })),
  },
}));

import { firePanelFor } from "../fire/DesktopFirePanel.ts";
import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { FIRE_CAPTURE_CHANNEL, FIRE_KEY_CHANNEL, QUIT_SHORTCUT_CHANNEL } from "../ipc/channels.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { QUIT_HOLD_DURATION_MS } from "./QuitHold.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import { watchMailPresence } from "./DesktopMailPresence.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  let zoomLevel = 0;
  const webContents = {
    id: 1,
    isCrashed: vi.fn(() => false),
    ipc: { once: vi.fn(), removeListener: vi.fn() },
    session: {
      setPermissionRequestHandler: vi.fn(),
      availableSpellCheckerLanguages: ["en-GB", "en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      webRequest: {
        onBeforeSendHeaders: vi.fn(),
      },
    },
    copyImageAt: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "t3code-dev://app/"),
    getZoomLevel: vi.fn(() => zoomLevel),
    getZoomFactor: vi.fn(() => 1.2 ** zoomLevel),
    setZoomLevel: vi.fn((level: number) => {
      zoomLevel = level;
    }),
    isLoadingMainFrame: vi.fn(() => false),
    navigationHistory: {
      canGoBack: vi.fn(() => true),
      canGoForward: vi.fn(() => true),
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn<(eventName: string, listener: (...args: readonly unknown[]) => void) => void>(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    toggleDevTools: vi.fn(),
  };

  const window = {
    close: vi.fn(),
    destroy: vi.fn(),
    hide: vi.fn(),
    isFocused: vi.fn(() => false),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    focus: vi.fn(),
    getBackgroundColor: vi.fn(() => "#000000"),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setFullScreen: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    loadURL: window.loadURL,
    maximize: window.maximize,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    reloadIgnoringCache: webContents.reloadIgnoringCache,
    toggleDevTools: webContents.toggleDevTools,
    navigationHistory: webContents.navigationHistory,
    setIgnoreMenuShortcuts: webContents.setIgnoreMenuShortcuts,
    send: webContents.send,
    setZoomLevel: webContents.setZoomLevel,
    setWindowButtonPosition: window.setWindowButtonPosition,
    setBackgroundThrottling: webContents.setBackgroundThrottling,
    setAutoHideCursor: window.setAutoHideCursor,
    setFullScreen: window.setFullScreen,
    setOpacity: window.setOpacity,
    webContentsListeners,
    webContentsOnce: webContents.once,
    windowListeners,
  };
}

const layerDesktopClientSettings = Layer.mock(DesktopClientSettings.DesktopClientSettings)({
  get: Effect.succeedNone,
});

const layerElectronApp = Layer.mock(ElectronApp.ElectronApp)({
  quit: Effect.void,
  preferredSystemLanguages: Effect.succeed(["en-US"]),
});

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const layerDesktopServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronTheme["Service"]);

const layerDesktopEnvironmentFor = (platform: NodeJS.Platform) =>
  DesktopEnvironment.layer({ ...environmentInput, platform }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_PORT: "3773",
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
        }),
      ),
    ),
  );

const layerDesktopEnvironment = layerDesktopEnvironmentFor(environmentInput.platform);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function layerTest(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly setPreviewMainWindow?: (window: Electron.BrowserWindow) => Effect.Effect<void>;
  readonly destroyAll?: Effect.Effect<void>;
  readonly onWindowCreate?: Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
  readonly onCopyText?: (text: string) => Effect.Effect<void>;
  readonly onPopupTemplate?: (input: ElectronMenu.ElectronMenuTemplateInput) => Effect.Effect<void>;
  readonly previewZoomReapplies?: number[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
  readonly focusedWindow?: Electron.BrowserWindow;
  readonly fallbackWindow?: Electron.BrowserWindow;
  readonly platform?: NodeJS.Platform;
  readonly appearanceWindows?: ReadonlyArray<{
    readonly window: Electron.BrowserWindow;
    readonly titleBarOverlay: boolean;
  }>;
  readonly primaryPasteEnabled?: boolean;
  readonly previewPasskeyBridgeEnabled?: boolean;
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const layerDesktopAppSettings = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setUpdateChannel: () => Effect.die("unexpected update channel change"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    setCustomFrontend: () => Effect.die("unexpected custom frontend change"),
    setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.andThen(input.onWindowCreate ?? Effect.void),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow).pipe(
      Effect.map(Option.orElse(() => Option.fromNullishOr(input.fallbackWindow ?? null))),
    ),
    focusedMainOrFirst:
      input.focusedWindow === undefined
        ? Ref.get(input.mainWindow)
        : Effect.succeedSome(input.focusedWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: input.destroyAll ?? Effect.void,
    syncAllAppearance: (sync) =>
      input.appearanceWindows === undefined
        ? sync(input.window, { titleBarOverlay: true })
        : Effect.forEach(
            input.appearanceWindows,
            ({ window, titleBarOverlay }) => sync(window, { titleBarOverlay }),
            { discard: true },
          ),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDesktopAssets,
        Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
          register: () => Effect.void,
          recordMetrics: () => Effect.void,
          shutdown: Effect.void,
        }),
        input.platform === undefined
          ? layerDesktopEnvironment
          : layerDesktopEnvironmentFor(input.platform),
        layerDesktopAppSettings,
        layerDesktopClientSettings,
        layerDesktopServerExposure,
        DesktopState.layer,
        layerElectronApp,
        Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({
          onSimpleEvent: () => Effect.void,
          getSystemIdleTime: Effect.succeed(0),
          getSystemIdleState: () => Effect.succeed("active"),
        }),
        Layer.succeed(ElectronMenu.ElectronMenu, {
          pasteAndMatchStyle: Effect.void,
          setApplicationMenu: () => Effect.void,
          showContextMenu: () => Effect.succeedNone,
          popupTemplate: input.onPopupTemplate ?? (() => Effect.void),
        }),
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(true),
          copyText: input.onCopyText ?? (() => Effect.void),
          showItemInFolder: () => Effect.void,
        } satisfies ElectronShell.ElectronShell["Service"]),
        layerElectronTheme,
        layerElectronWindow,
        Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, {
          enabled: input.primaryPasteEnabled ?? true,
        }),
        Layer.mock(PreviewPasskeys.PreviewPasskeys)({
          bridgeEnabled: input.previewPasskeyBridgeEnabled ?? false,
          installSessionHandlers: () => {},
          attachGuest: () => () => {},
        }),
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: input.setPreviewMainWindow ?? (() => Effect.void),
          prepareWebview: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
          getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          reapplyZoom: () =>
            Effect.sync(() => {
              input.previewZoomReapplies?.push(input.window.webContents.getZoomLevel());
            }),
        }),
      ),
    ),
    Layer.merge(DesktopState.layer),
  );
}

const captureOne = DesktopSnapShotId.make("11111111-1111-4111-8111-111111111111");
const captureTwo = DesktopSnapShotId.make("22222222-2222-4222-8222-222222222222");

describe("DesktopWindow", () => {
  it.effect.each(["darwin", "linux", "win32"] as const)(
    "keeps reporting from a hidden Mac window but leaves before a real close on %s",
    (platform) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const layer = layerTest({
          platform,
          window: fake.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopWindow.DesktopWindow;
          yield* desktop.handleBackendReady(new URL("http://127.0.0.1:3773"));
          fake.windowListeners.get("ready-to-show")?.();
          fake.webContentsListeners.get("did-finish-load")!();
          yield* TestClock.adjust(1);
          const preventDefault = vi.fn();
          fake.windowListeners.get("close")?.({ preventDefault });
          yield* TestClock.adjust(1);
          assert.lengthOf(preventDefault.mock.calls, 1);
          if (platform === "darwin") {
            assert.lengthOf(vi.mocked(fake.window.hide).mock.calls, 1);
            yield* TestClock.adjust("30 seconds");
            assert.lengthOf(
              fake.send.mock.calls.filter(([name]) => name === "desktop:mail-presence"),
              2,
            );
            assert.isFalse(fake.send.mock.calls.some(([name]) => name === "desktop:leave-mailbox"));
          } else {
            assert.isTrue(fake.send.mock.calls.some(([name]) => name === "desktop:leave-mailbox"));
            assert.isEmpty(vi.mocked(fake.window.close).mock.calls);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(vi.mocked(fake.window.close).mock.calls, 1);
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "sends initial mail presence even if Electron still reports loading at did-finish-load",
    () =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        vi.mocked(fake.window.webContents.isLoadingMainFrame).mockReturnValue(true);
        const layer = layerTest({
          window: fake.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          createdWindowOptions: [],
        });
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.isEmpty(fake.send.mock.calls);
          fake.webContentsListeners.get("did-finish-load")!();
          yield* TestClock.adjust(1);
          const sent = fake.send.mock.calls.filter(([name]) => name === "desktop:mail-presence");
          assert.lengthOf(sent, 1);
          assert.isTrue(sent[0]![1].active);
          assert.isNotEmpty(sent[0]![1].name);
          fake.windowListeners.get("closed")!();
          yield* TestClock.adjust("1 minute");
          assert.lengthOf(
            fake.send.mock.calls.filter(([name]) => name === "desktop:mail-presence"),
            1,
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("queues reloads during publication and survives a failed presence sample", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<boolean>();
      const resume = yield* Deferred.make<void>();
      let calls = 0;
      const loaded = yield* watchMailPresence((active) =>
        Effect.gen(function* () {
          yield* Queue.offer(sent, active);
          if (++calls === 1) yield* Deferred.await(resume);
          if (calls === 2) return yield* Effect.die("renderer unavailable");
        }),
      );
      loaded();
      assert.isTrue(yield* Queue.take(sent));
      loaded();
      yield* Deferred.succeed(resume, undefined);
      yield* TestClock.adjust(1);
      assert.strictEqual(calls, 2);
      loaded();
      yield* TestClock.adjust(1);
      assert.strictEqual(calls, 3);
    }).pipe(
      Effect.provide(
        Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({
          onSimpleEvent: () => Effect.void,
          getSystemIdleTime: Effect.succeed(0),
          getSystemIdleState: () => Effect.succeed("active"),
        }),
      ),
    ),
  );

  it.effect(
    "reports mail presence on load, idle transitions, lock, sleep and slow heartbeats",
    () => {
      const handlers = new Map<string, () => void>();
      let idle = 119;
      const power = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor)({
        onSimpleEvent: (name, notify) =>
          Effect.sync(() => {
            handlers.set(name, notify);
          }),
        getSystemIdleTime: Effect.sync(() => idle),
        getSystemIdleState: () => Effect.succeed("active"),
      });
      return Effect.gen(function* () {
        const reports = yield* Queue.unbounded<boolean>();
        const loaded = yield* watchMailPresence((active) =>
          Queue.offer(reports, active).pipe(Effect.asVoid),
        );
        loaded();
        assert.isTrue(yield* Queue.take(reports));
        idle = 120;
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* Queue.take(reports));
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* Queue.size(reports), 0);
        idle = 0;
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* Queue.take(reports));
        yield* TestClock.adjust("29 seconds");
        assert.strictEqual(yield* Queue.size(reports), 0);
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Queue.take(reports));
        handlers.get("lock-screen")!();
        assert.isFalse(yield* Queue.take(reports));
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* Queue.size(reports), 0);
        handlers.get("suspend")!();
        handlers.get("resume")!();
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(reports), 0);
        handlers.get("unlock-screen")!();
        assert.isTrue(yield* Queue.take(reports));
        handlers.get("suspend")!();
        assert.isFalse(yield* Queue.take(reports));
        handlers.get("resume")!();
        assert.isTrue(yield* Queue.take(reports));
        loaded();
        assert.isTrue(yield* Queue.take(reports));
        yield* TestClock.adjust("28 seconds");
        yield* TestClock.setTime(0);
        handlers.get("resume")!();
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(reports), 0);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Queue.size(reports), 1);
        assert.isTrue(yield* Queue.take(reports));
      }).pipe(Effect.provide(power));
    },
  );

  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("rejects renderer navigations whose origin only serializes as null", () => {
    for (const applicationUrl of ["t3code://app/", "t3code-dev://app/"]) {
      assert.isTrue(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: `${applicationUrl}threads?id=1#latest`,
        }),
        applicationUrl,
      );
    }
    for (const navigationUrl of [
      "t3code://other/",
      "t3code://app.example/",
      "t3code://app:8080/",
      "t3code://user@other/",
      "t3code:app",
      "t3code-dev://app/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "blob:t3code://app/0b5e2c4a",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "t3code://app/",
          navigationUrl,
        }),
        navigationUrl,
      );
    }
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "data:text/html,app",
        navigationUrl: "data:text/html,other",
      }),
    );
  });

  it.effect(
    "opens and reopens the window without backend readiness when local execution is disabled",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          createdWindowOptions: [],
          desktopSettings: {
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: false,
          },
        });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMainIfBackendReady;
          assert.equal(yield* Ref.get(createCount), 1);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(createCount), 2);
          yield* Ref.set(mainWindow, Option.none());
          yield* desktopWindow.dispatchMenuAction("new-thread");
          assert.equal(yield* Ref.get(createCount), 3);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each(["renderer", "backend"] as const)(
    "reveals the painted boot shell when %s becomes ready first",
    (first) =>
      Effect.gen(function* () {
        const fake = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const reveal = vi.fn();
        const painted = Promise.withResolvers<void>();
        yield* Effect.gen(function* () {
          const windows = yield* DesktopWindow.DesktopWindow;
          yield* windows.ensureMain;
          assert.equal(fake.loadURL.mock.calls.length, 1);
          yield* windows.activate;
          yield* windows.revealOrCreateMain;
          yield* windows.dispatchMenuAction("open-settings");
          assert.equal(reveal.mock.calls.length, 0);
          if (first === "backend") {
            yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
            assert.equal(reveal.mock.calls.length, 0);
          }
          fake.windowListeners.get("ready-to-show")?.();
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.equal(reveal.mock.calls.length, 1);
          yield* windows.handleBackendNotReady;
          yield* windows.activate;
          assert.equal(reveal.mock.calls.length, 2);
        }).pipe(
          Effect.provide(
            layerTest({
              window: fake.window,
              createCount,
              mainWindow,
              onReveal: () => {
                reveal();
                painted.resolve();
              },
            }),
          ),
        );
      }),
  );

  it.effect("leaves Cmd+W to the renderer and blocks repeated presses", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const beforeInput = fakeWindow.webContentsListeners.get("before-input-event");
        if (!beforeInput) {
          return yield* Effect.die("before-input-event listener was not registered");
        }

        let prevented = false;
        const event = { preventDefault: () => (prevented = true) };
        const input = {
          type: "keyDown",
          isAutoRepeat: true,
          key: "W",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        };
        beforeInput(event, input);
        assert.isTrue(prevented);

        prevented = false;
        beforeInput(event, { ...input, isAutoRepeat: false });
        assert.isFalse(prevented);

        prevented = false;
        beforeInput(event, { ...input, meta: false });
        assert.isFalse(prevented);

        assert.deepEqual(
          fakeWindow.setIgnoreMenuShortcuts.mock.calls.map(([ignore]) => ignore),
          [true, true, false],
        );
        beforeInput(event, { ...input, key: "r", isAutoRepeat: false });
        assert.isFalse(fakeWindow.setIgnoreMenuShortcuts.mock.lastCall?.[0]);
      }).pipe(Effect.provide(layer));
    }),
  );

  // Chromium hands the main window's zoom level down to embedded preview
  // guests, so every app zoom has to put the preview browser back at its own
  // zoom or zooming the UI drags the previewed page with it.
  it.effect("zooms main with a focused popup and reapplies preview zoom", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const previewZoomReapplies: number[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        previewZoomReapplies,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("out");
        yield* desktopWindow.zoomMain("in");
        yield* desktopWindow.zoomMain("reset");

        assert.deepEqual(
          fakeWindow.setZoomLevel.mock.calls.map(([level]) => level),
          [-0.5, -1, -0.5, 0],
        );
        assert.deepEqual(previewZoomReapplies, [-0.5, -1, -0.5, 0]);
        assert.equal(popup.setZoomLevel.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("routes menu commands to the main window even when a popup has focus", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const popup = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        focusedWindow: popup.window,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        yield* desktopWindow.runMainContentsCommand("reload");
        yield* desktopWindow.runMainContentsCommand("forceReload");
        yield* desktopWindow.runMainContentsCommand("toggleDevTools");
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.deepEqual(fakeWindow.send.mock.calls, [["desktop:menu-action", "open-settings"]]);
        assert.equal(popup.send.mock.calls.length, 0);
        assert.equal(fakeWindow.reload.mock.calls.length, 1);
        assert.equal(fakeWindow.reloadIgnoringCache.mock.calls.length, 1);
        assert.equal(fakeWindow.toggleDevTools.mock.calls.length, 1);
        assert.equal(popup.reload.mock.calls.length, 0);
        assert.equal(popup.reloadIgnoringCache.mock.calls.length, 0);
        assert.equal(popup.toggleDevTools.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not open main or splash windows once quitting has started", () =>
    Effect.gen(function* () {
      const fake = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      yield* Effect.gen(function* () {
        const windows = yield* DesktopWindow.DesktopWindow;
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);

        yield* windows.showConnectingSplash;
        yield* windows.handleBackendReady(new URL("http://127.0.0.1:3773"));
        yield* windows.activate;
        yield* windows.dispatchMenuAction("open-settings");
        for (const creation of [
          windows.createMain,
          windows.ensureMain,
          windows.revealOrCreateMain,
        ]) {
          assert.isTrue(Exit.isFailure(yield* Effect.exit(creation)));
        }

        assert.equal(yield* Ref.get(createCount), 0);
        assert.isTrue(Option.isNone(yield* Ref.get(mainWindow)));
        assert.equal(fake.send.mock.calls.length, 0);
      }).pipe(Effect.provide(layerTest({ window: fake.window, createCount, mainWindow })));
    }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([{ normal: "on display 1", width: 1920, height: 1080, x: 220 }])(
    "persists bounds on the display a maximized window was moved to ($width x $height, normal $normal)",
    ({ width, height, x }) =>
      Effect.gen(function* () {
        const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
        const displayTwo = { x: 1920, y: 0, width, height };
        const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
        getAllDisplays.mockReturnValue([
          { bounds: displayOne, workArea: displayOne },
          { bounds: displayTwo, workArea: displayTwo },
        ] as unknown as Electron.Display[]);
        const fakeWindow = makeFakeBrowserWindow();
        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue(displayTwo);
        fakeWindow.getNormalBounds.mockReturnValue({ x, y: 140, width: 1380, height: 920 });
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
        const mainWindowMaximizedUpdates: boolean[] = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount,
          mainWindow,
          mainWindowBoundsUpdates,
          mainWindowMaximizedUpdates,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const move = fakeWindow.windowListeners.get("move");
          if (!move) {
            return yield* Effect.die("window move listener was not registered");
          }
          move();
          yield* TestClock.adjust(500);
          yield* Effect.promise(() => Promise.resolve());

          const persisted = mainWindowBoundsUpdates.at(-1);
          assert.isDefined(persisted, "maximized window bounds were not persisted");
          const persistedDisplay = [displayOne, displayTwo].findIndex(
            (display) =>
              persisted.x >= display.x &&
              persisted.y >= display.y &&
              persisted.x + persisted.width <= display.x + display.width &&
              persisted.y + persisted.height <= display.y + display.height,
          );
          assert.equal(
            persistedDisplay,
            1,
            `window maximized on display 2 persisted bounds ${JSON.stringify(persisted)}, which restore on display ${persistedDisplay + 1}`,
          );
          assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())),
        );
      }),
  );

  it.effect(
    "brings the window back after the renderer dies more often than the reload budget",
    () =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = layerTest({ window: fakeWindow.window, createCount, mainWindow });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const renderProcessGone = fakeWindow.webContentsListeners.get("render-process-gone");
          if (!renderProcessGone) {
            return yield* Effect.die("render-process-gone listener was not registered");
          }
          for (let crash = 1; crash <= 4; crash++) {
            const loadsBefore = fakeWindow.loadURL.mock.calls.length;
            renderProcessGone({}, { reason: "oom", exitCode: -536870904 });
            yield* TestClock.adjust(crash < 4 ? 1_000 : 60_000);
            yield* Effect.promise(() => Promise.resolve());
            assert.isAbove(
              fakeWindow.loadURL.mock.calls.length,
              loadsBefore,
              `window shows nothing after renderer crash ${crash}`,
            );
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    {
      primaryPasteEnabled: false,
      expected: [PASSKEY_BRIDGE_ARGUMENT, PRIMARY_PASTE_DISABLED_ARGUMENT],
    },
  ])(
    "isolates preview guests and passes them the primary-paste setting (enabled: $primaryPasteEnabled)",
    ({ primaryPasteEnabled, expected }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          primaryPasteEnabled,
          previewPasskeyBridgeEnabled: true,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

          const willAttachWebview = fakeWindow.webContentsListeners.get("will-attach-webview");
          if (!willAttachWebview) {
            return yield* Effect.die("will-attach-webview listener was not registered");
          }
          const webPreferences: Electron.WebPreferences = { preload: "/repo/elsewhere/other.cjs" };
          willAttachWebview({ preventDefault: () => {} }, webPreferences, {
            partition: "persist:t3code-preview-test",
          });

          assert.deepEqual(webPreferences.additionalArguments, expected);
          assert.isTrue(webPreferences.contextIsolation);
          assert.equal(webPreferences.zoomMode, "isolated");
          assert.equal(
            webPreferences.preload,
            "/repo/apps/desktop/dist-electron/preview-pick-preload.cjs",
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        if (!willNavigate) {
          return yield* Effect.die("will-navigate listener was not registered");
        }
        for (const [url, expectedPrevented] of [
          ["t3code-dev://app/threads?id=1#latest", false],
          ["t3code-dev://other/", true],
          ["t3code://app/", true],
        ] as const) {
          const preventDefault = vi.fn();
          willNavigate({ preventDefault }, url);
          assert.equal(preventDefault.mock.calls.length, expectedPrevented ? 1 : 0, url);
        }
        assert.deepEqual(openedExternalUrls, []);

        let prevented = false;
        willNavigate(
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          "https://accounts.microsoft.com/oauth",
        );
        yield* Effect.promise(() => Promise.resolve());

        assert.isTrue(prevented);
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("opens only web links from popups and declines external-protocol navigations", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const openedExternalUrls: unknown[] = [];
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const openHandler = vi.mocked(fakeWindow.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        if (!openHandler) {
          return yield* Effect.die("window open handler was not registered");
        }
        for (const url of [
          "vscode://file/home/user/project/readme.md",
          "vscode://vscode-remote/ssh-remote+remote.example/home/user/project",
          "zed://ssh/remote.example/home/user/project",
          "jetbrains://gateway/ssh/environment?h=remote.example",
          "grokbot://app/v1/prompt?text=hi",
          "https://example.com/docs",
        ]) {
          assert.deepEqual(
            openHandler({ url } as Electron.HandlerDetails),
            { action: "deny" },
            url,
          );
        }
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(openedExternalUrls, ["https://example.com/docs"]);

        // A thread pop-out needs a ticket for its exact name, and a ticket buys one window.
        const popout = {
          url: "about:blank",
          frameName: "t3-thread-popout:1",
        } as Electron.HandlerDetails;
        assert.deepEqual(openHandler(popout), { action: "deny" });
        yield* desktopWindow.allowThreadPopout("t3-thread-popout:1");
        assert.deepEqual(openHandler({ ...popout, frameName: "other" }), { action: "deny" });
        const admitted = openHandler(popout);
        assert.strictEqual(admitted.action, "allow");
        // It has the main window's title bar, and fits a display narrower than its default size.
        const options =
          admitted.action === "allow" ? admitted.overrideBrowserWindowOptions : undefined;
        assert.deepEqual(
          [options?.width, options?.height, options?.titleBarStyle],
          [1024, 800, "hiddenInset"],
        );
        assert.deepEqual(openHandler(popout), { action: "deny" });

        const answerPermission = vi.mocked(
          fakeWindow.window.webContents.session.setPermissionRequestHandler,
        ).mock.lastCall?.[0];
        if (!answerPermission) {
          return yield* Effect.die("permission request handler was not registered");
        }
        const answers = (["openExternal", "media"] as const).map((permission) => {
          const callback = vi.fn();
          answerPermission(fakeWindow.window.webContents, permission, callback, {
            isMainFrame: false,
            requestingUrl: "http://127.0.0.1:3773/api/assets/token/page.html",
          });
          return callback.mock.lastCall?.[0];
        });
        assert.deepEqual(answers, [false, true]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "keeps the Mac renderer alive for Fire and admits only the authorized blank panel",
    () =>
      Effect.gen(function* () {
        const main = makeFakeBrowserWindow();
        const child = makeFakeBrowserWindow();
        const onReveal = vi.fn();
        const layer = layerTest({
          window: main.window,
          onReveal,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
        });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopWindow.DesktopWindow;
          yield* desktop.handleBackendReady(new URL("http://127.0.0.1:3773"));
          main.windowListeners.get("ready-to-show")?.();
          yield* desktop.handleBackendReady(new URL("http://127.0.0.1:3773"));
          onReveal.mockClear();
          const preventDefault = vi.fn();
          main.windowListeners.get("close")?.({ preventDefault });
          assert.equal(preventDefault.mock.calls.length, 1);
          assert.equal(vi.mocked(main.window.hide).mock.calls.length, 1);
          yield* desktop.dispatchRendererEvent("test-fire-key", {}, { reveal: false });
          assert.deepEqual(main.send.mock.lastCall, ["test-fire-key", {}]);

          const open = vi.mocked(main.window.webContents.setWindowOpenHandler).mock.lastCall![0];
          const fire = firePanelFor(main.window)!;
          const details = {
            url: "about:blank",
            frameName: "t3-fire-panel",
          } as Electron.HandlerDetails;
          assert.equal(open(details).action, "deny");
          yield* Effect.promise(() => fire.allow(details.frameName));
          assert.equal(open({ ...details, url: "data:text/html,wrong" }).action, "deny");
          assert.equal(open({ ...details, frameName: "other" }).action, "deny");
          assert.deepEqual(open(details), {
            action: "allow",
            overrideBrowserWindowOptions: {
              type: "panel",
              frame: false,
              show: false,
              focusable: true,
              alwaysOnTop: true,
              fullscreenable: false,
              webPreferences: {
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            },
          });
          assert.equal(open(details).action, "deny");
          main.webContentsListeners.get("did-create-window")?.(child.window, details);
          assert.isTrue(Option.isNone(yield* desktop.threadPopout(details.frameName)));
          assert.deepEqual(vi.mocked(child.window.setAlwaysOnTop).mock.lastCall, [
            true,
            "floating",
          ]);
          assert.deepEqual(vi.mocked(child.window.setVisibleOnAllWorkspaces).mock.lastCall, [
            true,
            { visibleOnFullScreen: true, skipTransformProcessType: true },
          ]);
          const deny = vi.fn();
          child.webContentsListeners.get("will-navigate")?.(
            { preventDefault: deny },
            "https://example.com",
          );
          assert.equal(deny.mock.calls.length, 1);
          assert.equal(
            vi.mocked(child.window.webContents.setWindowOpenHandler).mock.lastCall![0](details)
              .action,
            "deny",
          );
          yield* desktop.setFirePanelAfterShowHook(async () => {
            throw new Error("Focus request refused");
          });
          yield* Effect.promise(() => fire.show(details.frameName));
          assert.equal(vi.mocked(child.window.show).mock.calls.length, 1);
          assert.isTrue(yield* desktop.hideVisibleFirePanels());
          assert.deepEqual(main.setBackgroundThrottling.mock.lastCall, [false]);
          assert.isEmpty(onReveal.mock.calls);
          main.webContentsListeners.get("did-navigate")?.();
          assert.equal(vi.mocked(child.window.destroy).mock.calls.length, 1);
          assert.deepEqual(main.setBackgroundThrottling.mock.lastCall, [true]);
          yield* Ref.set((yield* DesktopState.DesktopState).quitting, true);
          main.windowListeners.get("close")?.({ preventDefault });
          assert.equal(preventDefault.mock.calls.length, 1);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("leaves the Mac fullscreen Space before hiding on close", () =>
    Effect.gen(function* () {
      const main = makeFakeBrowserWindow();
      const layer = layerTest({
        window: main.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopWindow.DesktopWindow;
        yield* desktop.handleBackendReady(new URL("http://127.0.0.1:3773"));
        main.windowListeners.get("ready-to-show")?.();
        yield* desktop.handleBackendReady(new URL("http://127.0.0.1:3773"));
        main.isFullScreen.mockReturnValue(true);
        main.windowListeners.get("close")?.({ preventDefault: vi.fn() });
        assert.deepEqual(main.setFullScreen.mock.calls, [[false]]);
        assert.isEmpty(vi.mocked(main.window.hide).mock.calls);
        main.isFullScreen.mockReturnValue(false);
        main.windowListeners.get("leave-full-screen")?.();
        assert.equal(vi.mocked(main.window.hide).mock.calls.length, 1);
        main.windowListeners.get("leave-full-screen")?.();
        assert.equal(vi.mocked(main.window.hide).mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("delivers fire keys, captures and late errors without taking focus", () =>
    Effect.gen(function* () {
      const operations: Array<string> = [];
      let foreground = "Discord";
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.send.mockImplementation(() => {
        operations.push("send");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = layerTest({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        onReveal: () => {
          foreground = "T3 Code";
          operations.push("reveal");
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fakeWindow.windowListeners.get("ready-to-show")?.();
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        operations.length = 0;
        foreground = "Discord";
        const key = { captureId: captureOne, inFront: false };
        const ready = { state: "ready", id: captureOne };
        const failed = { state: "failed", reason: "failed", id: captureTwo };
        yield* desktopWindow.dispatchRendererEvent(FIRE_KEY_CHANNEL, key, { reveal: false });
        assert.equal(foreground, "Discord");
        foreground = "Explorer";
        yield* desktopWindow.dispatchRendererEvent(FIRE_CAPTURE_CHANNEL, ready, { reveal: false });
        yield* desktopWindow.dispatchRendererEvent(FIRE_CAPTURE_CHANNEL, failed, { reveal: false });
        assert.equal(foreground, "Explorer");
        assert.deepEqual(operations, ["send", "send", "send"]);
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [FIRE_KEY_CHANNEL, key],
          [FIRE_CAPTURE_CHANNEL, ready],
          [FIRE_CAPTURE_CHANNEL, failed],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { platform: "linux" as const, expectedHeight: 52 },
    { platform: "win32" as const, expectedHeight: 40 },
  ])(
    "sets titleBarOverlay height to $expectedHeight on $platform",
    ({ platform, expectedHeight }) =>
      Effect.gen(function* () {
        const fakeWindow = makeFakeBrowserWindow();
        const createdWindowOptions: Array<Electron.BrowserWindowConstructorOptions> = [];
        const layer = layerTest({
          window: fakeWindow.window,
          createCount: yield* Ref.make(0),
          mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
          platform,
          createdWindowOptions,
        });

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.createMain;
        }).pipe(Effect.provide(layer));

        assert.equal(createdWindowOptions.length, 1);
        const overlay = createdWindowOptions[0]?.titleBarOverlay;
        assert.isObject(overlay);
        if (typeof overlay === "object") {
          assert.equal(overlay.height, expectedHeight);
        }
      }),
  );

  it.effect("conceals pop-out windows with the main window during hold-to-quit", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      const fakeWindow = makeFakeBrowserWindow();
      const popout = makeFakeBrowserWindow();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didCreateWindow = fakeWindow.webContentsListeners.get("did-create-window");
        if (!didCreateWindow) {
          return yield* Effect.die("did-create-window listener was not registered");
        }
        didCreateWindow(popout.window, { frameName: "t3-thread-popout:1" });
        const panel = makeFakeBrowserWindow();
        const fire = firePanelFor(fakeWindow.window)!;
        yield* Effect.promise(() => fire.allow("t3-fire-panel"));
        fire.admit({ frameName: "t3-fire-panel", url: "about:blank" } as Electron.HandlerDetails);
        didCreateWindow(panel.window, { frameName: "t3-fire-panel" });

        const popoutBeforeInput = popout.webContentsListeners.get("before-input-event");
        if (!popoutBeforeInput) {
          return yield* Effect.die("popout before-input-event listener was not registered");
        }

        const keyDown = {
          type: "keyDown",
          key: "q",
          code: "KeyQ",
          meta: true,
          control: false,
          alt: false,
          shift: false,
          isAutoRepeat: false,
        };
        popoutBeforeInput({ preventDefault: vi.fn() }, keyDown);
        yield* Effect.promise(() => Promise.resolve());
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(fakeWindow.send.mock.calls, [
          [QUIT_SHORTCUT_CHANNEL, { state: "down", mode: "hold" }],
        ]);

        vi.advanceTimersByTime(QUIT_HOLD_DURATION_MS);
        popoutBeforeInput({ preventDefault: vi.fn() }, { ...keyDown, isAutoRepeat: true });

        assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0]]);
        assert.deepEqual(popout.setOpacity.mock.calls, [[0]]);
        assert.deepEqual(panel.setOpacity.mock.calls, [[0]]);
      }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => vi.useRealTimers())));
    }),
  );

  it.effect("handles the quit shortcut only from a focused Browser page", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const layer = layerTest({
        window: fakeWindow.window,
        createCount: yield* Ref.make(0),
        mainWindow: yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none()),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didAttachWebview = fakeWindow.webContentsListeners.get("did-attach-webview");
        if (!didAttachWebview) {
          return yield* Effect.die("did-attach-webview listener was not registered");
        }
        const guestListeners = new Map<string, (...args: readonly unknown[]) => void>();
        let focused = false;
        const guest = {
          focusedFrame: {},
          isFocused: () => focused,
          on: (eventName: string, listener: (...args: readonly unknown[]) => void) => {
            guestListeners.set(eventName, listener);
          },
        };
        didAttachWebview({}, guest);
        const guestBeforeInput = guestListeners.get("before-input-event");
        if (!guestBeforeInput) {
          return yield* Effect.die("guest before-input-event listener was not registered");
        }

        const keyDown = {
          type: "keyDown",
          key: "q",
          code: "KeyQ",
          meta: true,
          control: false,
          alt: false,
          shift: false,
          isAutoRepeat: false,
        };
        const unfocusedEvent = { preventDefault: vi.fn() };
        guestBeforeInput(unfocusedEvent, keyDown);
        assert.equal(unfocusedEvent.preventDefault.mock.calls.length, 0);

        focused = true;
        const focusedEvent = { preventDefault: vi.fn() };
        guestBeforeInput(focusedEvent, keyDown);
        assert.equal(focusedEvent.preventDefault.mock.calls.length, 1);
        yield* Effect.promise(() => Promise.resolve());
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [QUIT_SHORTCUT_CHANNEL, { state: "down", mode: "hold" }],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
