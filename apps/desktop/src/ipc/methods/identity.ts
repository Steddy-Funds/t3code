import {
  DesktopCheckMessageInput,
  DesktopCreateSigningKeyInput,
  DesktopLocalCheckResult,
  DesktopSigningKeyInfo,
  DesktopSigningKeysState,
  DesktopSignMessageInput,
  DesktopSignRosterEntryInput,
  DesktopSignRosterEntryResult,
  IdentityRosterSnapshot,
  ProjectId,
  RosterEntry,
  SignResult,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { getDesktopUrl } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as SigningKeys from "../../identity/SigningKeys.ts";
import { isSameOriginRendererNavigation } from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

function extractFrameUrl(senderFrame: unknown): string | null {
  if (typeof senderFrame !== "object" || senderFrame === null) {
    return null;
  }
  const url = (senderFrame as { readonly url?: unknown }).url;
  return typeof url === "string" ? url : null;
}

const assertTrustedIdentitySender = Effect.fn("desktop.ipc.identity.assertTrustedSender")(
  function* (channel: string, event: DesktopIpc.DesktopIpcInvokeEvent | undefined) {
    if (event === undefined) {
      return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({ channel });
    }
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const main = yield* electronWindow.main;
    if (
      Option.isNone(main) ||
      main.value.webContents.id !== event.sender.id ||
      main.value.webContents.mainFrame !== event.senderFrame
    ) {
      return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({ channel });
    }
    const frameUrl = extractFrameUrl(event.senderFrame);
    if (
      frameUrl === null ||
      !isSameOriginRendererNavigation({
        applicationUrl: getDesktopUrl(environment.isDevelopment),
        navigationUrl: frameUrl,
      })
    ) {
      return yield* new DesktopIpc.DesktopIpcUntrustedSenderError({ channel });
    }
  },
);

const SetProjectKeyInput = Schema.Struct({
  projectId: ProjectId,
  fingerprint: Schema.NullOr(TrimmedNonEmptyString),
});

export const identityGetKeysState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_GET_KEYS_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopSigningKeysState,
  handler: Effect.fn("desktop.ipc.identity.getKeysState")(function* (_input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_GET_KEYS_STATE_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).getKeysState;
  }),
});

export const identityCreateKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_CREATE_KEY_CHANNEL,
  payload: DesktopCreateSigningKeyInput,
  result: DesktopSigningKeyInfo,
  handler: Effect.fn("desktop.ipc.identity.createKey")(function* (input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_CREATE_KEY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).createKey(input);
  }),
});

export const identitySetDefaultKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_SET_DEFAULT_KEY_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: DesktopSigningKeysState,
  handler: Effect.fn("desktop.ipc.identity.setDefaultKey")(function* (fingerprint, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_SET_DEFAULT_KEY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).setDefaultKey(fingerprint);
  }),
});

export const identitySetProjectKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_SET_PROJECT_KEY_CHANNEL,
  payload: SetProjectKeyInput,
  result: DesktopSigningKeysState,
  handler: Effect.fn("desktop.ipc.identity.setProjectKey")(function* (input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_SET_PROJECT_KEY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).setProjectKey(input);
  }),
});

export const identityDeleteKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_DELETE_KEY_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: DesktopSigningKeysState,
  handler: Effect.fn("desktop.ipc.identity.deleteKey")(function* (fingerprint, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_DELETE_KEY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).deleteKey(fingerprint);
  }),
});

export const identityReplaceKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_REPLACE_KEY_CHANNEL,
  payload: TrimmedNonEmptyString,
  result: DesktopSigningKeysState,
  handler: Effect.fn("desktop.ipc.identity.replaceKey")(function* (fingerprint, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_REPLACE_KEY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).replaceKey(fingerprint);
  }),
});

export const identitySignMessage = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_SIGN_MESSAGE_CHANNEL,
  payload: DesktopSignMessageInput,
  result: SignResult,
  handler: Effect.fn("desktop.ipc.identity.signMessage")(function* (input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_SIGN_MESSAGE_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).signMessage(input);
  }),
});

export const identitySignRosterEntry = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_SIGN_ROSTER_ENTRY_CHANNEL,
  payload: DesktopSignRosterEntryInput,
  result: DesktopSignRosterEntryResult,
  handler: Effect.fn("desktop.ipc.identity.signRosterEntry")(function* (input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_SIGN_ROSTER_ENTRY_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).signRosterEntry(input);
  }),
});

export const identityCheckMessage = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_CHECK_MESSAGE_CHANNEL,
  payload: DesktopCheckMessageInput,
  result: DesktopLocalCheckResult,
  handler: Effect.fn("desktop.ipc.identity.checkMessage")(function* (input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_CHECK_MESSAGE_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).checkMessage(input);
  }),
});

export const identitySyncLocalRoster = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_SYNC_LOCAL_ROSTER_CHANNEL,
  payload: Schema.Array(RosterEntry),
  result: IdentityRosterSnapshot,
  handler: Effect.fn("desktop.ipc.identity.syncLocalRoster")(function* (entries, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_SYNC_LOCAL_ROSTER_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).syncLocalRoster(entries);
  }),
});

export const identityGetLocalRoster = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.IDENTITY_GET_LOCAL_ROSTER_CHANNEL,
  payload: Schema.Void,
  result: IdentityRosterSnapshot,
  handler: Effect.fn("desktop.ipc.identity.getLocalRoster")(function* (_input, event) {
    yield* assertTrustedIdentitySender(IpcChannels.IDENTITY_GET_LOCAL_ROSTER_CHANNEL, event);
    return yield* (yield* SigningKeys.SigningKeys).getLocalRoster;
  }),
});
