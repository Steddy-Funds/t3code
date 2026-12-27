import { beforeEach, expect, it, vi } from "vite-plus/test";

const shell = vi.hoisted(() => ({
  windows: [],
  timers: new Map(),
  watchers: new Map(),
  mapped: new Map(),
  next: 1,
  locked: false,
  activate: vi.fn(),
}));
vi.mock("gi://Gio", () => ({
  default: {
    DBus: { session: {} },
    BusNameWatcherFlags: { NONE: 0 },
    bus_watch_name_on_connection: (_bus, name, _flags, _appeared, vanished) => {
      const id = shell.next++;
      shell.watchers.set(id, { name, vanished });
      return id;
    },
    bus_unwatch_name: (id) => shell.watchers.delete(id),
  },
}));
vi.mock("gi://GLib", () => ({
  default: {
    PRIORITY_DEFAULT: 0,
    SOURCE_REMOVE: false,
    timeout_add: (_priority, _ms, callback) => {
      const id = shell.next++;
      shell.timers.set(id, callback);
      return id;
    },
    source_remove: (id) => shell.timers.delete(id),
  },
}));
vi.mock("gi://Meta", () => ({ default: { WindowType: { NORMAL: 0 } } }));
vi.mock("resource:///org/gnome/shell/ui/main.js", () => ({
  sessionMode: {
    get isLocked() {
      return shell.locked;
    },
    isGreeter: false,
  },
  activateWindow: shell.activate,
}));

import { CaptureFeedback } from "./captureFeedback.js";

beforeEach(() => {
  shell.windows = [];
  shell.timers.clear();
  shell.watchers.clear();
  shell.mapped.clear();
  shell.activate.mockClear();
  shell.locked = false;
  Object.assign(globalThis, {
    get_window_actors: () => shell.windows.map((meta_window) => ({ meta_window })),
    get_current_time: () => 123,
    window_manager: {
      connect: (_signal, callback) => {
        const id = shell.next++;
        shell.mapped.set(id, callback);
        return id;
      },
      disconnect: (id) => shell.mapped.delete(id),
    },
  });
});

function target(pid, title) {
  return {
    get_pid: () => pid,
    get_title: () => title,
    get_window_type: () => 0,
  };
}

it("waits for the panel rather than activating the main window or another process", async () => {
  const feedback = new CaptureFeedback();
  feedback.begin(":1.23", 42);
  const title = "Fire and forget";
  shell.windows = [target(99, title), target(42, "T3 Code")];
  await expect(feedback.activate(":1.99", title)).rejects.toThrow("caller");
  const activation = feedback.activate(":1.23", title);
  expect(shell.activate).not.toHaveBeenCalled();
  const panel = target(42, title);
  shell.windows.push(panel);
  for (const mapped of shell.mapped.values()) mapped();
  await activation;
  expect(shell.activate).toHaveBeenCalledWith(panel, 123);
  for (const { vanished } of shell.watchers.values()) vanished();
  expect(shell.watchers.size).toBe(0);
  expect(shell.timers.size).toBe(0);
});
