import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import {
  previewSnapShotConfig,
  applySnapShotConfig,
  requestFireCapture,
  listPendingCaptures,
  readCapture,
  acknowledgeCapture,
  discardCapture,
} from "./snapShot.ts";

describe("window capture IPC", () => {
  const mainFrame = { url: "t3code://app/thread/123" };
  const trusted = { sender: { id: 7 }, senderFrame: mainFrame };
  const electronWindow = Layer.merge(
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      isDevelopment: false,
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
    Layer.succeed(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome({ isDestroyed: () => false, webContents: { id: 7, mainFrame } }),
    } as ElectronWindow.ElectronWindow["Service"]),
  );
  const configPreview = {
    id: "12345678-1234-1234-1234-123456789abc",
    path: "/config/niri/config.kdl",
    resolvedPath: "/config/niri/config.kdl",
    before: "binds {}\n",
    after: "binds {\n}\n",
    shortcut: "Ctrl+Shift+2",
    operation: "install" as const,
  };
  it.effect(
    "restricts capture access to the main frame and validates capture ids before disk access",
    () => {
      const calls: string[] = [];
      const record = (name: string) =>
        Effect.sync(() => {
          calls.push(name);
        });
      return Effect.gen(function* () {
        for (const event of [
          undefined,
          { sender: { id: 7 } },
          { sender: { id: 7 }, senderFrame: {} },
          { sender: { id: 8 }, senderFrame: mainFrame },
        ]) {
          for (const method of [requestFireCapture, listPendingCaptures]) {
            assert(Exit.isFailure(yield* Effect.exit(method.handler(undefined, event))));
          }
          for (const method of [readCapture, acknowledgeCapture, discardCapture]) {
            assert(Exit.isFailure(yield* Effect.exit(method.handler(configPreview.id, event))));
            assert(Exit.isFailure(yield* Effect.exit(method.handler("../capture", trusted))));
          }
        }
        mainFrame.url = "https://example.com/";
        assert(Exit.isFailure(yield* Effect.exit(requestFireCapture.handler(undefined, trusted))));
        assert(Exit.isFailure(yield* Effect.exit(readCapture.handler(configPreview.id, trusted))));
        mainFrame.url = "t3code://app/";
        assert.deepEqual(calls, []);
        assert.deepEqual(yield* requestFireCapture.handler(undefined, trusted), {
          captureId: configPreview.id,
        });
        assert.deepEqual(yield* listPendingCaptures.handler(undefined, trusted), []);
        yield* acknowledgeCapture.handler(configPreview.id, trusted);
        yield* discardCapture.handler(configPreview.id, trusted);
        assert.deepEqual(calls, ["request", "list", "ack", "discard"]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            electronWindow,
            Layer.succeed(DesktopSnapShot.DesktopSnapShot, {
              requestFireCapture: record("request").pipe(
                Effect.as({ captureId: configPreview.id }),
              ),
              listPending: record("list").pipe(Effect.as([])),
              read: () => record("read"),
              acknowledge: () => record("ack"),
              discard: () => record("discard"),
            } as unknown as DesktopSnapShot.DesktopSnapShot["Service"]),
          ),
        ),
      );
    },
  );

  it.effect("requires a trusted renderer for both config read and write approval", () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const request = { operation: "install" as const, chooseFile: false };
      const untrustedRead = yield* Effect.exit(
        previewSnapShotConfig.handler(request, { sender: { id: 8 } }),
      );
      const untrustedWrite = yield* Effect.exit(
        applySnapShotConfig.handler(configPreview.id, { sender: { id: 8 } }),
      );
      assert(Exit.isFailure(untrustedRead));
      assert(Exit.isFailure(untrustedWrite));
      assert.deepEqual(calls, []);
      yield* previewSnapShotConfig.handler(request, trusted);
      assert.deepEqual(calls, ["read"]);
      yield* applySnapShotConfig.handler(configPreview.id, trusted);
      assert.deepEqual(calls, ["read", configPreview.id]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          electronWindow,
          Layer.succeed(DesktopSnapShot.DesktopSnapShot, {
            previewConfig: () =>
              Effect.sync(() => {
                calls.push("read");
                return configPreview;
              }),
            applyConfig: (id: string) =>
              Effect.sync(() => {
                calls.push(id);
                return { backupPath: null, warning: null };
              }),
          } as unknown as DesktopSnapShot.DesktopSnapShot["Service"]),
          Layer.succeed(
            ElectronDialog.ElectronDialog,
            {} as ElectronDialog.ElectronDialog["Service"],
          ),
        ),
      ),
    );
  });
});
