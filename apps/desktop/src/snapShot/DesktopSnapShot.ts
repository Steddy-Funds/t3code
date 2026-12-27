import { pipe } from "effect/Function";
import {
  DEFAULT_CLIENT_SETTINGS,
  DesktopPendingSnapShot,
  isModifierPairShortcut,
  snapShotModifierPairLabel,
  snapShotShortcutModifierPair,
  type DesktopSnapShot as DesktopSnapShotValue,
  type DesktopSnapShotShortcutAvailability,
  type DesktopSnapShotState,
  DesktopSnapShotSetupAction,
  type DesktopCaptureConfigRequest,
  type DesktopCaptureConfigPreview,
  type DesktopCaptureConfigApplied,
  type ClientSettings,
  type SnapShotModifier,
  type SnapShotModifierPairShortcut,
  type SnapShotShortcut,
  type DesktopFireKeyEvent,
  type DesktopFireCaptureEvent,
  type DesktopSnapShotId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { getFireFrontmostState } from "../fire/DesktopFirePanel.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { startGlobalShiftShortcutProcess } from "./GlobalShiftShortcutProcess.ts";
import { startMacModifierPairShortcutProcess } from "./MacModifierPairShortcutProcess.ts";
import { activeWindow, macCaptureTarget, type ActiveWindow } from "./ActiveWindow.ts";
import { captureMacWindowSnapshot, type MacSnapShotSource } from "./MacSnapShot.ts";
import type { LinuxCaptureFeedback, LinuxWindowMetadata } from "./LinuxSnapShot.ts";
import { niriSocketPath } from "./NiriSnapShot.ts";
import { CaptureShortcutConfig, niriCaptureConfigPath } from "./CaptureShortcutConfig.ts";
import type { PortalCaptureShortcut } from "./PortalCaptureShortcut.ts";
import {
  CaptureSetupRequiredError,
  isGnomeCaptureSession,
  niriCaptureBinding,
  portalShortcutTrigger,
} from "./linuxCaptureSession.ts";
import {
  HyprlandCaptureSetup,
  HYPRLAND_CAPTURE_EXECUTABLE,
  isHyprlandCaptureSession,
  hyprlandCaptureShortcut,
  type HyprlandCapturePaths,
} from "./HyprlandSnapShot.ts";
import {
  KdeCaptureSetup,
  KDE_CAPTURE_EXECUTABLE,
  isKdeCaptureSession,
  type KdeCapturePaths,
} from "./KdeSnapShot.ts";
import {
  captureRegionWindowSnapshot,
  makeRegionSnapShotPool,
  type RegionSnapShotPool,
  type RegionSnapShotSource,
} from "./RegionSnapShot.ts";
import {
  type AccessibilityProcessPool,
  makeSnapShotAccessibilityProcessPool,
} from "./SnapShotAccessibilityProcess.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";

import {
  boundedSnapShotString,
  isWaylandSession,
  sameSnapShotShortcut,
  toElectronAccelerator,
  snapShotShortcutRegistrationFailureMessage,
  snapShotShortcutSystemConflict,
} from "./snapShot.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";

const isCaptureSetupRequiredError = Schema.is(CaptureSetupRequiredError);

const MAX_CAPTURE_WIDTH = 2_560;
const MAX_CAPTURE_HEIGHT = 1_600;
const SHORTCUT_COOLDOWN_NS = 200_000_000n;
const WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE =
  "This desktop needs another shortcut outside T3 Code.";
const MAC_SCREEN_CAPTURE_SETTINGS_URL = MAC_PERMISSION_SETTINGS_URLS["screen-recording"];
const MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE =
  "Allow Screen Recording in System Settings, then restart T3 Code.";
const MAC_ACCESSIBILITY_PERMISSION_MESSAGE =
  "Allow Accessibility in System Settings, then restart T3 Code.";
const MAC_BOTH_PERMISSIONS_MESSAGE =
  "Allow Accessibility and Screen Recording in System Settings, then restart T3 Code.";
const decodePendingCapture = Schema.decodeUnknownEffect(DesktopPendingSnapShot);

const PendingCaptureJson = Schema.fromJsonString(DesktopPendingSnapShot);
const decodePendingCaptureJson = Schema.decodeEffect(PendingCaptureJson);
const encodePendingCaptureJson = Schema.encodeEffect(PendingCaptureJson);
const DesktopSnapShotOperation = Schema.Literals([
  "list-pending",
  "read",
  "acknowledge",
  "unsupported",
  "no-window-selected",
  "window-unavailable",
  "setup-required",
  "capture",
]);

export class DesktopSnapShotError extends Schema.TaggedError<DesktopSnapShotError>()(
  "DesktopSnapShotError",
  {
    operation: DesktopSnapShotOperation,
    captureId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "list-pending":
        return "Could not list pending snapshots.";
      case "read":
        return "Could not read the snapshot.";
      case "acknowledge":
        return "Could not remove the snapshot.";
      case "unsupported":
        return "Screenshots are not supported here.";
      case "no-window-selected":
        return "No window was selected.";
      case "window-unavailable":
        return "The active window is not available for capture.";
      case "setup-required":
        return "Finish screenshot setup in Settings → Fire and forget.";
      case "capture":
        return "Could not capture the active window.";
    }
  }
}

const isDesktopSnapShotError = Schema.is(DesktopSnapShotError);

class SnapShotShortcutError extends Schema.TaggedError<SnapShotShortcutError>()(
  "SnapShotShortcutError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not register the Fire and forget shortcut.";
  }
}

const shortcutFailure = (cause: unknown) => new SnapShotShortcutError({ cause });

function captureFailure(cause: unknown, captureId?: string): DesktopSnapShotError {
  if (isDesktopSnapShotError(cause)) return cause;
  const operation = isCaptureSetupRequiredError(cause) ? "setup-required" : "capture";
  return new DesktopSnapShotError({ operation, captureId, cause });
}

export class DesktopSnapShot extends Context.Service<
  DesktopSnapShot,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (settings: ClientSettings) => Effect.Effect<void>;
    readonly requestPermissions: (includeAccessibility: boolean) => Effect.Effect<void>;
    readonly state: Effect.Effect<DesktopSnapShotState>;
    readonly setup: (
      action: DesktopSnapShotSetupAction,
    ) => Effect.Effect<void, DesktopSnapShotSetupError>;
    readonly previewConfig: (
      request: DesktopCaptureConfigRequest,
      selectedPath?: string,
    ) => Effect.Effect<DesktopCaptureConfigPreview, DesktopSnapShotSetupError>;
    readonly applyConfig: (
      previewId: string,
    ) => Effect.Effect<DesktopCaptureConfigApplied, DesktopSnapShotSetupError>;
    readonly checkShortcut: (
      shortcut: SnapShotShortcut,
    ) => Effect.Effect<DesktopSnapShotShortcutAvailability>;
    readonly setShortcutSuppressed: (suppressed: boolean) => Effect.Effect<void>;
    readonly requestFireCapture: Effect.Effect<
      { readonly captureId: DesktopSnapShotId },
      DesktopSnapShotError
    >;
    readonly listPending: Effect.Effect<
      ReadonlyArray<DesktopPendingSnapShot>,
      DesktopSnapShotError
    >;
    readonly read: (id: string) => Effect.Effect<DesktopSnapShotValue, DesktopSnapShotError>;
    readonly discard: (id: string) => Effect.Effect<void, DesktopSnapShotError>;
    readonly acknowledge: (id: string) => Effect.Effect<void, DesktopSnapShotError>;
  }
>()("@t3tools/desktop/snapShot/DesktopSnapShot") {}

export class DesktopSnapShotSetupError extends Schema.TaggedError<DesktopSnapShotSetupError>()(
  "DesktopSnapShotSetupError",
  {
    action: Schema.Union([
      DesktopSnapShotSetupAction,
      Schema.Literals(["preview-config", "apply-config"]),
    ]),
    reason: Schema.Literals(["unsupported-session", "setup-failed", "shortcut-permissions"]),
    step: Schema.optional(Schema.Literals(["find-window", "capture-window"])),
    status: Schema.optional(Schema.Literals(["missing", "timed-out", "exited", "failed"])),
    exitCode: Schema.optional(Schema.Number),
    /** The running app, as macOS lists it under Privacy & Security. */
    appName: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.action === "test-mac-capture") {
      if (this.reason === "unsupported-session") return "Test capture requires macOS.";
      const summary = "Could not capture a test snapshot.";
      if (this.step === undefined) return summary;
      if (this.status === "missing") return `${summary} No window is available to capture.`;
      const [task, command] =
        this.step === "find-window"
          ? ["Finding the front window", "osascript"]
          : ["Capturing the window", "screencapture"];
      const failure =
        this.status === "timed-out"
          ? `${task} timed out.`
          : this.status === "exited" && this.exitCode !== undefined
            ? `${task} failed: ${command} exited with code ${this.exitCode}.`
            : `${task} failed.`;
      // macOS can report both permissions as allowed while they belong to another install.
      return this.appName === undefined
        ? `${summary} ${failure}`
        : `${summary} ${failure} macOS grants Screen Recording and Accessibility to each app separately. In System Settings, open Privacy & Security and check that "${this.appName}" is allowed for both.`;
    }
    if (this.action === "preview-config" || this.action === "apply-config") {
      if (this.reason === "unsupported-session")
        return "Config setup requires a Niri or Hyprland session.";
      const summary =
        this.action === "preview-config"
          ? "Couldn't prepare your capture shortcut changes."
          : "Couldn't save your capture shortcut.";
      // Only the message crosses IPC, and the config steps throw the reason the user needs.
      return this.cause instanceof Error && this.cause.message
        ? `${summary} ${this.cause.message}`
        : summary;
    }
    const kde = this.action === "install-kde-helper" || this.action === "remove-kde-helper";
    const hyprland =
      this.action === "install-hyprland-helper" || this.action === "remove-hyprland-helper";
    if (this.reason === "unsupported-session")
      return hyprland
        ? "Helper setup requires a Hyprland Wayland session outside a sandbox."
        : kde
          ? "Helper setup requires a KDE Plasma Wayland session outside a sandbox."
          : "Extension setup requires a GNOME Wayland session outside a sandbox.";
    if (this.reason === "shortcut-permissions") return "Could not open shortcut permissions.";
    return hyprland
      ? "Could not set up Hyprland capture."
      : kde
        ? "Could not set up KDE capture."
        : "Could not set up the GNOME extension.";
  }
}

function macCommandFailure(cause: unknown) {
  const failure = Predicate.isObject(cause) ? cause : {};
  if ("killed" in failure && failure.killed === true) return { status: "timed-out" } as const;
  return "code" in failure && typeof failure.code === "number"
    ? ({ status: "exited", exitCode: failure.code } as const)
    : ({ status: "failed" } as const);
}

function captureMode(platform: NodeJS.Platform): DesktopSnapShotState["mode"] {
  if (platform === "linux")
    return isWaylandSession(platform, process.env) ? "portal" : "unavailable";
  return platform === "darwin" || platform === "win32" ? "direct" : "unavailable";
}

function snapShotThumbnailSize(active: ActiveWindow | undefined): Electron.Size {
  if (!active) return { width: 2_560, height: 1_600 };
  return {
    width: Math.min(Math.max(active.bounds.width, 1), MAX_CAPTURE_WIDTH),
    height: Math.min(Math.max(active.bounds.height, 1), MAX_CAPTURE_HEIGHT),
  };
}

function snapShotIconDataUrl(
  ...icons: ReadonlyArray<Electron.NativeImage | null | undefined>
): string | undefined {
  const icon = icons.find((candidate): candidate is Electron.NativeImage =>
    Boolean(candidate && !candidate.isEmpty()),
  );
  if (!icon) return undefined;
  return icon.resize({ width: 64, height: 64, quality: "best" }).toDataURL({ scaleFactor: 2 });
}

async function appFileIcon(
  path: string,
  platform: NodeJS.Platform,
): Promise<Electron.NativeImage | undefined> {
  if (platform === "darwin") {
    const thumbnail = await Electron.nativeImage
      .createThumbnailFromPath(path, { width: 64, height: 64 })
      .catch(() => undefined);
    if (thumbnail && !thumbnail.isEmpty()) return thumbnail;
  }
  return Electron.app.getFileIcon(path, { size: "normal" }).catch(() => undefined);
}

async function iconDataUrl(
  source: { readonly appIcon?: Electron.NativeImage | null },
  active: ActiveWindow | undefined,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  try {
    const fileIcon = active?.owner.path
      ? await appFileIcon(active.owner.path, platform)
      : undefined;
    return snapShotIconDataUrl(fileIcon, source.appIcon);
  } catch {
    return undefined;
  }
}

function snapShotAppName(
  active: ActiveWindow | undefined,
  linuxWindow: LinuxWindowMetadata | undefined,
  sourceName: string,
): string {
  const appName =
    active?.owner.name.trim() || linuxWindow?.appName.trim() || sourceName.trim() || "Window";
  if (active?.platform !== "windows") return appName;
  return appName.replace(/\.exe$/i, "").trim() || appName;
}

async function requestMacScreenCapturePermission(): Promise<string | null> {
  let status: ReturnType<typeof Electron.systemPreferences.getMediaAccessStatus>;
  try {
    status = Electron.systemPreferences.getMediaAccessStatus("screen");
    if (status === "granted") return null;
    if (status === "not-determined") {
      try {
        await Electron.desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: 1, height: 1 },
        });
      } catch {}
      status = Electron.systemPreferences.getMediaAccessStatus("screen");
      if (status === "granted") return null;
    }
  } catch {}
  await Electron.shell.openExternal(MAC_SCREEN_CAPTURE_SETTINGS_URL).catch(() => undefined);
  return MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE;
}

function currentMacPermissions(): NonNullable<DesktopSnapShotState["macPermissions"]> {
  return {
    screenRecording: Electron.systemPreferences.getMediaAccessStatus("screen") === "granted",
    accessibility: Electron.systemPreferences.isTrustedAccessibilityClient(false),
  };
}

function macPermissionMessage(
  permissions: NonNullable<DesktopSnapShotState["macPermissions"]>,
  includeAccessibility: boolean,
): string | null {
  const accessibilityGranted = !includeAccessibility || permissions.accessibility;
  if (!accessibilityGranted && !permissions.screenRecording) {
    return MAC_BOTH_PERMISSIONS_MESSAGE;
  }
  if (!accessibilityGranted) {
    return MAC_ACCESSIBILITY_PERMISSION_MESSAGE;
  }
  return permissions.screenRecording ? null : MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE;
}

async function requestMacSnapShotPermissions(
  includeAccessibility: boolean,
): Promise<string | null> {
  const accessibilityGranted =
    !includeAccessibility || Electron.systemPreferences.isTrustedAccessibilityClient(true);
  const screenMessage = await requestMacScreenCapturePermission();
  if (!accessibilityGranted && screenMessage) {
    return MAC_BOTH_PERMISSIONS_MESSAGE;
  }
  if (!accessibilityGranted) {
    return MAC_ACCESSIBILITY_PERMISSION_MESSAGE;
  }
  return screenMessage;
}

function snapShotImageSize(png: Buffer, fallback: Electron.Rectangle): Electron.Size {
  // Capture backends already validate or encode the PNG. Reading its header
  // avoids decoding every pixel again just to size accessibility coordinates.
  const size = readImageDimensions(png);
  if (size) return size;
  return {
    width: Math.max(1, Math.round(fallback.width)),
    height: Math.max(1, Math.round(fallback.height)),
  };
}

async function captureSource({
  mode,
  captureId,
  platform,
  active,
  includeAccessibility,
  imageTempPath,
  linuxAppId,
  kdeCapturePaths,
  hyprlandCapturePaths,
  accessibilityProcessPool,
  regionSnapShotPool,
}: {
  mode: DesktopSnapShotState["mode"];
  captureId: string;
  platform: NodeJS.Platform;
  active: ActiveWindow | undefined;
  includeAccessibility: boolean;
  imageTempPath: string;
  linuxAppId: string;
  kdeCapturePaths: KdeCapturePaths;
  hyprlandCapturePaths: HyprlandCapturePaths;
  accessibilityProcessPool: AccessibilityProcessPool;
  regionSnapShotPool: RegionSnapShotPool;
}) {
  let linuxWindow: LinuxWindowMetadata | undefined;
  let linuxFeedback: LinuxCaptureFeedback | undefined;
  let source: MacSnapShotSource | RegionSnapShotSource | Electron.DesktopCapturerSource;
  let png: Buffer;
  let imageTempReady = false;
  if (platform === "darwin") {
    if (!active) {
      throw new DesktopSnapShotError({ operation: "window-unavailable", captureId });
    }
    ({ source, png } = await captureMacWindowSnapshot(
      active,
      imageTempPath,
      snapShotThumbnailSize(active),
    ));
    imageTempReady = true;
  } else if (mode === "direct") {
    if (!active) {
      throw new DesktopSnapShotError({ operation: "window-unavailable", captureId });
    }
    ({ source, png } = await captureRegionWindowSnapshot(
      regionSnapShotPool,
      active,
      snapShotThumbnailSize(active),
    ));
  } else {
    const { captureLinuxWindow } = await import("./LinuxSnapShot.ts");
    const snapshot = await captureLinuxWindow(linuxAppId, kdeCapturePaths, hyprlandCapturePaths);
    if (snapshot) {
      linuxFeedback = snapshot.feedback;
      linuxWindow = snapshot.window;
      source = { name: linuxWindow?.title || "Active window" };
      png = snapshot.png;
    } else {
      const [selected] = await Electron.desktopCapturer.getSources({
        types: ["window", "screen"],
        thumbnailSize: snapShotThumbnailSize(active),
        fetchWindowIcons: true,
      });
      if (!selected || selected.thumbnail.isEmpty()) {
        throw new DesktopSnapShotError({
          operation: "no-window-selected",
          captureId,
        });
      }
      source = selected;
      png = selected.thumbnail.toPNG();
    }
  }
  const accessibleIdentity = active
    ? active
    : linuxWindow?.processId
      ? {
          title: linuxWindow.title,
          bounds: linuxWindow.bounds,
          ...(linuxWindow.clientBounds ? { clientBounds: linuxWindow.clientBounds } : {}),
          owner: { processId: linuxWindow.processId },
          ...(linuxWindow.accessibilityBoundsReliable === false
            ? { accessibilityBoundsReliable: false }
            : {}),
        }
      : undefined;
  const accessibilityRead =
    accessibleIdentity && includeAccessibility
      ? accessibilityProcessPool.read({
          active: accessibleIdentity,
          platform,
          sourceTitle: source.name,
          imageSize: snapShotImageSize(png, active?.bounds ?? accessibleIdentity.bounds),
        })
      : undefined;
  if (accessibilityRead) {
    await accessibilityRead.started;
  }
  const contextPromise = accessibilityRead?.result ?? Promise.resolve(undefined);
  return { source, active, linuxWindow, linuxFeedback, contextPromise, png, imageTempReady };
}

function observedPairMessage(
  shortcut: SnapShotModifierPairShortcut,
  platform: NodeJS.Platform,
): string {
  const modifier = snapShotShortcutModifierPair(shortcut);
  const label = snapShotModifierPairLabel(modifier, platform === "darwin");
  const base = `${label} is observed and cannot be reserved exclusively.`;
  if (modifier === "meta" && platform !== "darwin") {
    return `${base} This key can also open the system's own menu.`;
  }
  if (modifier === "alt" && platform === "win32") {
    return `${base} This key can also activate app menu bars.`;
  }
  return base;
}

function probeGlobalShortcut(accelerator: string): DesktopSnapShotShortcutAvailability {
  try {
    if (!Electron.globalShortcut.register(accelerator, () => undefined)) {
      return {
        available: false,
        message: "This shortcut is already used by the system or another app.",
      };
    }
    Electron.globalShortcut.unregister(accelerator);
    return { available: true, message: null };
  } catch {
    return { available: false, message: "The system could not register this shortcut." };
  }
}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const permissions = yield* MacPermissions.MacPermissions;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const scope = yield* Effect.scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settingsRef = yield* Ref.make(DEFAULT_CLIENT_SETTINGS);
  const stateRef = yield* Ref.make<DesktopSnapShotState>({
    mode: captureMode(environment.platform),
    shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
    shortcutRegistered: false,
    shortcutMessage: null,
    message: null,
  });
  const snapshotMutex = yield* Semaphore.make(1);
  const configurationMutex = yield* Semaphore.make(1);
  // Early IPC reads wait for saved shortcut state; later permission dialogs must not block them.
  const startupReady = yield* Latch.make(true);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const captureDirectory = path.join(environment.stateDir, "fire-captures");
  const legacyDirectory = path.join(environment.stateDir, "snap-shots");
  const inFlight = new Map<string, { discarded: boolean; disabled: boolean }>();
  const linuxAppId = environment.linuxDesktopEntryName.replace(/\.desktop$/, "");
  const home = yield* HostProcess.HomeDirectory;
  // Shell discovery can replace XDG_CURRENT_DESKTOP after startup, so read the live env per state.
  const hostEnv = yield* HostProcess.Environment;
  let shortcutVerified = false;
  const gnomeSetupPaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "gnome-extension")
      : path.join(environment.appRoot, "apps/desktop/gnome-extension"),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const kdeCapturePaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "kde-capture", KDE_CAPTURE_EXECUTABLE)
      : path.join(
          environment.appRoot,
          "native/kde-snap-shot/target/release",
          KDE_CAPTURE_EXECUTABLE,
        ),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const hasGnomeSetup = () =>
    captureMode(environment.platform) === "portal" && isGnomeCaptureSession(process.env);
  const hyprlandCapturePaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "hyprland-capture", HYPRLAND_CAPTURE_EXECUTABLE)
      : path.join(
          environment.appRoot,
          "native/hyprland-snap-shot/target/release",
          HYPRLAND_CAPTURE_EXECUTABLE,
        ),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const shiftShortcutWorkerPath = path.join(__dirname, "snapShot", "GlobalShiftShortcutWorker.cjs");
  const shortcutConfig = new CaptureShortcutConfig(home);
  const accessibilityWorkerPath = path.join(
    __dirname,
    "snapShot",
    "SnapShotAccessibilityWorker.cjs",
  );
  const accessibilityProcessPool = makeSnapShotAccessibilityProcessPool(accessibilityWorkerPath);
  const regionSnapShotPool = makeRegionSnapShotPool(
    path.join(__dirname, "snapShot", "RegionSnapShotWorker.cjs"),
  );
  let registeredAccelerator: string | undefined;
  let initialized = false;
  let portalShortcut: PortalCaptureShortcut | undefined;
  let shortcutGeneration = 0;
  let shortcutSuppressed = false;
  let lastShortcutAt: bigint | undefined;
  let stopShiftShortcut: (() => void) | undefined;
  let linuxFeedback: LinuxCaptureFeedback | undefined;
  const closeLinuxFeedback = () => {
    linuxFeedback?.close();
    linuxFeedback = undefined;
  };

  if (environment.platform === "linux") {
    yield* desktopWindow.setFirePanelAfterShowHook(async (panel) => {
      const feedback = linuxFeedback;
      linuxFeedback = undefined;
      if (!feedback) return;
      const { activateFireCaptureTarget } = await import("./LinuxSnapShot.ts");
      await activateFireCaptureTarget(panel, feedback);
    });
  }

  const startPairShortcutProcess = (
    modifier: SnapShotModifier,
    onTrigger: () => void,
    onFailure: (error: Error) => void,
  ) =>
    environment.platform === "darwin"
      ? startMacModifierPairShortcutProcess(modifier, onTrigger, onFailure)
      : startGlobalShiftShortcutProcess(shiftShortcutWorkerPath, modifier, onTrigger, onFailure);

  const releaseShortcut = () => {
    shortcutGeneration++;
    portalShortcut?.close();
    portalShortcut = undefined;
    if (registeredAccelerator) {
      Electron.globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = undefined;
    }
    stopShiftShortcut?.();
    stopShiftShortcut = undefined;
  };

  const dispatch = (channel: string, payload?: DesktopFireKeyEvent | DesktopFireCaptureEvent) =>
    desktopWindow.dispatchRendererEvent(channel, payload, { reveal: false }).pipe(Effect.ignore);
  const shortcutChanged = dispatch(IpcChannels.SNAP_SHOT_SHORTCUT_CHANGED_CHANNEL);
  const emitCapture = (event: DesktopFireCaptureEvent) =>
    dispatch(IpcChannels.FIRE_CAPTURE_CHANNEL, event);
  const setShortcutFailure = (shortcutMessage: string) =>
    Effect.sync(() => {
      shortcutVerified = false;
    }).pipe(
      Effect.andThen(
        Ref.update(stateRef, (state) => ({
          ...state,
          shortcutRegistered: false,
          shortcutMessage,
        })),
      ),
      Effect.andThen(shortcutChanged),
    );

  const removeCapture = Effect.fn("desktop.snapShot.removeCapture")(function* (id: string) {
    yield* Effect.forEach(
      [".json", ".png", ".tmp.png", ".json.tmp"],
      (extension) =>
        fileSystem.remove(path.join(captureDirectory, id + extension), { force: true }),
      { discard: true },
    ).pipe(
      Effect.mapError(
        (cause) => new DesktopSnapShotError({ operation: "acknowledge", captureId: id, cause }),
      ),
    );
  });
  const discardCapture = Effect.fn("desktop.snapShot.discardCapture")(function* (id: string) {
    const pending = inFlight.get(id);
    if (pending) pending.discarded = true;
    yield* removeCapture(id);
  });

  const cleanCaptures = (directory: string, legacy: boolean) =>
    fileSystem.readDirectory(directory).pipe(
      Effect.flatMap((names) => {
        const files = new Set(names);
        return Effect.forEach(
          names.filter((name) => {
            const match = /^([0-9a-f-]+)\.(png|tmp\.png|json|json\.tmp)$/i.exec(name);
            if (!match) return false;
            if (legacy || match[2] === "tmp.png" || match[2] === "json.tmp") return true;
            return !files.has(`${match[1]}.json`) || !files.has(`${match[1]}.png`);
          }),
          (name) => fileSystem.remove(path.join(directory, name), { force: true }),
          { discard: true },
        );
      }),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.void
            : Effect.logWarning("Could not clean up incomplete capture files."),
      }),
    );

  const prepareCapture = Effect.fn("desktop.snapShot.prepareCapture")(function* (
    id: DesktopSnapShotId,
    settings: ClientSettings,
    active: ActiveWindow | undefined,
  ) {
    const mode = captureMode(environment.platform);
    if (mode === "unavailable") {
      return yield* new DesktopSnapShotError({ operation: "unsupported", captureId: id });
    }
    yield* fileSystem
      .makeDirectory(captureDirectory, { recursive: true })
      .pipe(Effect.mapError((cause) => captureFailure(cause, id)));
    const includeAccessibility =
      settings.snapShotIncludeAccessibility &&
      (environment.platform !== "darwin" ||
        Electron.systemPreferences.isTrustedAccessibilityClient(false));
    const snapshot = yield* Effect.tryPromise({
      try: () =>
        captureSource({
          mode,
          captureId: id,
          platform: environment.platform,
          active,
          includeAccessibility,
          imageTempPath: path.join(captureDirectory, id + ".tmp.png"),
          linuxAppId,
          kdeCapturePaths,
          hyprlandCapturePaths,
          accessibilityProcessPool,
          regionSnapShotPool,
        }),
      catch: (cause) => captureFailure(cause, id),
    });
    linuxFeedback = snapshot.linuxFeedback;
    const capturedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    return { id, capturedAt, ...snapshot };
  });

  const persistCapture = Effect.fn("desktop.snapShot.persistCapture")(function* (
    capture: Effect.Success<ReturnType<typeof prepareCapture>>,
  ) {
    const { id, capturedAt, source, active, linuxWindow, contextPromise, png, imageTempReady } =
      capture;
    const imagePath = path.join(captureDirectory, `${id}.png`);
    const imageTempPath = path.join(captureDirectory, `${id}.tmp.png`);
    const metadataPath = path.join(captureDirectory, `${id}.json`);

    yield* Effect.gen(function* () {
      const [accessibilityContext, appIconDataUrl] = yield* Effect.all(
        [
          Effect.promise(() => contextPromise.catch(() => undefined)).pipe(
            Effect.timeoutOption("3 seconds"),
            Effect.map(Option.getOrUndefined),
          ),
          Effect.promise(() => iconDataUrl(source, active, environment.platform)),
        ],
        { concurrency: "unbounded" },
      );
      const appIdentifier = boundedSnapShotString(
        active?.platform === "macos" ? active.owner.bundleId : linuxWindow?.appIdentifier,
        255,
      );
      const pending = yield* decodePendingCapture({
        id,
        name: `window-${capturedAt.replaceAll(":", "-")}.png`,
        mimeType: "image/png",
        sizeBytes: png.byteLength,
        source: {
          kind: "snap-shot",
          capturedAt,
          appName:
            boundedSnapShotString(snapShotAppName(active, linuxWindow, source.name), 255) ??
            "Window",
          windowTitle:
            boundedSnapShotString(
              active?.title.trim() || linuxWindow?.title.trim() || source.name,
              1_000,
            ) ?? "",
          ...(accessibilityContext?.accessibleText
            ? { accessibleText: accessibilityContext.accessibleText }
            : {}),
          ...(accessibilityContext?.accessibility
            ? { accessibility: accessibilityContext.accessibility }
            : {}),
          ...(appIdentifier ? { appIdentifier } : {}),
          ...(appIconDataUrl ? { appIconDataUrl } : {}),
        },
      });
      if (!imageTempReady) yield* fileSystem.writeFile(imageTempPath, png);
      yield* fileSystem.rename(imageTempPath, imagePath);
      yield* fileSystem.writeFileString(
        metadataPath + ".tmp",
        yield* encodePendingCaptureJson(pending),
      );
      yield* fileSystem.rename(metadataPath + ".tmp", metadataPath);
    }).pipe(Effect.mapError((cause) => captureFailure(cause, id)));
  });

  const beginCapture = Effect.fn("desktop.snapShot.beginCapture")(function* (
    trigger: "shortcut" | "request",
  ) {
    const settings = yield* Ref.get(settingsRef);
    const id = yield* random.uuidV4().pipe(Effect.mapError((cause) => captureFailure(cause)));
    const mac = environment.platform === "darwin";
    const off =
      !settings.fireScreenshot || captureMode(environment.platform) === "unavailable"
        ? "disabled"
        : mac && Electron.systemPreferences.getMediaAccessStatus("screen") !== "granted"
          ? "permission"
          : undefined;
    closeLinuxFeedback();
    const target =
      mac && (!off || trigger === "shortcut")
        ? yield* Effect.promise(() => macCaptureTarget(!off).catch(() => undefined))
        : undefined;
    const main = yield* electronWindow.main;
    const inFront =
      target?.inFront ??
      (trigger === "shortcut" && Option.isSome(main)
        ? (yield* Effect.promise(() => getFireFrontmostState(main.value))).inFront
        : false);
    if (!off && !mac && (yield* desktopWindow.hideVisibleFirePanels())) {
      yield* Effect.sleep("34 millis");
    }
    const active = mac
      ? target?.active
      : !off && environment.platform === "win32"
        ? yield* Effect.promise(() => activeWindow("win32").catch(() => undefined))
        : undefined;
    const show = (linuxWindow?: LinuxWindowMetadata) => {
      if (trigger === "request") return Effect.void;
      const app = boundedSnapShotString(
        target?.app ?? (active || linuxWindow ? snapShotAppName(active, linuxWindow, "") : ""),
        255,
      );
      return dispatch(IpcChannels.FIRE_KEY_CHANNEL, {
        captureId: id,
        inFront,
        ...(app ? { app } : {}),
      });
    };
    if (off) {
      yield* show();
      return { captureId: id, finish: emitCapture({ id, state: "off", reason: off }) };
    }
    const pending = { discarded: false, disabled: !(yield* Ref.get(settingsRef)).fireScreenshot };
    inFlight.set(id, pending);
    const prepare = prepareCapture(id, settings, active);
    if (mac) yield* show();
    const frame = mac ? undefined : yield* Effect.result(prepare);
    if (frame) yield* show(frame._tag === "Success" ? frame.success.linuxWindow : undefined);
    const finish = Effect.gen(function* () {
      const saved = yield* (frame ? Effect.fromResult(frame) : prepare).pipe(
        Effect.flatMap((snapshot) =>
          pending.discarded || pending.disabled ? Effect.void : persistCapture(snapshot),
        ),
        Effect.result,
      );
      if (pending.discarded || pending.disabled || saved._tag === "Failure") {
        yield* removeCapture(id).pipe(Effect.ignore);
        if (pending.discarded) return;
        yield* emitCapture(
          pending.disabled
            ? { id, state: "off", reason: "disabled" }
            : { id, state: "failed", reason: "failed" },
        );
        return;
      }
      yield* emitCapture({ id, state: "ready" });
    }).pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(id))));
    return { captureId: id, finish };
  });

  const requestFireCapture = Effect.gen(function* () {
    const { captureId, finish } = yield* beginCapture("request").pipe(snapshotMutex.withPermits(1));
    yield* Effect.forkIn(finish, scope);
    return { captureId };
  }).pipe(Effect.withSpan("desktop.snapShot.requestFireCapture"));

  const captureFromShortcut = Effect.fn("desktop.snapShot.shortcutActivated")(
    function* (generation: number) {
      if (
        generation !== shortcutGeneration ||
        shortcutSuppressed ||
        !(yield* Ref.get(settingsRef)).fireFromOtherApps
      )
        return;
      shortcutVerified = true;
      const now = yield* Clock.currentTimeNanos;
      if (lastShortcutAt !== undefined && now - lastShortcutAt < SHORTCUT_COOLDOWN_NS) return;
      lastShortcutAt = now;
      return yield* beginCapture("shortcut");
    },
    snapshotMutex.withPermits(1),
    Effect.flatMap((started) => started?.finish ?? Effect.void),
  );

  const checkShortcut = Effect.fn("desktop.snapShot.checkShortcut")(function* (
    shortcut: SnapShotShortcut,
  ) {
    yield* startupReady.await;
    const mode = captureMode(environment.platform);
    const systemConflict = isModifierPairShortcut(shortcut)
      ? null
      : snapShotShortcutSystemConflict(shortcut);
    if (systemConflict) return { available: false, message: systemConflict };
    if (!(yield* Ref.get(settingsRef)).fireFromOtherApps) return { available: true, message: null };
    if (mode === "unavailable" && isModifierPairShortcut(shortcut)) {
      return { available: true, message: null };
    }
    if (mode === "portal" && niriSocketPath()) {
      return {
        available: false,
        message: "Configure the capture shortcut in your Niri config, not in T3 Code.",
      };
    }
    if (mode === "portal" && isHyprlandCaptureSession()) {
      return {
        available: false,
        message: "Change the capture binding in your Hyprland config, then save it.",
      };
    }
    if (isModifierPairShortcut(shortcut)) {
      if (mode === "portal") {
        return { available: true, message: WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE };
      }
      const available = yield* Effect.tryPromise({
        try: () =>
          startPairShortcutProcess(
            snapShotShortcutModifierPair(shortcut),
            () => undefined,
            () => undefined,
          ),
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) => Effect.sync(stop)),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      return {
        available,
        message: available
          ? observedPairMessage(shortcut, environment.platform)
          : snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
      };
    }
    if (mode === "portal") {
      return yield* Effect.try({
        try: () => portalShortcutTrigger(shortcut),
        catch: shortcutFailure,
      }).pipe(
        Effect.match({
          onSuccess: () => ({
            available: true,
            message: "Your desktop will confirm this shortcut when you save it.",
          }),
          onFailure: (error) => ({
            available: false,
            message: error.cause instanceof Error ? error.cause.message : "Unsupported shortcut.",
          }),
        }),
      );
    }
    const accelerator = toElectronAccelerator(shortcut);
    const available =
      registeredAccelerator === accelerator
        ? { available: true, message: null }
        : probeGlobalShortcut(accelerator);
    return available;
  });

  const applySettings = Effect.fn("desktop.snapShot.applySettings")(function* (
    settings: ClientSettings,
    forceShortcut = false,
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    yield* Ref.set(settingsRef, settings);
    if (!settings.fireScreenshot) {
      for (const pending of inFlight.values()) pending.disabled = true;
    }

    const mode = captureMode(environment.platform);
    const shortcut = settings.snapShotShortcut;
    if (
      settings.fireScreenshot &&
      settings.snapShotIncludeAccessibility &&
      mode !== "unavailable" &&
      (environment.platform !== "darwin" ||
        (Electron.systemPreferences.getMediaAccessStatus("screen") === "granted" &&
          Electron.systemPreferences.isTrustedAccessibilityClient(false)))
    ) {
      accessibilityProcessPool.warm();
    } else {
      accessibilityProcessPool.cool();
    }
    if (settings.fireScreenshot && environment.platform === "win32") {
      regionSnapShotPool.warm();
    } else {
      regionSnapShotPool.cool();
    }
    // Unrelated settings saves must not uninstall the keyboard hook or drop an approved portal session.
    const shortcutInputsChanged =
      settings.fireFromOtherApps !== previousSettings.fireFromOtherApps ||
      !sameSnapShotShortcut(shortcut, previousSettings.snapShotShortcut);
    const portalShortcutUnchanged =
      portalShortcut !== undefined &&
      settings.fireFromOtherApps &&
      previousSettings.fireFromOtherApps &&
      (isHyprlandCaptureSession() ||
        (!isModifierPairShortcut(shortcut) &&
          !isModifierPairShortcut(previousSettings.snapShotShortcut) &&
          toElectronAccelerator(shortcut) ===
            toElectronAccelerator(previousSettings.snapShotShortcut)));
    if (!forceShortcut && (portalShortcutUnchanged || (initialized && !shortcutInputsChanged))) {
      yield* Ref.update(stateRef, (state) => ({ ...state, shortcut }));
      return;
    }
    initialized = true;
    releaseShortcut();
    shortcutVerified = false;
    const generation = shortcutGeneration;
    const onCurrentShortcut = () =>
      runPromise(captureFromShortcut(generation)).catch(() => undefined);
    const shortcutIssue = isModifierPairShortcut(shortcut)
      ? mode === "unavailable"
        ? "Choose a shortcut with a letter or number to use it outside T3 Code."
        : null
      : snapShotShortcutSystemConflict(shortcut);
    const unsupportedMessage =
      mode === "unavailable"
        ? environment.platform === "linux"
          ? "Screenshots require a Wayland session. X11 capture is not supported."
          : "Screenshots are not supported on this platform."
        : null;
    if (!settings.fireFromOtherApps || shortcutIssue) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: settings.fireFromOtherApps ? shortcutIssue : null,
        message: unsupportedMessage,
      });
      return;
    }

    if (mode === "portal" && niriSocketPath()) {
      const registered = yield* Effect.tryPromise({
        try: async () => {
          const { startNiriCaptureShortcut } = await import("./NiriCaptureShortcut.ts");
          return startNiriCaptureShortcut(linuxAppId, onCurrentShortcut, () => {
            if (generation !== shortcutGeneration) return;
            void runPromise(
              setShortcutFailure("The Niri capture endpoint disconnected. Restart T3 Code."),
            ).catch(() => undefined);
          });
        },
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) =>
          Effect.sync(() => {
            stopShiftShortcut = stop;
          }),
        ),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      yield* Ref.set(stateRef, {
        mode,
        linuxBackend: "niri",
        shortcut,
        shortcutRegistered: false,
        shortcutBinding: niriCaptureBinding(linuxAppId),
        shortcutConfigPath: niriCaptureConfigPath(home),
        shortcutActionRegistered: registered,
        shortcutMessage: registered
          ? "Set up the shortcut to add it to your Niri config."
          : "Could not start the Niri capture endpoint. Another T3 Code instance may be using it.",
        message: null,
      });
      return;
    }
    const hyprland = mode === "portal" && isHyprlandCaptureSession();
    if (mode === "portal" && isModifierPairShortcut(shortcut) && !hyprland) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE,
        message: null,
      });
      return;
    }
    if (mode === "portal" && (!isModifierPairShortcut(shortcut) || hyprland)) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: null,
        message: null,
      });
      yield* Effect.tryPromise({
        try: async () => {
          const { PortalCaptureShortcut } = await import("./PortalCaptureShortcut.ts");
          return new PortalCaptureShortcut(
            linuxAppId,
            isModifierPairShortcut(shortcut)
              ? {
                  key: "2",
                  ctrlKey: true,
                  modKey: false,
                  altKey: false,
                  shiftKey: true,
                  metaKey: false,
                }
              : shortcut,
            onCurrentShortcut,
            () => {
              if (generation !== shortcutGeneration) return;
              shortcutVerified = false;
              void runPromise(shortcutChanged).catch(() => undefined);
            },
            undefined,
            hyprland,
          );
        },
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((registration) =>
          Effect.sync(() => {
            portalShortcut = registration;
          }),
        ),
        Effect.catch((error) =>
          Ref.update(stateRef, (state) => ({
            ...state,
            shortcutMessage:
              error.cause instanceof Error
                ? error.cause.message
                : "Could not connect to your desktop's shortcut service.",
          })),
        ),
      );
      return;
    }

    let registered = false;
    if (isModifierPairShortcut(shortcut)) {
      registered = yield* Effect.tryPromise({
        try: () =>
          startPairShortcutProcess(
            snapShotShortcutModifierPair(shortcut),
            onCurrentShortcut,
            () => {
              if (generation !== shortcutGeneration) return;
              void pipe(
                snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
                setShortcutFailure,
                runPromise,
              ).catch(() => undefined);
            },
          ),
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) =>
          Effect.sync(() => {
            stopShiftShortcut = stop;
          }),
        ),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    } else {
      const accelerator = toElectronAccelerator(shortcut);
      registered = Electron.globalShortcut.register(accelerator, onCurrentShortcut);
      if (registered) registeredAccelerator = accelerator;
    }

    yield* Ref.set(stateRef, {
      mode,
      shortcut,
      shortcutRegistered: registered,
      message: unsupportedMessage,
      shortcutMessage: registered
        ? isModifierPairShortcut(shortcut)
          ? observedPairMessage(shortcut, environment.platform)
          : null
        : snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
    });
  });

  const setShortcutSuppressed = (suppressed: boolean) =>
    Effect.sync(() => {
      shortcutSuppressed = suppressed;
    });

  const configure = Effect.fn("desktop.snapShot.configure")(function* (settings: ClientSettings) {
    const generation = shortcutGeneration;
    const notify = initialized;
    yield* applySettings(settings);
    if (notify && generation !== shortcutGeneration) yield* shortcutChanged;
  }, configurationMutex.withPermits(1));

  const requestPermissions = Effect.fn("desktop.snapShot.requestPermissions")(function* (
    includeAccessibility: boolean,
  ) {
    if (environment.platform !== "darwin") return;
    const owner = Electron.BrowserWindow.getFocusedWindow();
    yield* Effect.promise(() => requestMacSnapShotPermissions(includeAccessibility));
    if (Electron.systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      yield* permissions.showHelper("screen-recording", owner);
    } else if (
      includeAccessibility &&
      !Electron.systemPreferences.isTrustedAccessibilityClient(false)
    ) {
      yield* Effect.promise(() =>
        Electron.shell
          .openExternal(MAC_PERMISSION_SETTINGS_URLS.accessibility)
          .catch(() => undefined),
      );
      yield* permissions.showHelper("accessibility", owner);
    }
  }, configurationMutex.withPermits(1));

  const setup = Effect.fn("desktop.snapShot.setup")(function* (action: DesktopSnapShotSetupAction) {
    if (action === "test-mac-capture") {
      if (environment.platform !== "darwin")
        return yield* new DesktopSnapShotSetupError({ action, reason: "unsupported-session" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-snapshot-test-" })
            .pipe(
              Effect.mapError(
                (cause) => new DesktopSnapShotSetupError({ action, reason: "setup-failed", cause }),
              ),
            );
          const active = yield* Effect.tryPromise({
            try: () => activeWindow("darwin"),
            catch: (cause) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "setup-failed",
                step: "find-window",
                ...macCommandFailure(cause),
                appName: environment.displayName,
                cause,
              }),
          });
          if (!active)
            return yield* new DesktopSnapShotSetupError({
              action,
              reason: "setup-failed",
              step: "find-window",
              status: "missing",
            });
          yield* Effect.tryPromise({
            try: () =>
              captureMacWindowSnapshot(
                active,
                path.join(directory, "test.png"),
                snapShotThumbnailSize(active),
              ),
            catch: (cause) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "setup-failed",
                step: "capture-window",
                ...macCommandFailure(cause),
                appName: environment.displayName,
                cause,
              }),
          });
        }),
      );
      return;
    } else if (action === "install-kde-helper" || action === "remove-kde-helper") {
      if (captureMode(environment.platform) !== "portal" || !isKdeCaptureSession())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: () => new KdeCaptureSetup(kdeCapturePaths).perform(action),
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    } else if (action === "install-hyprland-helper" || action === "remove-hyprland-helper") {
      if (captureMode(environment.platform) !== "portal" || !isHyprlandCaptureSession())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: () => new HyprlandCaptureSetup(hyprlandCapturePaths).perform(action),
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    } else if (action === "allow-screen-recording" || action === "allow-accessibility") {
      if (environment.platform !== "darwin")
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      const owner = Electron.BrowserWindow.getFocusedWindow();
      if (action === "allow-accessibility") {
        const granted = Electron.systemPreferences.isTrustedAccessibilityClient(true);
        if (!granted && environment.isPackaged) {
          yield* Effect.promise(() =>
            Electron.shell
              .openExternal(MAC_PERMISSION_SETTINGS_URLS.accessibility)
              .catch(() => undefined),
          );
        }
      } else yield* Effect.promise(requestMacScreenCapturePermission);
      yield* permissions.showHelper(
        action === "allow-accessibility" ? "accessibility" : "screen-recording",
        owner,
      );
    } else if (action !== "retry-shortcut") {
      if (!hasGnomeSetup())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: async () => {
          const { GnomeCaptureSetup } = await import("./GnomeCaptureSetup.ts");
          const setup = new GnomeCaptureSetup(gnomeSetupPaths);
          try {
            await setup.perform(action);
          } finally {
            setup.close();
          }
        },
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    }
    if (action === "retry-shortcut") {
      const currentPortal = portalShortcut;
      if (currentPortal?.hasSession && !currentPortal.state.shortcutPending) {
        yield* Effect.tryPromise({
          try: () => currentPortal.configure(),
          catch: shortcutFailure,
        }).pipe(
          Effect.mapError(
            (error) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "shortcut-permissions",
                cause: error.cause,
              }),
          ),
        );
      } else {
        yield* applySettings(yield* Ref.get(settingsRef), true);
        yield* shortcutChanged;
      }
    }
  }, configurationMutex.withPermits(1));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      releaseShortcut();
      closeLinuxFeedback();
      accessibilityProcessPool.close();
      regionSnapShotPool.close();
    }),
  );

  const configDesktop = Effect.fn("desktop.snapShot.configDesktop")(function* (
    action: "preview-config" | "apply-config",
  ) {
    if (captureMode(environment.platform) === "portal") {
      if (niriSocketPath()) return "niri" as const;
      if (isHyprlandCaptureSession()) return "hyprland" as const;
    }
    return yield* new DesktopSnapShotSetupError({
      action,
      reason: "unsupported-session",
    });
  });
  const previewConfig = Effect.fn("desktop.snapShot.previewConfig")(function* (
    request: DesktopCaptureConfigRequest,
    selectedPath?: string,
  ) {
    const desktop = yield* configDesktop("preview-config");
    return yield* Effect.tryPromise({
      try: async () => {
        const configPath =
          selectedPath ??
          (desktop === "niri"
            ? niriCaptureConfigPath(home)
            : (await hyprlandCaptureShortcut(linuxAppId, home)).shortcutConfigPath);
        return shortcutConfig.preview({ desktop, path: configPath, appId: linuxAppId }, request);
      },
      catch: (cause) =>
        new DesktopSnapShotSetupError({
          action: "preview-config",
          reason: "setup-failed",
          cause,
        }),
    });
  });
  const applyConfig = Effect.fn("desktop.snapShot.applyConfig")(function* (previewId: string) {
    const desktop = yield* configDesktop("apply-config");
    const result = yield* Effect.tryPromise({
      try: () => shortcutConfig.apply(previewId, desktop),
      catch: (cause) =>
        new DesktopSnapShotSetupError({
          action: "apply-config",
          reason: "setup-failed",
          cause,
        }),
    });
    if (result.backupPath) shortcutVerified = false;
    return result;
  });

  return DesktopSnapShot.of({
    initialize: configurationMutex.withPermits(1)(
      startupReady.close.pipe(
        Effect.andThen(cleanCaptures(legacyDirectory, true)),
        Effect.andThen(cleanCaptures(captureDirectory, false)),
        Effect.andThen(clientSettings.get),
        Effect.flatMap((stored) =>
          applySettings(Option.getOrElse(stored, () => DEFAULT_CLIENT_SETTINGS)),
        ),
        Effect.ignore,
        Effect.ensuring(startupReady.open),
      ),
    ),
    configure,
    requestPermissions,
    setup,
    previewConfig,
    applyConfig,
    state: startupReady.whenOpen(Ref.get(stateRef)).pipe(
      Effect.flatMap((state) =>
        state.mode === "portal"
          ? Effect.tryPromise({
              try: async () => {
                const { getLinuxCaptureSupport } = await import("./LinuxSnapShot.ts");
                return getLinuxCaptureSupport(linuxAppId);
              },
              catch: (cause) => new DesktopSnapShotError({ operation: "unsupported", cause }),
            }).pipe(
              Effect.map((support) => ({ ...state, ...support, message: null })),
              Effect.catch((error) =>
                Effect.succeed({
                  ...state,
                  message:
                    error.cause instanceof Error
                      ? error.cause.message
                      : "Could not check desktop capture support. Check your desktop session and try again.",
                }),
              ),
            )
          : environment.platform === "darwin"
            ? Effect.gen(function* () {
                const settings = yield* Ref.get(settingsRef);
                const macPermissions = currentMacPermissions();
                const message = settings.fireScreenshot
                  ? macPermissionMessage(macPermissions, settings.snapShotIncludeAccessibility)
                  : null;
                return { ...state, macPermissions, message };
              })
            : Effect.succeed(
                environment.platform === "win32" ? { ...state, windows: true } : state,
              ),
      ),
      Effect.flatMap((state) =>
        Effect.gen(function* () {
          const linuxDesktop =
            state.mode === "portal"
              ? (hostEnv.XDG_CURRENT_DESKTOP ?? "")
                  .toLowerCase()
                  .split(":")
                  .find(
                    (name) =>
                      name === "gnome" || name === "kde" || name === "niri" || name === "hyprland",
                  )
              : undefined;
          const gnomeExtension = hasGnomeSetup()
            ? yield* Effect.promise(async () => {
                const { GnomeCaptureSetup } = await import("./GnomeCaptureSetup.ts");
                const setup = new GnomeCaptureSetup(gnomeSetupPaths);
                try {
                  return await setup.state();
                } finally {
                  setup.close();
                }
              })
            : undefined;
          const kdeHelper =
            state.linuxBackend === "kde"
              ? yield* Effect.promise(() => new KdeCaptureSetup(kdeCapturePaths).state())
              : undefined;
          const hyprlandHelper =
            state.linuxBackend === "hyprland"
              ? yield* Effect.promise(() => new HyprlandCaptureSetup(hyprlandCapturePaths).state())
              : undefined;
          const hyprlandShortcut =
            state.linuxBackend === "hyprland"
              ? yield* Effect.promise(() => hyprlandCaptureShortcut(linuxAppId, home))
              : undefined;
          return {
            ...state,
            ...portalShortcut?.state,
            ...(linuxDesktop ? { linuxDesktop } : {}),
            ...(gnomeExtension ? { gnomeExtension } : {}),
            ...(hyprlandHelper
              ? {
                  hyprlandHelper,
                  linuxFeedbackAvailable:
                    hyprlandHelper.status === "ready" && hyprlandHelper.feedbackAvailable === true,
                }
              : {}),
            ...hyprlandShortcut,
            ...(state.linuxBackend === "niri"
              ? { shortcutConfigPath: niriCaptureConfigPath(home) }
              : {}),
            ...(kdeHelper
              ? {
                  kdeHelper,
                  linuxFeedbackAvailable:
                    kdeHelper.status === "ready" && kdeHelper.feedbackAvailable === true,
                }
              : {}),
            shortcutVerified,
          };
        }),
      ),
    ),
    checkShortcut,
    setShortcutSuppressed,
    requestFireCapture: startupReady.whenOpen(requestFireCapture),
    listPending: fileSystem.readDirectory(captureDirectory).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(cause),
      }),
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => name.endsWith(".json") && !name.endsWith(".json.tmp")),
          (name) =>
            fileSystem.readFileString(path.join(captureDirectory, name)).pipe(
              Effect.flatMap(decodePendingCaptureJson),
              Effect.orElseSucceed(() => undefined),
            ),
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map((captures) =>
        captures
          .filter((capture) => capture !== undefined)
          .sort((left, right) => left.source.capturedAt.localeCompare(right.source.capturedAt)),
      ),
      Effect.mapError((cause) => new DesktopSnapShotError({ operation: "list-pending", cause })),
    ),
    read: Effect.fn("DesktopSnapShot.read")(
      function* (id) {
        const metadata = yield* fileSystem
          .readFileString(path.join(captureDirectory, `${id}.json`))
          .pipe(Effect.flatMap(decodePendingCaptureJson));
        const png = yield* fileSystem.readFile(path.join(captureDirectory, `${id}.png`));
        return {
          ...metadata,
          dataUrl: `data:image/png;base64,${Base64.encode(png)}`,
        };
      },
      (effect, id) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new DesktopSnapShotError({ operation: "read", captureId: id, cause }),
          ),
        ),
    ),
    discard: discardCapture,
    acknowledge: removeCapture,
  });
});

export const layer = Layer.effect(DesktopSnapShot, make);
