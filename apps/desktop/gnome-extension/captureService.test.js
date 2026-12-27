import { expect, it } from "vite-plus/test";
import { CaptureService, CLIENT_NAMES } from "./captureService.js";

function fixture(overrides = {}) {
  let snapshots = 0;
  const options = {
    getNameOwner: async (name) => (name === CLIENT_NAMES[0] ? ":1.23" : null),
    isAvailable: () => true,
    takeSnapshot: async () => {
      snapshots++;
      return "pixels";
    },
    ...overrides,
  };
  return { service: new CaptureService(options), snapshots: () => snapshots };
}

it("rejects other clients before looking at the active window", async () => {
  const { service, snapshots } = fixture();
  await expect(service.capture(":1.99")).rejects.toThrow("Only T3 Code");
  expect(snapshots()).toBe(0);
  expect(await service.capture(":1.23")).toBe("pixels");
});

it("rejects locked and non-Wayland sessions without taking a screenshot", async () => {
  const { service, snapshots } = fixture({ isAvailable: () => false });
  await expect(service.capture(":1.23")).rejects.toThrow("unavailable");
  expect(snapshots()).toBe(0);
});

it("prepares focus only after pixels and identity have been captured", async () => {
  const events = [];
  const snapshot = { png: "pixels", metadata: "captured-window" };
  const { service } = fixture({
    getProcessId: async () => {
      events.push("caller-pid");
      return 42;
    },
    takeSnapshot: async () => {
      events.push("snapshot");
      return snapshot;
    },
    beginFeedback: (sender, pid) => {
      expect([sender, pid]).toEqual([":1.23", 42]);
      events.push("feedback");
      return true;
    },
  });
  expect(await service.capture(":1.23", true)).toEqual(snapshot);
  expect(events).toEqual(["caller-pid", "snapshot", "feedback"]);
});
