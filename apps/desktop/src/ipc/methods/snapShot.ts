import {
  DesktopPendingSnapShot,
  DesktopSnapShot as DesktopSnapShotSchema,
  DesktopSnapShotId,
  DesktopSnapShotShortcutAvailability,
  DesktopSnapShotState,
  DesktopSnapShotSetupAction,
  SnapShotShortcut,
  DesktopCaptureConfigRequest,
  DesktopCaptureConfigPreview,
  DesktopCaptureConfigApplied,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import { isSameOriginRendererNavigation } from "../../window/DesktopWindow.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import { m } from "../../i18n/messages.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class SnapShotIpcUnauthorizedSenderError extends Schema.TaggedError<SnapShotIpcUnauthorizedSenderError>()(
  "SnapShotIpcUnauthorizedSenderError",
  {},
) {
  override get message(): string {
    return "Snapshot request was rejected.";
  }
}

const ensureTrustedSnapShotSender = Effect.fn("desktop.ipc.snapShot.ensureTrustedSender")(
  function* (event: DesktopIpc.DesktopIpcInvokeEvent | undefined) {
    const main = yield* (yield* ElectronWindow.ElectronWindow).main;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (
      event?.senderFrame == null ||
      Option.isNone(main) ||
      main.value.isDestroyed() ||
      main.value.webContents.id !== event.sender.id ||
      main.value.webContents.mainFrame !== event.senderFrame ||
      !isSameOriginRendererNavigation({
        applicationUrl: getDesktopUrl(environment.isDevelopment),
        navigationUrl: main.value.webContents.mainFrame.url,
      })
    ) {
      return yield* new SnapShotIpcUnauthorizedSenderError();
    }
    return main.value;
  },
);

export const getSnapShotState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SNAP_SHOT_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopSnapShotState,
  handler: Effect.fn("desktop.ipc.snapShot.getState")(function* (_, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).state;
  }),
});

export const requestSnapShotPermissions = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REQUEST_SNAP_SHOT_PERMISSIONS_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.snapShot.requestPermissions")(
    function* (includeAccessibility, event) {
      yield* ensureTrustedSnapShotSender(event);
      yield* (yield* DesktopSnapShot.DesktopSnapShot).requestPermissions(includeAccessibility);
    },
  ),
});

export const setupSnapShot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SETUP_SNAP_SHOT_CHANNEL,
  payload: DesktopSnapShotSetupAction,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.snapShot.setup")(function* (action, event) {
    yield* ensureTrustedSnapShotSender(event);
    yield* (yield* DesktopSnapShot.DesktopSnapShot).setup(action);
  }),
});

export const previewSnapShotConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_SNAP_SHOT_CONFIG_CHANNEL,
  payload: DesktopCaptureConfigRequest,
  result: Schema.NullOr(DesktopCaptureConfigPreview),
  handler: Effect.fn("desktop.ipc.snapShot.previewConfig")(function* (request, event) {
    const window = yield* ensureTrustedSnapShotSender(event);
    const capture = yield* DesktopSnapShot.DesktopSnapShot;
    let selectedPath: string | undefined;
    if (request.chooseFile) {
      const state = yield* capture.state;
      const paths = yield* (yield* ElectronDialog.ElectronDialog).pickFiles({
        owner: Option.some(window),
        defaultPath: Option.fromUndefinedOr(state.shortcutConfigPath),
        filters: [
          {
            name: m(msg("Desktop config")),
            extensions: state.linuxBackend === "niri" ? ["kdl"] : ["conf", "lua"],
          },
        ],
        multiple: false,
      });
      selectedPath = paths[0];
      if (!selectedPath) return null;
    }
    return yield* capture.previewConfig(request, selectedPath);
  }),
});

export const applySnapShotConfig = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.APPLY_SNAP_SHOT_CONFIG_CHANNEL,
  payload: DesktopSnapShotId,
  result: DesktopCaptureConfigApplied,
  handler: Effect.fn("desktop.ipc.snapShot.applyConfig")(function* (id, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).applyConfig(id);
  }),
});

export const checkSnapShotShortcut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHECK_SNAP_SHOT_SHORTCUT_CHANNEL,
  payload: SnapShotShortcut,
  result: DesktopSnapShotShortcutAvailability,
  handler: Effect.fn("desktop.ipc.snapShot.checkShortcut")(function* (shortcut, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).checkShortcut(shortcut);
  }),
});

export const setSnapShotShortcutSuppressed = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_SNAP_SHOT_SHORTCUT_SUPPRESSED_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.snapShot.setShortcutSuppressed")(function* (suppressed, event) {
    yield* ensureTrustedSnapShotSender(event);
    yield* (yield* DesktopSnapShot.DesktopSnapShot).setShortcutSuppressed(suppressed);
  }),
});

export const requestFireCapture = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REQUEST_FIRE_CAPTURE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Struct({ captureId: Schema.optionalKey(DesktopSnapShotId) }),
  handler: Effect.fn("desktop.ipc.snapShot.requestFireCapture")(function* (_, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).requestFireCapture;
  }),
});

export const listPendingCaptures = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_PENDING_CAPTURES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(DesktopPendingSnapShot),
  handler: Effect.fn("desktop.ipc.snapShot.listPending")(function* (_, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).listPending;
  }),
});

export const readCapture = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.READ_CAPTURE_CHANNEL,
  payload: DesktopSnapShotId,
  result: DesktopSnapShotSchema,
  handler: Effect.fn("desktop.ipc.snapShot.read")(function* (id, event) {
    yield* ensureTrustedSnapShotSender(event);
    return yield* (yield* DesktopSnapShot.DesktopSnapShot).read(id);
  }),
});

export const acknowledgeCapture = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.ACKNOWLEDGE_CAPTURE_CHANNEL,
  payload: DesktopSnapShotId,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.snapShot.acknowledge")(function* (id, event) {
    yield* ensureTrustedSnapShotSender(event);
    yield* (yield* DesktopSnapShot.DesktopSnapShot).acknowledge(id);
  }),
});

export const discardCapture = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DISCARD_CAPTURE_CHANNEL,
  payload: DesktopSnapShotId,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.snapShot.discard")(function* (id, event) {
    yield* ensureTrustedSnapShotSender(event);
    yield* (yield* DesktopSnapShot.DesktopSnapShot).discard(id);
  }),
});
