import * as NodeEvents from "node:events";
import type * as Electron from "electron";
import { expect, it, vi } from "vite-plus/test";

import { getFireFrontmostState, installFirePanel } from "./DesktopFirePanel.ts";
import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";

function makeWindow() {
  let visible = false;
  let bounds = { x: 0, y: 0, width: 800, height: 600 };
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    isDestroyed: vi.fn(() => false),
    getNativeWindowHandle: () => Buffer.from([77, 0, 0, 0]),
    setSkipTaskbar: vi.fn(),
    isFocused: vi.fn(() => visible),
    isVisible: vi.fn(() => visible),
    getBounds: () => bounds,
    setBounds: vi.fn((next: Electron.Rectangle) => {
      bounds = next;
    }),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    show: vi.fn(() => {
      visible = true;
    }),
    hide: vi.fn(() => {
      visible = false;
    }),
    focus: vi.fn(),
    destroy: vi.fn(),
    webContents: Object.assign(new NodeEvents.EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      setBackgroundThrottling: vi.fn(),
    }),
  });
  return window as unknown as Electron.BrowserWindow;
}

async function setup(platform: NodeJS.Platform) {
  const main = makeWindow();
  const panel = makeWindow();
  const popout = makeWindow();
  const afterShow = vi.fn(async (shown: Electron.BrowserWindow) => {
    expect(shown.isVisible()).toBe(true);
  });
  const pid = vi.fn<() => number>();
  const foreground = vi.fn(() => 75n);
  const restore = vi.fn<() => boolean>();
  const fire = installFirePanel(main, platform, new Map([["thread", popout]]), afterShow, {
    macPid: async () => pid(),
    windowsFocus: async () => ({ getForegroundWindow: foreground, setForegroundWindow: restore }),
    workArea: () => ({ x: -1200, y: 20, width: 1200, height: 800 }),
  });
  const name = "panel";
  await fire.allow(name);
  fire.admit({ url: "about:blank", frameName: name } as Electron.HandlerDetails);
  fire.attach(panel, name);
  return { main, panel, popout, fire, name, afterShow, pid, restore, foreground };
}

it("places and resizes a reusable panel in a single step without revealing the hidden main window", async () => {
  const { main, panel, fire, name, afterShow } = await setup("linux");
  await fire.show(name, { width: 600, height: 200 });
  expect(panel.getBounds()).toEqual({ x: -900, y: 320, width: 600, height: 200 });
  expect(afterShow).toHaveBeenCalledWith(panel);
  fire.resize(name, { width: 600, height: 200 });
  expect(panel.setBounds).toHaveBeenCalledTimes(1);
  fire.resize(name, { width: 1400, height: 299.5 });
  expect(panel.getBounds()).toEqual({ x: -1200, y: 270, width: 1200, height: 300 });
  expect(panel.show).toHaveBeenCalledTimes(1);
  expect(fire.hide("other")).toBe(false);
  expect(fire.hide(name)).toBe(true);
  expect(fire.hide()).toBe(false);
  expect(panel.isVisible()).toBe(false);
  expect(panel.destroy).not.toHaveBeenCalled();
  expect(panel.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
  holdBackgroundThrottlingOff(main.webContents, "thread-popouts", false);
  expect(main.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
  await fire.show(name);
  expect(panel.isVisible()).toBe(true);
  expect(main.show).not.toHaveBeenCalled();
  expect(main.focus).not.toHaveBeenCalled();
  fire.hide();
  main.emit("focus");
  expect(main.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
});

it("admits a replacement before the old panel finishes closing", async () => {
  const { main, fire, panel, name } = await setup("linux");
  const details = { frameName: name, url: "about:blank" } as Electron.HandlerDetails;
  await fire.allow(name);
  expect(fire.admit(details)).toBe(true);
  vi.mocked(panel.isDestroyed).mockReturnValue(true);
  vi.mocked(panel.isVisible).mockImplementation(() => {
    throw new Error("Object has been destroyed");
  });
  main.emit("focus");
  const replacement = makeWindow();
  fire.attach(replacement, name);
  panel.emit("closed");
  expect(panel.destroy).not.toHaveBeenCalled();
  await fire.show(name);
  expect(replacement.isVisible()).toBe(true);
  expect(replacement.setSkipTaskbar).toHaveBeenCalledWith(true);
  vi.mocked(replacement.isDestroyed).mockReturnValue(true);
  fire.reset();
  expect(replacement.destroy).not.toHaveBeenCalled();
});

it("reads the Mac workspace owner even when AppKit gives T3 key focus", async () => {
  const { main, fire, name, pid } = await setup("darwin");
  vi.mocked(main.isFocused).mockReturnValue(true);
  pid.mockReturnValue(process.pid + 1);
  expect(await getFireFrontmostState(main)).toEqual({ inFront: false });
  await fire.show(name);
  expect(await getFireFrontmostState(main)).toEqual({ inFront: false });
  pid.mockReturnValue(process.pid);
  expect(await getFireFrontmostState(main)).toEqual({ inFront: true });
});

it("counts a focused thread popout and remembers the pre-panel focus on Linux", async () => {
  const { main, popout, fire, name } = await setup("linux");
  expect(await getFireFrontmostState(main)).toEqual({ inFront: false });
  popout.show();
  await fire.show(name);
  popout.hide();
  expect(await getFireFrontmostState(main)).toEqual({ inFront: true });
  fire.hide();
  expect(await getFireFrontmostState(main)).toEqual({ inFront: false });
  main.show();
  expect(await getFireFrontmostState(main)).toEqual({ inFront: true });
});

it("returns Windows focus to the prior HWND unless the user switched away", async () => {
  const { fire, name, panel, restore, foreground } = await setup("win32");
  await fire.show(name);
  foreground.mockReturnValueOnce(77n);
  vi.mocked(panel.isFocused).mockReturnValueOnce(false);
  await fire.show(name);
  fire.hide();
  expect(restore).toHaveBeenCalledWith(75n);
  await fire.show(name);
  vi.mocked(panel.isFocused).mockReturnValue(false);
  fire.hide();
  expect(restore).toHaveBeenCalledTimes(1);
});
