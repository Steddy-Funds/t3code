import { DesktopFirePanelBounds, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import {
  firePanelFor,
  getFireFrontmostState as readFrontmost,
} from "../../fire/DesktopFirePanel.ts";
import { isSameOriginRendererNavigation } from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const bounds = DesktopFirePanelBounds.check(
  Schema.makeFilter(
    ({ width, height }) =>
      Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0,
  ),
);

const trustedPanel = Effect.fn("desktop.ipc.firePanel.trustedPanel")(function* (
  channel: string,
  event: DesktopIpc.DesktopIpcInvokeEvent | undefined,
) {
  const main = yield* (yield* ElectronWindow.ElectronWindow).main;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (
    !event ||
    Option.isNone(main) ||
    main.value.isDestroyed() ||
    main.value.webContents.id !== event.sender.id ||
    !event.senderFrame ||
    main.value.webContents.mainFrame !== event.senderFrame ||
    !isSameOriginRendererNavigation({
      applicationUrl: getDesktopUrl(environment.isDevelopment),
      navigationUrl: main.value.webContents.mainFrame.url,
    })
  ) {
    return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({ channel });
  }
  const panel = firePanelFor(main.value);
  if (!panel) return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({ channel });
  return { main: main.value, panel };
});

export const allowFirePanel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ALLOW_FIRE_PANEL_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.firePanel.allow")(function* (name, event) {
    const { panel } = yield* trustedPanel(IpcChannels.ALLOW_FIRE_PANEL_CHANNEL, event);
    yield* Effect.promise(() => panel.allow(name));
  }),
});

export const showFirePanel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SHOW_FIRE_PANEL_CHANNEL,
  payload: Schema.Struct({ name: TrimmedNonEmptyString, bounds: Schema.optional(bounds) }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.firePanel.show")(function* (input, event) {
    const { panel } = yield* trustedPanel(IpcChannels.SHOW_FIRE_PANEL_CHANNEL, event);
    yield* Effect.promise(() => panel.show(input.name, input.bounds));
  }),
});

export const resizeFirePanel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESIZE_FIRE_PANEL_CHANNEL,
  payload: Schema.Struct({ name: TrimmedNonEmptyString, bounds }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.firePanel.resize")(function* (input, event) {
    const { panel } = yield* trustedPanel(IpcChannels.RESIZE_FIRE_PANEL_CHANNEL, event);
    panel.resize(input.name, input.bounds);
  }),
});

export const hideFirePanel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HIDE_FIRE_PANEL_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.firePanel.hide")(function* (name, event) {
    const { panel } = yield* trustedPanel(IpcChannels.HIDE_FIRE_PANEL_CHANNEL, event);
    panel.hide(name);
  }),
});

export const getFireFrontmostState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_FIRE_FRONTMOST_STATE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Struct({ inFront: Schema.Boolean }),
  handler: Effect.fn("desktop.ipc.firePanel.frontmost")(function* (_input, event) {
    const { main } = yield* trustedPanel(IpcChannels.GET_FIRE_FRONTMOST_STATE_CHANNEL, event);
    return yield* Effect.promise(() => readFrontmost(main));
  }),
});
