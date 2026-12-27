import * as MacPermissions from "../permissions/MacPermissions.ts";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_CLIENT_SETTINGS,
  DesktopPendingSnapShot,
  type ClientSettings,
  type DesktopFireCaptureEvent,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import type { PortalShortcutState } from "./PortalCaptureShortcut.ts";
import { beforeEach, vi } from "vite-plus/test";

const send = vi.fn<(channel: string, payload: unknown) => void>();
const hidePanels = vi.fn(() => true);
let afterPanelShow: ((panel: Electron.BrowserWindow) => Promise<void>) | undefined;
let completion: PromiseWithResolvers<DesktopFireCaptureEvent>;
beforeEach(() => {
  hidePanels.mockReset().mockReturnValue(false);
  afterPanelShow = undefined;
  completion = Promise.withResolvers<DesktopFireCaptureEvent>();
  send.mockReset().mockImplementation((channel, payload) => {
    if (channel === IpcChannels.FIRE_CAPTURE_CHANNEL)
      completion.resolve(payload as DesktopFireCaptureEvent);
  });
  accessibilityTrustedMock.mockReturnValue(true);
  focusedWindowMock.mockReset();
  mediaAccessStatusMock.mockReturnValue("granted");
  spawnedPollers.length = 0;
  shortcutProcesses.length = 0;
  portalShortcutInstances.length = 0;
  nextPortalState.value = undefined;
  vi.stubEnv("NIRI_SOCKET", "");
  vi.stubEnv("XDG_CURRENT_DESKTOP", "test-desktop");
  accessibilityListMock.mockReset().mockResolvedValue([]);
});

const {
  activeWindowMock,
  accessibilityProcessWarmMock,
  accessibilityProcessCloseMock,
  accessibilityProcessCoolMock,
  accessibilityProcessReadMock,
  accessibilityByPidMock,
  accessibilityListMock,
  accessibilityForegroundMock,
  accessibilityTrustedMock,
  focusedWindowMock,
  getFileIconMock,
  getSourcesMock,
  macCaptureMock,
  linuxCaptureMock,
  linuxBackendMock,
  niriShortcutMock,
  niriShortcutStopMock,
  mediaAccessStatusMock,
  openExternalMock,
  registerShortcutMock,
  unregisterShortcutMock,
  portalShortcutInstances,
  nextPortalState,
  regionCaptureMock,
  screenToDipRectMock,
  shortcutForkArgs,
  shortcutForkOptions,
  shortcutProcesses,
  spawnedPollers,
  thumbnailFromPathMock,
} = vi.hoisted(() => ({
  activeWindowMock: vi.fn(),
  accessibilityProcessWarmMock: vi.fn(),
  accessibilityProcessCloseMock: vi.fn(),
  accessibilityProcessCoolMock: vi.fn(),
  accessibilityProcessReadMock: vi.fn<
    (request: import("./SnapShotAccessibility.ts").SnapShotAccessibilityRequest) => {
      started: Promise<void>;
      result: Promise<
        import("./SnapShotAccessibility.ts").CapturedWindowAccessibilityContext | undefined
      >;
    }
  >(),
  accessibilityByPidMock: vi.fn(),
  accessibilityListMock: vi.fn(),
  accessibilityForegroundMock: vi.fn(),
  accessibilityTrustedMock: vi.fn((_prompt = false) => true),
  focusedWindowMock: vi.fn(),
  getFileIconMock: vi.fn(),
  getSourcesMock: vi.fn(),
  macCaptureMock: vi.fn(),
  linuxCaptureMock: vi.fn<
    () => Promise<import("./LinuxSnapShot.ts").LinuxWindowSnapshot | undefined>
  >(async () => undefined),
  linuxBackendMock: vi.fn(async () => "picker"),
  niriShortcutStopMock: vi.fn(),
  niriShortcutMock:
    vi.fn<(appId: string, trigger: () => void, fail: () => void) => Promise<() => void>>(),
  mediaAccessStatusMock: vi.fn(() => "not-determined"),
  openExternalMock: vi.fn(() => Promise.resolve()),
  registerShortcutMock: vi.fn(),
  unregisterShortcutMock: vi.fn(),
  nextPortalState: { value: undefined as PortalShortcutState | undefined },
  portalShortcutInstances: [] as Array<{
    state: PortalShortcutState;
    onCapture: () => Promise<void>;
    onStateChanged: () => void;
    close: ReturnType<typeof vi.fn>;
    configure: ReturnType<typeof vi.fn>;
    hasSession: boolean;
  }>,
  regionCaptureMock:
    vi.fn<
      (region: Electron.Rectangle) => Promise<{ width: number; height: number; png: Buffer }>
    >(),
  screenToDipRectMock: vi.fn((_window: unknown, bounds: Electron.Rectangle) => bounds),
  shortcutForkArgs: [] as Array<ReadonlyArray<string>>,
  shortcutForkOptions: [] as Array<{ env?: NodeJS.ProcessEnv }>,
  shortcutProcesses: [] as Array<{
    emit: (event: string, value?: unknown) => void;
    kill: ReturnType<typeof vi.fn>;
    on: (event: string, listener: (value: unknown) => void) => unknown;
    once: (event: string, listener: (value: unknown) => void) => unknown;
  }>,
  spawnedPollers: [] as Array<{
    args: ReadonlyArray<string>;
    kill: ReturnType<typeof vi.fn>;
    emitStderr: (text: string) => void;
    emitExit: (code: number) => void;
  }>,
  thumbnailFromPathMock: vi.fn(),
}));

vi.mock("./SnapShotAccessibilityProcess.ts", () => ({
  makeSnapShotAccessibilityProcessPool: () => ({
    warm: accessibilityProcessWarmMock,
    cool: accessibilityProcessCoolMock,
    read: accessibilityProcessReadMock,
    close: accessibilityProcessCloseMock,
  }),
}));
vi.mock("./ActiveWindow.ts", () => ({
  activeWindow: activeWindowMock,
  macCaptureTarget: async (includeWindow: boolean) => ({
    inFront: false,
    active: includeWindow ? await activeWindowMock() : undefined,
  }),
}));
vi.mock("./RegionSnapShot.ts", async (original) => ({
  ...(await original<typeof import("./RegionSnapShot.ts")>()),
  makeRegionSnapShotPool: () => ({
    warm: vi.fn(),
    cool: vi.fn(),
    close: vi.fn(),
    capture: regionCaptureMock,
  }),
}));
vi.mock("./MacSnapShot.ts", () => ({ captureMacWindowSnapshot: macCaptureMock }));
vi.mock("./LinuxSnapShot.ts", async (original) => ({
  ...(await original<typeof import("./LinuxSnapShot.ts")>()),
  captureLinuxWindow: linuxCaptureMock,
  getLinuxCaptureSupport: async () => ({
    linuxBackend: await linuxBackendMock(),
    linuxFeedbackAvailable: false,
  }),
}));
vi.mock("./NiriCaptureShortcut.ts", async (original) => ({
  ...(await original<typeof import("./NiriCaptureShortcut.ts")>()),
  startNiriCaptureShortcut: niriShortcutMock,
}));
vi.mock("./PortalCaptureShortcut.ts", async (original) => ({
  ...(await original<typeof import("./PortalCaptureShortcut.ts")>()),
  PortalCaptureShortcut: class {
    state: PortalShortcutState = nextPortalState.value ?? {
      shortcutRegistered: true,
      shortcutPending: false,
      shortcutLabel: "Ctrl+Shift+2",
      shortcutMessage: "Desktop shortcut: Ctrl+Shift+2",
    };
    close = vi.fn();
    configure = vi.fn(async () => {});
    hasSession = true;
    onCapture: () => Promise<void>;
    onStateChanged: () => void;
    constructor(
      _appId: string,
      _shortcut: unknown,
      onCapture: () => Promise<void>,
      onStateChanged: () => void,
    ) {
      this.onCapture = onCapture;
      this.onStateChanged = onStateChanged;
      portalShortcutInstances.push(this);
    }
  },
}));
vi.mock("node:child_process", () => ({
  spawn: (_command: string, args: ReadonlyArray<string>) => {
    const stderrListeners: Array<(chunk: Buffer) => void> = [];
    const onceListeners = new Map<string, Array<(value?: unknown) => void>>();
    const record = {
      args,
      kill: vi.fn(() => true),
      emitStderr: (text: string) => {
        for (const listener of stderrListeners) listener(Buffer.from(text));
      },
      emitExit: (code: number) => {
        for (const listener of onceListeners.get("exit") ?? []) listener(code);
      },
    };
    spawnedPollers.push(record);
    const child = {
      stderr: {
        on: (_event: "data", listener: (chunk: Buffer) => void) => {
          stderrListeners.push(listener);
          return child;
        },
      },
      once: (event: string, listener: (value?: unknown) => void) => {
        onceListeners.set(event, [...(onceListeners.get(event) ?? []), listener]);
        return child;
      },
      kill: record.kill,
    };
    queueMicrotask(() => record.emitStderr("ready\n"));
    return child;
  },
  fork: (_path: string, args: ReadonlyArray<string>, options: { env?: NodeJS.ProcessEnv }) => {
    const listeners = new Map<string, Array<(value: unknown) => void>>();
    const process = {
      emit: (event: string, value?: unknown) => {
        for (const listener of listeners.get(event) ?? []) listener(value);
      },
      kill: vi.fn(() => true),
      on: (event: string, listener: (value: unknown) => void) => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        return process;
      },
      once: (event: string, listener: (value: unknown) => void) => {
        const wrapped = (value: unknown) => {
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter((candidate) => candidate !== wrapped),
          );
          listener(value);
        };
        listeners.set(event, [...(listeners.get(event) ?? []), wrapped]);
        return process;
      },
    };
    shortcutForkArgs.push(args);
    shortcutForkOptions.push(options);
    shortcutProcesses.push(process);
    queueMicrotask(() => process.emit("message", "ready"));
    return process;
  },
}));
vi.mock("electron", () => {
  return {
    BrowserWindow: { getFocusedWindow: focusedWindowMock },
    app: { getFileIcon: getFileIconMock },
    desktopCapturer: { getSources: getSourcesMock },
    nativeImage: { createThumbnailFromPath: thumbnailFromPathMock },
    globalShortcut: { register: registerShortcutMock, unregister: unregisterShortcutMock },
    screen: {
      screenToDipRect: screenToDipRectMock,
    },
    shell: { openExternal: openExternalMock },
    systemPreferences: {
      getMediaAccessStatus: () => mediaAccessStatusMock(),
      isTrustedAccessibilityClient: (prompt: boolean) => accessibilityTrustedMock(prompt),
    },
  };
});

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopSnapShot from "./DesktopSnapShot.ts";
import * as SnapShotAccessibility from "./SnapShotAccessibility.ts";

const accessibilityApp = {
  byPid: accessibilityByPidMock,
  list: accessibilityListMock,
  foreground: accessibilityForegroundMock,
} as unknown as Parameters<typeof SnapShotAccessibility.readAccessibleWindowContextWithApp>[0];
const readAccessibleWindowContext = (
  active: SnapShotAccessibility.AccessibleWindowIdentity,
  platform: NodeJS.Platform,
  sourceTitle: string,
  imageSize: Electron.Size = {
    width: Math.max(1, Math.round(active.bounds.width)),
    height: Math.max(1, Math.round(active.bounds.height)),
  },
) =>
  SnapShotAccessibility.readAccessibleWindowContextWithApp(accessibilityApp, {
    active,
    platform,
    sourceTitle,
    imageSize,
  });
accessibilityProcessReadMock.mockImplementation((request) => ({
  started: Promise.resolve(),
  result: readAccessibleWindowContext(
    request.active,
    request.platform,
    request.sourceTitle,
    request.imageSize,
  ),
}));
vi.mock("./GnomeCaptureSetup.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./GnomeCaptureSetup.ts")>()),
  GnomeCaptureSetup: class {
    state = async () => ({ status: "enabled" as const, message: "Extension running" });
    perform = async () => undefined;
    close = () => undefined;
  },
}));

const decodePendingMetadata = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopPendingSnapShot),
);

const layerTest = (
  platform: NodeJS.Platform,
  fileSystemOverrides: Parameters<typeof FileSystem.layerNoop>[0] = {},
  initialSettings: Option.Option<ClientSettings> = Option.none(),
  settingsGet: Effect.Effect<
    Option.Option<ClientSettings>,
    DesktopClientSettings.DesktopClientSettingsReadError
  > = Effect.succeed(initialSettings),
) =>
  MacPermissions.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(
          DesktopEnvironment.DesktopEnvironment,
          DesktopEnvironment.DesktopEnvironment.of({
            platform,
            displayName: "T3 Code (Dev)",
            stateDir: "/state",
            linuxDesktopEntryName: "com.t3tools.T3Code.desktop",
            appRoot: "/repo",
            linuxApplicationsDir: "/test-data/applications",
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.succeed(
          DesktopClientSettings.DesktopClientSettings,
          DesktopClientSettings.DesktopClientSettings.of({
            get: settingsGet,
            set: () => Effect.void,
          }),
        ),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ isDestroyed: () => false }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          dispatchRendererEvent: (
            channel: string,
            payload: unknown,
            options?: { reveal?: boolean },
          ) =>
            Effect.sync(() => {
              assert.deepEqual(options, { reveal: false });
              send(channel, payload);
            }),
          hideVisibleFirePanels: () => Effect.sync(hidePanels),
          setFirePanelAfterShowHook: (hook: (panel: Electron.BrowserWindow) => Promise<void>) =>
            Effect.sync(() => {
              afterPanelShow = hook;
            }),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
        FileSystem.layerNoop({ readDirectory: () => Effect.succeed([]), ...fileSystemOverrides }),
        Path.layer,
        Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
      ),
    ),
  );

const enabledSettings = (overrides: Partial<ClientSettings> = {}): ClientSettings => ({
  ...DEFAULT_CLIENT_SETTINGS,
  snapShotEnabled: true,
  ...overrides,
});

function captureFixture(platform: NodeJS.Platform) {
  vi.stubEnv("XDG_SESSION_TYPE", "wayland");
  registerShortcutMock.mockReset().mockReturnValue(true);
  const captures = ["Discord", "File Explorer", "Terminal"].map((title, index) => ({
    title,
    id: index + 42,
    processId: index + 100,
    png: Buffer.from([index, index + 1, index + 2]),
    started: Promise.withResolvers<void>(),
    pixels: Promise.withResolvers<void>(),
    context: Promise.withResolvers<SnapShotAccessibility.CapturedWindowAccessibilityContext>(),
    feedback: { activate: vi.fn(), close: vi.fn() },
  }));
  const [first, second, extra] = captures;
  extra!.pixels.resolve();
  extra!.context.resolve({ accessibleText: extra!.title });
  const state = {
    snapshots: 0,
    failFirstPersistence: false,
  };
  const images = new Map<string, Uint8Array>();
  const metadata = new Map<string, string>();
  const bounds = { x: 10, y: 20, width: 800, height: 600 };
  const takeSnapshot = async () => {
    const index = state.snapshots++;
    const capture = captures[Math.min(index, captures.length - 1)]!;
    capture.started.resolve();
    await capture.pixels.promise;
    return capture;
  };
  activeWindowMock.mockReset().mockImplementation(async () => {
    const capture = captures[Math.min(state.snapshots, captures.length - 1)]!;
    return {
      platform: platform === "darwin" ? "macos" : "windows",
      id: capture.id,
      title: capture.title,
      owner: { name: capture.title, processId: capture.processId },
      bounds,
    };
  });
  regionCaptureMock.mockReset().mockImplementation(async () => {
    const capture = await takeSnapshot();
    return { width: bounds.width, height: bounds.height, png: capture.png };
  });
  macCaptureMock.mockReset().mockImplementation(async (_active: unknown, imagePath: string) => {
    const capture = await takeSnapshot();
    images.set(imagePath, capture.png);
    return { source: { name: capture.title }, png: capture.png };
  });
  linuxCaptureMock.mockReset().mockImplementation(async () => {
    const capture = await takeSnapshot();
    return {
      png: capture.png,
      window: {
        title: capture.title,
        appName: capture.title,
        appIdentifier: `test.capture.${capture.id}`,
        processId: capture.processId,
        bounds,
      },
      feedback: capture.feedback,
    };
  });
  const readAccessibility = accessibilityProcessReadMock.getMockImplementation()!;
  accessibilityProcessReadMock.mockImplementation(({ active }) => ({
    started: Promise.resolve(),
    result: captures.find((capture) => capture.processId === active.owner.processId)!.context
      .promise,
  }));
  let randomByte = 0;
  const layer = Layer.mergeAll(
    layerTest(platform, {
      readDirectory: (path) =>
        Effect.sync(() =>
          [...metadata.keys()]
            .filter((file) => file.startsWith(path + "/"))
            .map((file) => file.slice(path.length + 1)),
        ),
      makeDirectory: () => Effect.void,
      writeFile: (path, bytes) =>
        Effect.sync(() => {
          images.set(path, bytes);
        }),
      writeFileString: (path, text) => {
        const pending = JSON.parse(text) as { source: { windowTitle: string } };
        return state.failFirstPersistence && pending.source.windowTitle === first!.title
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "writeFileString",
              }),
            )
          : Effect.sync(() => {
              metadata.set(path, text);
            });
      },
      rename: (from, to) =>
        Effect.sync(() => {
          const image = images.get(from);
          if (image) {
            images.set(to, image);
            images.delete(from);
          }
          const text = metadata.get(from);
          if (text) {
            metadata.set(to, text);
            metadata.delete(from);
          }
        }),
      remove: (path) =>
        Effect.sync(() => {
          images.delete(path);
          metadata.delete(path);
        }),
      readFile: (path) => Effect.sync(() => images.get(path)!),
      readFileString: (path) => Effect.sync(() => metadata.get(path)!),
    }),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(++randomByte)),
    ),
  );
  return {
    first: first!,
    second: second!,
    images,
    metadata,
    state,
    layer,
    settings: {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotIncludeAccessibility: true,
      snapShotFlash: true,
      snapShotShortcut: {
        key: "2",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
        modKey: false,
      },
    },
    trigger: () =>
      platform === "linux"
        ? portalShortcutInstances.at(-1)!.onCapture()
        : (registerShortcutMock.mock.calls.at(-1)![1] as () => Promise<void>)(),
    releaseAll: () => {
      for (const capture of captures) {
        capture.pixels.resolve();
        capture.context.resolve({ accessibleText: capture.title });
      }
    },
    reset: () => {
      focusedWindowMock.mockReset();
      linuxCaptureMock.mockReset().mockResolvedValue(undefined);
      accessibilityProcessReadMock.mockReset().mockImplementation(readAccessibility);
      mediaAccessStatusMock.mockReturnValue("not-determined");
      vi.unstubAllEnvs();
    },
  };
}

it.effect.each(["darwin", "win32", "linux"] as const)(
  "publishes the key before macOS pixels, after other frames, and keeps %s data until acknowledged",
  (platform) => {
    const fixture = captureFixture(platform);
    const { first } = fixture;
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure({ ...fixture.settings, snapShotEnabled: false });
        hidePanels.mockReturnValue(true);
        const triggered = fixture.trigger();
        if (platform !== "darwin") {
          yield* TestClock.adjust("1 millis");
          assert.lengthOf(hidePanels.mock.calls, 1);
          assert.equal(fixture.state.snapshots, 0);
          yield* TestClock.adjust("50 millis");
        }
        yield* Effect.promise(() => first.started.promise);
        assert.lengthOf(send.mock.calls, platform === "darwin" ? 1 : 0);
        assert.lengthOf(hidePanels.mock.calls, platform === "darwin" ? 0 : 1);
        if (platform === "win32") {
          assert.isTrue(
            hidePanels.mock.invocationCallOrder[0]! < activeWindowMock.mock.invocationCallOrder[0]!,
          );
        }
        if (platform === "linux") {
          assert.isTrue(
            hidePanels.mock.invocationCallOrder[0]! < linuxCaptureMock.mock.invocationCallOrder[0]!,
          );
        }
        if (platform === "darwin") assert.equal(macCaptureMock.mock.calls[0]![0].id, first.id);
        assert.deepEqual(yield* service.listPending, []);
        first.pixels.resolve();
        first.context.resolve({ accessibleText: "Selected text" });
        yield* Effect.promise(() => triggered);
        const [pending] = yield* service.listPending;
        assert.isDefined(pending);
        const { id } = pending!;
        assert.deepEqual(send.mock.calls, [
          [IpcChannels.FIRE_KEY_CHANNEL, { captureId: id, app: first.title, inFront: false }],
          [IpcChannels.FIRE_CAPTURE_CHANNEL, { id, state: "ready" }],
        ]);
        if (platform === "linux") {
          const panel = {
            isDestroyed: () => false,
            getTitle: () => "Fire and forget",
          } as Electron.BrowserWindow;
          assert.isDefined(afterPanelShow);
          yield* Effect.promise(() => afterPanelShow!(panel));
          yield* Effect.promise(() => afterPanelShow!(panel));
          assert.deepEqual(first.feedback.activate.mock.calls, [["Fire and forget"]]);
          assert.lengthOf(first.feedback.close.mock.calls, 1);
        }
        const capture = yield* service.read(id);
        assert.equal(capture.source.accessibleText, "Selected text");
        assert.equal(capture.dataUrl, "data:image/png;base64," + first.png.toString("base64"));
        assert.deepEqual(yield* service.listPending, [pending]);
        yield* service.acknowledge(id);
        assert.deepEqual(yield* service.listPending, []);
        assert.equal(fixture.images.size, 0);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect.each(["permission", "disabled"] as const)(
  "opens on both Shift keys without prompting or taking a screenshot when off for %s",
  (reason) => {
    accessibilityTrustedMock.mockReturnValue(false);
    mediaAccessStatusMock.mockReturnValue("denied");
    macCaptureMock.mockClear();
    activeWindowMock.mockClear();
    focusedWindowMock.mockReturnValue({});
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        const settings = {
          ...DEFAULT_CLIENT_SETTINGS,
          fireScreenshot: reason !== "disabled",
          snapShotEnabled: false,
        };
        yield* service.configure(settings);
        const state = yield* service.state;
        assert.isTrue(state.shortcutRegistered);
        const poller = spawnedPollers.at(-1)!;
        poller.emitStderr("trigger\n");
        const { id } = yield* Effect.promise(() => completion.promise);
        assert.deepEqual(send.mock.calls, [
          [IpcChannels.FIRE_KEY_CHANNEL, { captureId: id, inFront: false }],
          [IpcChannels.FIRE_CAPTURE_CHANNEL, { id, state: "off", reason }],
        ]);
        assert.lengthOf(macCaptureMock.mock.calls, 0);
        assert.lengthOf(activeWindowMock.mock.calls, 0);
        assert.isFalse(accessibilityTrustedMock.mock.calls.some(([prompt]) => prompt));
        yield* service.configure({ ...settings, fireFromOtherApps: false });
        assert.isFalse((yield* service.state).shortcutRegistered);
        assert.equal(poller.kill.mock.calls.length, 1);
        poller.emitStderr("trigger\n");
        assert.lengthOf(send.mock.calls, 3);
        assert.equal(send.mock.calls[2]![0], IpcChannels.SNAP_SHOT_SHORTCUT_CHANGED_CHANNEL);
      }),
    ).pipe(Effect.provide(layerTest("darwin")));
  },
);

it.effect(
  "keeps the saved chord when access is denied and stops stale callbacks on opt-out",
  () => {
    const fixture = captureFixture("darwin");
    mediaAccessStatusMock.mockReturnValue("denied");
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(fixture.settings);
        assert.isTrue((yield* service.state).shortcutRegistered);
        yield* Effect.promise(fixture.trigger);
        assert.deepEqual(
          send.mock.calls.map(([channel]) => channel),
          [IpcChannels.FIRE_KEY_CHANNEL, IpcChannels.FIRE_CAPTURE_CHANNEL],
        );
        yield* service.configure({ ...fixture.settings, fireFromOtherApps: false });
        yield* TestClock.adjust("1 second");
        yield* Effect.promise(fixture.trigger);
        assert.lengthOf(send.mock.calls, 3);
        assert.equal(send.mock.calls[2]![0], IpcChannels.SNAP_SHOT_SHORTCUT_CHANGED_CHANNEL);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect.each(["darwin", "win32", "linux"] as const)(
  "opens even when %s cannot persist the capture and removes partial files",
  (platform) => {
    const fixture = captureFixture(platform);
    fixture.state.failFirstPersistence = true;
    fixture.releaseAll();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(fixture.settings);
        yield* Effect.promise(fixture.trigger);
        const { id } = yield* Effect.promise(() => completion.promise);
        assert.isNull((yield* service.state).message);
        assert.deepEqual(send.mock.calls, [
          [
            IpcChannels.FIRE_KEY_CHANNEL,
            { captureId: id, inFront: false, app: fixture.first.title },
          ],
          [IpcChannels.FIRE_CAPTURE_CHANNEL, { id, state: "failed", reason: "failed" }],
        ]);
        assert.equal(fixture.images.size, 0);
        assert.equal(fixture.metadata.size, 0);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect(
  "cannot claim Copy from other applications by opting in after changing the local shortcut",
  () => {
    const fixture = captureFixture("darwin");
    const snapShotShortcut = {
      ...fixture.settings.snapShotShortcut,
      modKey: true,
      key: "c",
      ctrlKey: false,
      shiftKey: false,
    };
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure({ ...fixture.settings, fireFromOtherApps: false });
        const checked = yield* service.checkShortcut(snapShotShortcut);
        assert.isFalse(checked.available);
        assert.include(checked.message ?? "", "Copy");
        yield* service.configure({ ...fixture.settings, snapShotShortcut });
        assert.isFalse((yield* service.state).shortcutRegistered);
        assert.lengthOf(registerShortcutMock.mock.calls, 0);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect(
  "disabling capture and the shortcut while a picker is open drops the frame and queued press",
  () => {
    const fixture = captureFixture("linux");
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(fixture.settings);
        const first = fixture.trigger();
        yield* Effect.promise(() => fixture.first.started.promise);
        yield* TestClock.adjust("1 second");
        const second = fixture.trigger();
        yield* service.configure({
          ...fixture.settings,
          fireFromOtherApps: false,
          fireScreenshot: false,
        });
        fixture.releaseAll();
        yield* Effect.promise(() => Promise.all([first, second]));
        assert.equal(fixture.state.snapshots, 1);
        assert.lengthOf(
          send.mock.calls.filter(([channel]) => channel === IpcChannels.FIRE_KEY_CHANNEL),
          1,
        );
        assert.deepInclude(yield* Effect.promise(() => completion.promise), {
          state: "off",
          reason: "disabled",
        });
        assert.deepEqual(yield* service.listPending, []);
        assert.equal(fixture.images.size, 0);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect(
  "X11 names the unavailable global pair and a saved chord fires without a screenshot",
  () => {
    const fixture = captureFixture("linux");
    vi.stubEnv("XDG_SESSION_TYPE", "x11");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(DEFAULT_CLIENT_SETTINGS);
        const state = yield* service.state;
        assert.isFalse(state.shortcutRegistered);
        assert.include(state.shortcutMessage ?? "", "outside T3 Code");
        yield* service.configure(fixture.settings);
        const active = yield* service.state;
        assert.isTrue(active.shortcutRegistered);
        assert.include(active.message ?? "", "X11");
        yield* Effect.promise(() =>
          (registerShortcutMock.mock.calls.at(-1)![1] as () => Promise<void>)(),
        );
        assert.deepInclude(yield* Effect.promise(() => completion.promise), {
          state: "off",
          reason: "disabled",
        });
        assert.equal(fixture.state.snapshots, 0);
      }),
    ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
  },
);

it.effect("a discarded slow frame cannot return after the next capture", () => {
  const fixture = captureFixture("darwin");
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      yield* service.configure(fixture.settings);
      const first = fixture.trigger();
      yield* Effect.promise(() => fixture.first.started.promise);
      const { captureId } = send.mock.calls[0]![1] as { captureId: string };
      yield* service.discard(captureId);
      yield* TestClock.adjust("1 second");
      const second = fixture.trigger();
      yield* Effect.promise(() => fixture.second.started.promise);
      fixture.releaseAll();
      yield* Effect.promise(() => Promise.all([first, second]));
      const pending = yield* service.listPending;
      assert.lengthOf(pending, 1);
      assert.equal(pending[0]!.source.windowTitle, fixture.second.title);
      assert.equal(fixture.images.size, 1);
      assert.deepEqual(
        send.mock.calls.filter(([channel]) => channel === IpcChannels.FIRE_CAPTURE_CHANNEL),
        [[IpcChannels.FIRE_CAPTURE_CHANNEL, { id: pending[0]!.id, state: "ready" }]],
      );
    }),
  ).pipe(Effect.provide(fixture.layer), Effect.ensuring(Effect.sync(fixture.reset)));
});

it.effect("cleans up pre-update snapshots without offering them to the box", () => {
  const removed: string[] = [];
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      yield* service.initialize;
      assert.deepEqual(removed, [
        ...["a-b.json", "a-b.png", "c-d.tmp.png", "c-d.json.tmp"].map(
          (file) => "/state/snap-shots/" + file,
        ),
        ...["ab.png", "bc.tmp.png", "bc.json.tmp", "de.json"].map(
          (file) => "/state/fire-captures/" + file,
        ),
      ]);
      assert.deepEqual(yield* service.listPending, []);
      assert.deepEqual(send.mock.calls, []);
    }),
  ).pipe(
    Effect.provide(
      layerTest("darwin", {
        readDirectory: (path) =>
          Effect.succeed(
            path === "/state/snap-shots"
              ? ["a-b.json", "a-b.png", "c-d.tmp.png", "c-d.json.tmp", "keep.txt", "other.png"]
              : ["ab.png", "bc.tmp.png", "bc.json.tmp", "de.json", "cd.json", "cd.png", "keep.txt"],
          ),
        remove: (path) =>
          Effect.sync(() => {
            removed.push(path);
          }),
      }),
    ),
  );
});

it.effect("captures and reads Windows windows in physical pixels on a scaled display", () => {
  const png = Buffer.from([1, 2, 3]);
  const active = {
    platform: "windows",
    id: 42,
    title: "Editor",
    owner: { name: "Editor", processId: 123 },
    bounds: { x: 10, y: 20, width: 800, height: 600 },
  } as const;
  const window = (name: string, value: string) => ({
    role: "window",
    name,
    bounds: active.bounds,
    children: async () => [
      {
        role: "button",
        name: "Save",
        bounds: { x: 210, y: 220, width: 200, height: 100 },
        children: async () => [],
      },
    ],
    tree: async () => ({ name, value, children: [] }),
  });
  activeWindowMock.mockReset().mockResolvedValue(active);
  screenToDipRectMock.mockImplementation(() => ({ x: 5, y: 10, width: 400, height: 300 }));
  regionCaptureMock.mockReset().mockResolvedValue({ width: 800, height: 600, png });
  accessibilityForegroundMock.mockReset().mockResolvedValue({
    pid: 123,
    children: async () => [window("Settings", "Wrong window"), window("Editor", "Scaled text")],
  });
  let metadata = "";
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      yield* service.configure(enabledSettings());
      yield* service.requestFireCapture;
      yield* Effect.promise(() => completion.promise);
      const saved = yield* decodePendingMetadata(metadata);
      assert.deepEqual(regionCaptureMock.mock.calls[0]?.[0], active.bounds);
      assert.include(saved.source.accessibleText, "Scaled text");
      assert.deepEqual(
        saved.source.accessibility?.format === "element-tree"
          ? saved.source.accessibility.root.children[0]?.bounds
          : undefined,
        { x: 200, y: 200, width: 200, height: 100 },
      );
    }),
  ).pipe(
    Effect.provide(
      layerTest("win32", {
        makeDirectory: () => Effect.void,
        rename: () => Effect.void,
        writeFile: () => Effect.void,
        writeFileString: (_, text) =>
          Effect.sync(() => {
            metadata = text;
          }),
      }),
    ),
    Effect.ensuring(
      Effect.sync(() => {
        screenToDipRectMock.mockImplementation((_window, bounds) => bounds);
      }),
    ),
  );
});

it.effect.each([
  { backend: "gnome", screenshot: "PNG" },
  { backend: "niri", screenshot: "PNG" },
  { backend: "kde", screenshot: "PNG" },
  { backend: "gnome", screenshot: "invalid" },
] as const)(
  "persists $backend accessibility text with a $screenshot screenshot",
  ({ backend, screenshot }) => {
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    const window = {
      title: "Editor",
      appName: "Text Editor",
      appIdentifier: "org.gnome.TextEditor.desktop",
      processId: 123,
      bounds: {
        x: backend === "niri" ? 0 : 479,
        y: backend === "niri" ? 0 : 342,
        width: 700,
        height: backend === "kde" ? 549 : 520,
      },
      ...(backend === "niri" ? { accessibilityBoundsReliable: false } : {}),
      ...(backend === "kde" ? { clientBounds: { x: 479, y: 371, width: 700, height: 520 } } : {}),
    };
    // The captured pixels differ from the compositor's logical window bounds.
    const imageSize = screenshot === "PNG" ? { width: 1400, height: 1040 } : window.bounds;
    const png =
      screenshot === "PNG"
        ? Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAABXgAAAQQAQAAAABwoA4ZAAAAyElEQVR4nO3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHgYyx4AAepc/c0AAAAASUVORK5CYII=",
            "base64",
          )
        : Buffer.from([1, 2, 3]);
    linuxCaptureMock.mockResolvedValueOnce({ png, window });
    activeWindowMock.mockClear();
    getSourcesMock.mockClear();
    accessibilityByPidMock.mockReset().mockResolvedValue({
      children: async () => [
        {
          role: "window",
          name: "Editor",
          bounds: { x: 0, y: 0, width: 700, height: 520 },
          active: true,
          children: async () => [
            {
              role: "button",
              name: "Save",
              bounds: { x: 10, y: 20, width: 80, height: 24 },
              focused: true,
              actions: ["press"],
              children: async () => [],
            },
          ],
          tree: async () => ({ name: "Editor", value: "Verified text", children: [] }),
        },
      ],
    });
    let metadata = "";
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(enabledSettings());
        yield* service.requestFireCapture;
        yield* Effect.promise(() => completion.promise);
        assert.lengthOf(activeWindowMock.mock.calls, 0);
        assert.lengthOf(getSourcesMock.mock.calls, 0);
        assert.deepEqual(accessibilityByPidMock.mock.calls, [[123, { timeout: 0 }]]);
        const saved = yield* decodePendingMetadata(metadata);
        assert.equal(saved.source.appName, "Text Editor");
        assert.equal(saved.source.appIdentifier, window.appIdentifier);
        assert.include(saved.source.accessibleText, "Verified text");
        assert.deepInclude(saved.source.accessibility, {
          format: "element-tree",
          coordinateSpace: "captured-image",
          imageSize: { width: imageSize.width, height: imageSize.height },
          truncated: false,
        });
        assert.deepInclude(
          saved.source.accessibility?.format === "element-tree"
            ? saved.source.accessibility.root
            : undefined,
          {
            role: "window",
            name: "Editor",
            bounds: { x: 0, y: 0, width: imageSize.width, height: imageSize.height },
            state: { active: true },
          },
        );
        assert.isNull(
          saved.source.accessibility?.format === "element-tree"
            ? saved.source.accessibility.root.children[0]?.bounds
            : undefined,
        );
      }),
    ).pipe(
      Effect.provide(
        layerTest("linux", {
          makeDirectory: () => Effect.void,
          rename: () => Effect.void,
          writeFile: () => Effect.void,
          writeFileString: (_, text) =>
            Effect.sync(() => {
              metadata = text;
            }),
        }),
      ),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  },
);

it.each(["darwin", "win32"] as const)(
  "extracts the same structured accessibility tree on %s",
  async (platform) => {
    const bounds = { x: 100, y: 200, width: 800, height: 600 };
    const window = {
      role: "window",
      name: "Editor",
      bounds,
      tree: async () => ({
        name: "Editor",
        children: [
          { name: "Save", children: [] },
          { name: "Below scroll view", children: [] },
        ],
      }),
      children: async () => [
        {
          role: "button",
          name: "Save",
          bounds: { x: 300, y: 350, width: 100, height: 50 },
          children: async () => [],
        },
        {
          role: "static_text",
          name: "Below scroll view",
          bounds: { x: 300, y: 1_000, width: 100, height: 50 },
          visible: false,
          children: async () => [],
        },
      ],
    };
    accessibilityByPidMock.mockReset().mockResolvedValue({ children: async () => [window] });
    accessibilityForegroundMock
      .mockReset()
      .mockResolvedValue({ pid: 123, children: async () => [window] });

    const result = await readAccessibleWindowContext(
      { title: "Editor", bounds, owner: { processId: 123 } },
      platform,
      "Editor",
      { width: 1_600, height: 1_200 },
    );

    assert.equal(result?.accessibility?.format, "element-tree");
    assert.equal(
      result?.accessibility?.format === "element-tree"
        ? result.accessibility.root.children[0]?.name
        : undefined,
      "Save",
    );
    assert.deepInclude(
      result?.accessibility?.format === "element-tree"
        ? result.accessibility.root.children[1]
        : undefined,
      { name: "Below scroll view", bounds: null, state: { visible: false } },
    );
    assert.lengthOf(accessibilityByPidMock.mock.calls, platform === "win32" ? 0 : 1);
    assert.lengthOf(accessibilityForegroundMock.mock.calls, platform === "win32" ? 1 : 0);
  },
);

it.each([["darwin", "", "value", 650]] as const)(
  "preserves long text outside the scroll view on %s %s (%s)",
  async (platform, session, field, lines) => {
    const text = `${"Document line\n".repeat(lines)}End of document`;
    vi.stubEnv("XDG_SESSION_TYPE", session);
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    const window = {
      role: "window",
      name: "Editor",
      bounds,
      tree: async () => ({ name: "Editor", children: [{ [field]: text, children: [] }] }),
      children: async () => [
        { role: "text_area", [field]: text, bounds, children: async () => [] },
      ],
    };
    accessibilityByPidMock.mockReset().mockResolvedValue({ children: async () => [window] });
    accessibilityForegroundMock
      .mockReset()
      .mockResolvedValue({ pid: 123, children: async () => [window] });
    try {
      const result = await readAccessibleWindowContext(
        { title: "Editor", bounds, owner: { processId: 123 } },
        platform,
        "Editor",
      );
      assert.deepEqual(result?.accessibility, {
        format: "flat-text",
        text: `Editor\n${text}`,
        truncated: false,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([["com.google.Chrome", "Google Chrome – Profile"]])(
  "reads macOS %s page context with an accessibility title suffix",
  async (bundleId, suffix) => {
    const title = "Issues · pingdotgg/t3code";
    const bounds = { x: 0, y: 33, width: 1470, height: 857 };
    const window = {
      role: "window",
      name: `${title} - ${suffix}`,
      bounds,
      tree: async () => ({ name: title, children: [{ name: "New issue", children: [] }] }),
      children: async () => [
        { role: "button", name: "New issue", bounds, children: async () => [] },
      ],
    };
    accessibilityByPidMock.mockReset().mockImplementation(async (pid: number) => ({
      children: async () => (pid === 42 ? [window] : []),
    }));

    const context = await readAccessibleWindowContext(
      { title, bounds, owner: { processId: 42, bundleId } },
      "darwin",
      title,
    );

    assert.equal(context?.accessibleText, `${title}\nNew issue`);
    assert.equal(context?.accessibility?.format, "element-tree");
    assert.equal(
      context?.accessibility?.format === "element-tree"
        ? context.accessibility.root.children[0]?.name
        : undefined,
      "New issue",
    );
  },
);

it.effect("keeps the shortcut registered across macOS permission changes", () => {
  accessibilityTrustedMock.mockReset().mockReturnValue(true);
  mediaAccessStatusMock.mockReset().mockReturnValue("granted");
  registerShortcutMock.mockReset().mockReturnValue(true);

  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      yield* service.configure({ ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: true });
      assert.isNull((yield* service.state).message);

      mediaAccessStatusMock.mockReturnValue("denied");
      const revoked = yield* service.state;
      assert.equal(
        revoked.message,
        "Allow Screen Recording in System Settings, then restart T3 Code.",
      );
      assert.deepEqual(revoked.macPermissions, { screenRecording: false, accessibility: true });

      accessibilityTrustedMock.mockReturnValue(false);
      yield* service.configure({
        ...DEFAULT_CLIENT_SETTINGS,
        snapShotEnabled: true,
        snapShotIncludeAccessibility: false,
      });
      const blocked = yield* service.state;
      assert.equal(
        blocked.message,
        "Allow Screen Recording in System Settings, then restart T3 Code.",
      );
      assert.isTrue(blocked.shortcutRegistered);
      assert.lengthOf(spawnedPollers, 1);

      mediaAccessStatusMock.mockReturnValue("granted");
      const recovered = yield* service.state;
      assert.isNull(recovered.message);
      assert.isTrue(recovered.shortcutRegistered);
    }),
  ).pipe(Effect.provide(layerTest("darwin")));
});

it.effect("an unrelated client-setting change keeps the registered shortcut", () => {
  registerShortcutMock.mockReset().mockReturnValue(true);
  unregisterShortcutMock.mockReset();
  const settings = enabledSettings({
    snapShotShortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: true,
      modKey: false,
    },
  });

  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      yield* service.configure(settings);
      assert.deepEqual(
        registerShortcutMock.mock.calls.map(([accelerator]) => accelerator),
        ["Control+Alt+K"],
      );

      yield* service.configure({ ...settings, wordWrap: !settings.wordWrap });
      assert.lengthOf(unregisterShortcutMock.mock.calls, 0);
      assert.lengthOf(registerShortcutMock.mock.calls, 1);
      assert.isTrue((yield* service.state).shortcutRegistered);

      yield* service.configure({
        ...settings,
        snapShotShortcut: { ...settings.snapShotShortcut, key: "j" },
      });
      assert.deepEqual(unregisterShortcutMock.mock.calls, [["Control+Alt+K"]]);
      assert.deepEqual(
        registerShortcutMock.mock.calls.map(([accelerator]) => accelerator),
        ["Control+Alt+K", "Control+Alt+J"],
      );
    }),
  ).pipe(Effect.provide(layerTest("win32")));
});

it.effect(
  "reports a disabled screenshot without a second shortcut event for palette requests",
  () => {
    activeWindowMock.mockClear();
    getSourcesMock.mockClear();
    regionCaptureMock.mockClear();

    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure({
          ...DEFAULT_CLIENT_SETTINGS,
          fireScreenshot: false,
          fireFromOtherApps: false,
        });
        const { captureId } = yield* service.requestFireCapture;
        const event = yield* Effect.promise(() => completion.promise);
        assert.deepEqual(event, { id: captureId, state: "off", reason: "disabled" });
        assert.deepEqual(send.mock.calls, [[IpcChannels.FIRE_CAPTURE_CHANNEL, event]]);
        assert.lengthOf(activeWindowMock.mock.calls, 0);
        assert.lengthOf(getSourcesMock.mock.calls, 0);
        assert.lengthOf(regionCaptureMock.mock.calls, 0);
      }),
    ).pipe(Effect.provide(layerTest("win32")));
  },
);

it.effect(
  "keeps saved preferences but rechecks access and shortcut delivery after changing desktops",
  () => {
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    vi.stubEnv("NIRI_SOCKET", "/test/niri.sock");
    vi.stubEnv("FLATPAK_ID", "");
    vi.stubEnv("SNAP", "");
    registerShortcutMock.mockReset().mockReturnValue(true);
    niriShortcutMock.mockReset().mockResolvedValue(niriShortcutStopMock);
    const settings: ClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotShortcut: {
        key: "2",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
        modKey: false,
      },
      snapShotPlaySound: false,
      snapShotAnimations: false,
    };
    return Effect.gen(function* () {
      for (const [desktop, backend] of [
        ["GNOME", "gnome-extension"],
        ["niri", "niri"],
        ["KDE", "kde"],
        ["Hyprland", "hyprland"],
        ["GNOME", "gnome-extension"],
      ] as const) {
        vi.stubEnv("XDG_CURRENT_DESKTOP", desktop);
        linuxBackendMock.mockResolvedValue(backend);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* DesktopSnapShot.make;
            yield* service.initialize;
            const state = yield* service.state;
            assert.equal(state.linuxDesktop, desktop.toLowerCase());
            assert.equal(state.linuxBackend, backend);
            assert.deepEqual(state.shortcut, settings.snapShotShortcut);
            assert.isFalse(state.shortcutVerified);
            assert.equal(state.gnomeExtension?.status, desktop === "GNOME" ? "enabled" : undefined);
            assert.equal(state.kdeHelper?.status, desktop === "KDE" ? "not-installed" : undefined);
            assert.equal(
              state.hyprlandHelper?.status,
              desktop === "Hyprland" ? "not-installed" : undefined,
            );
            assert.equal(
              Boolean(state.shortcutBinding),
              desktop === "niri" || desktop === "Hyprland",
            );
            const trigger =
              desktop === "niri"
                ? niriShortcutMock.mock.calls.at(-1)![1]
                : portalShortcutInstances.at(-1)!.onCapture;
            yield* Effect.promise(async () => {
              await trigger();
            });
            assert.isTrue((yield* service.state).shortcutVerified);
          }),
        ).pipe(Effect.provide(layerTest("linux", {}, Option.some(settings))));
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          linuxBackendMock.mockResolvedValue("picker");
          vi.unstubAllEnvs();
        }),
      ),
    );
  },
);

it.effect(
  "preserves an approved portal session for cosmetic changes and retires it when keys change",
  () => {
    vi.stubEnv("XDG_SESSION_TYPE", "wayland");
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      snapShotShortcut: {
        key: "2",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
        modKey: false,
      },
    };
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        yield* service.configure(settings);
        const first = portalShortcutInstances[0]!;
        yield* Effect.promise(first.onCapture);
        yield* service.configure({
          ...settings,
          snapShotPlaySound: false,
          snapShotFlash: false,
        });
        assert.equal(portalShortcutInstances.length, 1);
        assert.equal(first.close.mock.calls.length, 0);
        assert.isTrue((yield* service.state).shortcutVerified);
        yield* service.configure({
          ...settings,
          snapShotShortcut: { ...settings.snapShotShortcut, key: "8" },
        });
        assert.equal(first.close.mock.calls.length, 1);
        assert.equal(portalShortcutInstances.length, 2);
        assert.isFalse((yield* service.state).shortcutVerified);
        yield* Effect.promise(first.onCapture);
        assert.isFalse((yield* service.state).shortcutVerified);
        const current = portalShortcutInstances[1]!;
        yield* Effect.promise(current.onCapture);
        assert.isTrue((yield* service.state).shortcutVerified);
        yield* service.configure({ ...settings, fireFromOtherApps: false });
        assert.equal(current.close.mock.calls.length, 1);
        yield* Effect.promise(current.onCapture);
        assert.isFalse((yield* service.state).shortcutVerified);
        assert.isFalse((yield* service.state).shortcutRegistered);
      }),
    ).pipe(
      Effect.provide(layerTest("linux")),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  },
);

it.effect("waits for initialization before serving early shortcut state reads", () =>
  Effect.gen(function* () {
    const saved = enabledSettings({
      snapShotShortcut: {
        key: "k",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: true,
        modKey: false,
      },
    });
    const settingsGate = yield* Deferred.make<Option.Option<ClientSettings>>();
    registerShortcutMock.mockReset().mockReturnValue(true);
    const service = yield* DesktopSnapShot.make.pipe(
      Effect.provide(layerTest("win32", {}, Option.none(), Deferred.await(settingsGate))),
    );
    const initFiber = yield* Effect.forkScoped(service.initialize, { startImmediately: true });
    const stateFiber = yield* Effect.forkScoped(service.state, { startImmediately: true });
    yield* Deferred.succeed(settingsGate, Option.some(saved));
    yield* Fiber.join(initFiber);
    const state = yield* Fiber.join(stateFiber);
    assert.deepEqual(state.shortcut, saved.snapShotShortcut);
    assert.isTrue(state.shortcutRegistered);
  }),
);

it.effect("waits to apply settings while permissions are pending", () => {
  accessibilityTrustedMock.mockReturnValue(true);
  mediaAccessStatusMock.mockReturnValueOnce("not-determined").mockReturnValue("granted");
  let finishPermissionRequest: (() => void) | undefined;
  getSourcesMock.mockImplementationOnce(
    () =>
      new Promise<Array<never>>((resolve) => {
        finishPermissionRequest = () => resolve([]);
      }),
  );
  const layer = layerTest("darwin");

  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopSnapShot.make;
      const enabled = { ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: true };
      const permissionFiber = yield* service.requestPermissions(true).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      if (!finishPermissionRequest) throw new Error("Permission request did not start");
      const finishPermission = finishPermissionRequest;

      const configureFiber = yield* service.configure(enabled).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isFalse((yield* service.state).shortcutRegistered);
      finishPermission();
      yield* Fiber.join(permissionFiber);
      yield* Fiber.join(configureFiber);

      const state = yield* service.state;
      assert.isTrue(state.shortcutRegistered);
    }),
  ).pipe(Effect.provide(layer));
});

it.effect.each([false])(
  "tests macOS capture without publishing it and cleans up, failure=%s",
  (fails) => {
    const active = {
      platform: "macos",
      id: 42,
      title: "Setup",
      owner: { name: "T3 Code", processId: 123, path: "/Applications/T3 Code.app" },
      bounds: { x: 0, y: 0, width: 800, height: 600 },
    };
    activeWindowMock.mockReset().mockResolvedValue(active);
    macCaptureMock.mockReset();
    if (fails) macCaptureMock.mockRejectedValue(new Error("Capture denied"));
    else macCaptureMock.mockResolvedValue({ source: { name: "Setup" }, png: Buffer.from("png") });
    accessibilityProcessReadMock.mockClear();
    const cleanup = vi.fn();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopSnapShot.make;
        if (fails) {
          const error = yield* service.setup("test-mac-capture").pipe(Effect.flip);
          assert.equal(error.reason, "setup-failed");
          assert.equal(
            error.message,
            'Could not capture a test snapshot. Capturing the window failed. macOS grants Screen Recording and Accessibility to each app separately. In System Settings, open Privacy & Security and check that "T3 Code (Dev)" is allowed for both.',
          );
        } else yield* service.setup("test-mac-capture");
        assert.equal(macCaptureMock.mock.calls.length, 1);
        assert.equal(macCaptureMock.mock.calls[0]?.[0], active);
        assert.equal(macCaptureMock.mock.calls[0]?.[1], "/tmp/setup-test/test.png");
        assert.equal(cleanup.mock.calls.length, 1);
        assert.equal(accessibilityProcessReadMock.mock.calls.length, 0);
        assert.deepEqual(yield* service.listPending, []);
      }),
    ).pipe(
      Effect.provide(
        layerTest("darwin", {
          makeTempDirectoryScoped: () =>
            Effect.acquireRelease(Effect.succeed("/tmp/setup-test"), () =>
              Effect.sync(() => {
                cleanup();
              }),
            ),
          readDirectory: () => Effect.succeed([]),
        }),
      ),
    );
  },
);
