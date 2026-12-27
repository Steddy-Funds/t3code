import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { installFirePanel } from "../../fire/DesktopFirePanel.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as FirePanel from "./firePanel.ts";

const isUntrusted = Schema.is(DesktopIpc.DesktopIpcUntrustedSenderError);

it.effect("accepts Fire commands only from the main frame on the desktop origin", () =>
  Effect.gen(function* () {
    const frame = { url: "t3code://app/thread/123" };
    const sender = { id: 1 };
    const main = {
      isDestroyed: () => false,
      isFocused: () => true,
      on: vi.fn(),
      webContents: { ...sender, mainFrame: frame },
    } as unknown as Electron.BrowserWindow;
    const fire = installFirePanel(main, "linux", new Map(), () => undefined);
    const layer = Layer.merge(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.succeed(ElectronWindow.ElectronWindow, {
        main: Effect.succeedSome(main),
      } as ElectronWindow.ElectronWindow["Service"]),
    );
    const name = "t3-fire-panel";
    const bounds = { width: 600, height: 220 };
    const event = { sender, senderFrame: frame };
    const details = { frameName: name, url: "about:blank" } as Electron.HandlerDetails;
    yield* Effect.gen(function* () {
      for (const [method, payload] of [
        [FirePanel.allowFirePanel, name],
        [FirePanel.showFirePanel, { name }],
        [FirePanel.resizeFirePanel, { name, bounds }],
        [FirePanel.hideFirePanel, name],
        [FirePanel.getFireFrontmostState, undefined],
      ] as const) {
        for (const invalid of [
          undefined,
          { sender: { id: 2 }, senderFrame: frame },
          { sender, senderFrame: { ...frame } },
        ]) {
          const error = yield* Effect.result(method.handler(payload, invalid));
          assert.isTrue(Result.isFailure(error) && isUntrusted(error.failure));
        }
        frame.url = "https://example.com/";
        const error = yield* Effect.result(method.handler(payload, event));
        assert.isTrue(Result.isFailure(error) && isUntrusted(error.failure));
        frame.url = "t3code://app/";
      }
      assert.isFalse(fire.admit(details));
      yield* FirePanel.allowFirePanel.handler(name, event);
      assert.isTrue(fire.admit(details));
      assert.deepEqual(yield* FirePanel.getFireFrontmostState.handler(undefined, event), {
        inFront: true,
      });
      for (const height of [0, -1, Infinity, NaN]) {
        assert.isTrue(
          yield* Effect.isFailure(
            FirePanel.resizeFirePanel.handler({ name, bounds: { ...bounds, height } }, event),
          ),
        );
      }
    }).pipe(Effect.provide(layer));
  }),
);
