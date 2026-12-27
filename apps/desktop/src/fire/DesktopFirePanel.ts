import type { DesktopFirePanelBounds } from "@t3tools/contracts";
import * as Electron from "electron";

import {
  loadWindowsForegroundApi,
  type WindowsForegroundApi,
} from "../electron/WindowsForeground.ts";
import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";

export const firePanelOptions = {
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
} satisfies Electron.BrowserWindowConstructorOptions;

async function loadMacFrontmostPid() {
  const koffi = await import("koffi");
  const objc = koffi.load("/usr/lib/libobjc.A.dylib");
  const getClass = objc.func("void *objc_getClass(const char *)");
  const selector = objc.func("void *sel_registerName(const char *)");
  const send = objc.func("void *objc_msgSend(void *, void *)");
  const sendPid = objc.func("int objc_msgSend(void *, void *)");
  const workspace = send(getClass("NSWorkspace"), selector("sharedWorkspace"));
  const frontmost = selector("frontmostApplication");
  const pid = selector("processIdentifier");
  return (): number => sendPid(send(workspace, frontmost), pid);
}

let macFrontmostPid: ReturnType<typeof loadMacFrontmostPid> | undefined;

type WindowsFocus = Pick<WindowsForegroundApi, "getForegroundWindow" | "setForegroundWindow">;

const nativeHost = {
  async macPid() {
    macFrontmostPid ??= loadMacFrontmostPid();
    return (await macFrontmostPid)();
  },
  windowsFocus: (): Promise<WindowsFocus> => loadWindowsForegroundApi(),
  workArea(current?: Electron.Rectangle) {
    return current
      ? Electron.screen.getDisplayMatching(current).workArea
      : Electron.screen.getDisplayNearestPoint(Electron.screen.getCursorScreenPoint()).workArea;
  },
};

const panels = new WeakMap<Electron.BrowserWindow, ReturnType<typeof installFirePanel>>();

export function firePanelFor(main: Electron.BrowserWindow) {
  return panels.get(main);
}

export async function getFireFrontmostState(main: Electron.BrowserWindow) {
  const controller = firePanelFor(main);
  if (!controller || main.isDestroyed()) return { inFront: false };
  return { inFront: await controller.inFront() };
}

function position(
  panel: Electron.BrowserWindow,
  size: DesktopFirePanelBounds,
  workArea: Electron.Rectangle,
) {
  const current = panel.getBounds();
  const width = Math.min(Math.ceil(size.width), workArea.width);
  const height = Math.min(Math.ceil(size.height), workArea.height);
  const x = workArea.x + Math.floor((workArea.width - width) / 2);
  const y = workArea.y + Math.floor((workArea.height - height) / 2);
  if (x !== current.x || y !== current.y || width !== current.width || height !== current.height) {
    panel.setBounds({ x, y, width, height }, false);
  }
}

export function installFirePanel(
  main: Electron.BrowserWindow,
  platform: NodeJS.Platform,
  threadPopouts: ReadonlyMap<string, Electron.BrowserWindow>,
  afterShow: (panel: Electron.BrowserWindow) => Promise<void> | undefined,
  host = nativeHost,
) {
  let allowed: string | undefined;
  let opening: string | undefined;
  let current: { name: string; panel: Electron.BrowserWindow } | undefined;
  let windows: WindowsFocus | undefined;
  let previousWindow: bigint | undefined;
  let previouslyInFront = false;
  let held = false;

  function hold(needed: boolean) {
    if (held === needed || main.isDestroyed()) return;
    held = needed;
    holdBackgroundThrottlingOff(main.webContents, "fire-panel", needed);
  }

  function livePanel(name?: string) {
    if (!current || (name !== undefined && current.name !== name)) return undefined;
    return current.panel.isDestroyed() ? undefined : current.panel;
  }

  function destroyPanel() {
    const panel = livePanel();
    current = undefined;
    previousWindow = undefined;
    panel?.destroy();
  }

  main.on("focus", () => {
    if (!livePanel()?.isVisible()) hold(false);
  });

  function appWindowFocused() {
    if (main.isDestroyed()) return false;
    if (livePanel()?.isFocused()) return previouslyInFront;
    if (main.isFocused()) return true;
    for (const popout of threadPopouts.values()) {
      if (!popout.isDestroyed() && popout.isFocused()) return true;
    }
    return false;
  }

  function rememberForeground(panel: Electron.BrowserWindow) {
    if (platform === "darwin" || panel.isFocused()) return;
    if (windows) {
      const handle = panel.getNativeWindowHandle();
      const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
      const foreground = windows.getForegroundWindow();
      if (foreground === hwnd) return;
      previousWindow = foreground;
    }
    previouslyInFront = appWindowFocused();
  }

  function hide(name?: string) {
    const panel = livePanel(name);
    if (!panel?.isVisible()) return false;
    if (previousWindow && panel.isFocused()) windows?.setForegroundWindow(previousWindow);
    previousWindow = undefined;
    panel.hide();
    if (!main.isDestroyed() && main.isFocused()) hold(false);
    return true;
  }

  const controller = {
    livePanel,
    async inFront() {
      if (platform !== "darwin") return appWindowFocused();
      const pid = await host.macPid().catch(() => undefined);
      return pid === process.pid;
    },
    async allow(name: string) {
      allowed = name;
      if (platform === "win32" && !windows) {
        windows = await host.windowsFocus().catch(() => undefined);
      }
    },
    admit({ url, frameName }: Electron.HandlerDetails) {
      if (url !== "about:blank" || allowed !== frameName) return false;
      allowed = undefined;
      opening = frameName;
      return true;
    },
    attach(panel: Electron.BrowserWindow, name: string) {
      if (name !== opening) return false;
      opening = undefined;
      destroyPanel();
      current = { panel, name };
      if (platform !== "darwin") panel.setSkipTaskbar(true);
      panel.setAlwaysOnTop(true, "floating");
      panel.webContents.setBackgroundThrottling(false);
      panel.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      panel.webContents.on("will-navigate", (event) => event.preventDefault());
      panel.webContents.on("will-attach-webview", (event) => event.preventDefault());
      panel.once("closed", () => {
        if (current?.panel !== panel) return;
        current = undefined;
        previousWindow = undefined;
        if (!main.isDestroyed() && main.isFocused()) hold(false);
      });
      hold(true);
      return true;
    },
    async show(name: string, bounds?: DesktopFirePanelBounds) {
      const panel = livePanel(name);
      if (!panel) return;
      if (allowed === name) allowed = undefined;
      hold(true);
      rememberForeground(panel);
      position(panel, bounds ?? panel.getBounds(), host.workArea());
      panel.show();
      await afterShow(panel);
    },
    resize(name: string, bounds: DesktopFirePanelBounds) {
      const panel = livePanel(name);
      if (panel) position(panel, bounds, host.workArea(panel.getBounds()));
    },
    hide,
    reset() {
      allowed = undefined;
      opening = undefined;
      destroyPanel();
      hold(false);
    },
  };
  panels.set(main, controller);
  return controller;
}
