import { useAtomValue } from "@effect/atom-react";
import type {
  DesktopIdentityBridge,
  DesktopLocalCheckResult,
  DesktopSigningKeysState,
  EnvironmentId,
  IdentityOverridesSnapshot,
  IdentityRosterSnapshot,
  MessageId,
  MessageRef,
  ProjectId,
  SignedFileRef,
  SignedOnlyRejection,
  SignedStatement,
  SignedStatementKind,
  Signer,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";
import type { useNavigate } from "@tanstack/react-router";

import { composerTargetKey, type ComposerThreadTarget } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { identityEnvironment } from "./identity";
import { environmentPresentations } from "./presentation";

const NO_OVERRIDES_FOR_UNSUPPORTED_HOST: IdentityOverridesSnapshot = {
  overrides: [],
};

export const offersSignedMessagesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .signedMessages === true,
  ).pipe(Atom.withLabel(`signed-messages:offered:${environmentId}`)),
);

export const signedMessagesOnlyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings
        .signedMessagesOnly === true,
  ).pipe(Atom.withLabel(`signed-messages:signed-only:${environmentId}`)),
);

export const seededIdentityRosterAtom = Atom.make<
  ReadonlyMap<EnvironmentId, IdentityRosterSnapshot>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:seeded-roster"));

export const seededIdentityOverridesAtom = Atom.make<
  ReadonlyMap<EnvironmentId, IdentityOverridesSnapshot>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:seeded-overrides"));

export const seededDesktopKeysStateAtom = Atom.make<DesktopSigningKeysState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("signed-messages:seeded-desktop-keys"),
);

const nullRosterAtom = Atom.make<IdentityRosterSnapshot | null>(null).pipe(
  Atom.withLabel("signed-messages:roster:null"),
);

const nullOverridesAtom = Atom.make<IdentityOverridesSnapshot | null>(null).pipe(
  Atom.withLabel("signed-messages:overrides:null"),
);

const falseAtom = Atom.make(false).pipe(Atom.withLabel("signed-messages:false"));

export const environmentRosterAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityRosterSnapshot | null => {
    const seeded = get(seededIdentityRosterAtom).get(environmentId);
    if (seeded) return seeded;
    if (!get(offersSignedMessagesAtom(environmentId))) return null;
    return get(identityEnvironment.rosterValue(environmentId));
  }).pipe(Atom.withLabel(`signed-messages:roster:${environmentId}`)),
);

export const environmentOverridesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityOverridesSnapshot | null => {
    const seeded = get(seededIdentityOverridesAtom).get(environmentId);
    if (seeded) return seeded;
    if (!get(offersSignedMessagesAtom(environmentId))) return NO_OVERRIDES_FOR_UNSUPPORTED_HOST;
    return get(identityEnvironment.overridesValue(environmentId));
  }).pipe(Atom.withLabel(`signed-messages:overrides:${environmentId}`)),
);

export function useEnvironmentRoster(
  environmentId: EnvironmentId | null,
): IdentityRosterSnapshot | null {
  return useAtomValue(
    environmentId === null ? nullRosterAtom : environmentRosterAtom(environmentId),
  );
}

export function useEnvironmentOverrides(
  environmentId: EnvironmentId | null,
): IdentityOverridesSnapshot | null {
  return useAtomValue(
    environmentId === null ? nullOverridesAtom : environmentOverridesAtom(environmentId),
  );
}

export function useOffersSignedMessages(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(environmentId === null ? falseAtom : offersSignedMessagesAtom(environmentId));
}

export function useSignedMessagesOnly(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(environmentId === null ? falseAtom : signedMessagesOnlyAtom(environmentId));
}

export function getDesktopIdentityBridge(): DesktopIdentityBridge | null {
  if (typeof window === "undefined") return null;
  return window.desktopBridge?.identity ?? null;
}

export function isMacDesktopSigningAvailable(): boolean {
  return getDesktopIdentityBridge() !== null;
}

const desktopSigningKeysAtom = Atom.make<DesktopSigningKeysState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("signed-messages:desktop-keys"),
);

let desktopSigningKeysLoadStarted = false;

export async function refreshDesktopSigningKeys(): Promise<DesktopSigningKeysState | null> {
  const bridge = getDesktopIdentityBridge();
  if (!bridge) {
    appAtomRegistry.set(desktopSigningKeysAtom, null);
    return null;
  }
  const state = await bridge.getKeysState().catch(() => null);
  appAtomRegistry.set(desktopSigningKeysAtom, state);
  return state;
}

export function useDesktopSigningKeys(): DesktopSigningKeysState | null {
  const seeded = useAtomValue(seededDesktopKeysStateAtom);
  const loaded = useAtomValue(desktopSigningKeysAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads desktop signing key availability once from the Electron bridge
  useEffect(() => {
    if (seeded !== null || desktopSigningKeysLoadStarted) return;
    if (!getDesktopIdentityBridge()) return;
    desktopSigningKeysLoadStarted = true;
    void refreshDesktopSigningKeys();
  }, [seeded]);
  return seeded ?? loaded;
}

export const localMessageChecksAtom = Atom.make<ReadonlyMap<string, DesktopLocalCheckResult>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:local-checks"));

export function localMessageCheckKey(ref: MessageRef, armored: string): string {
  return `${ref.environmentId}:${ref.threadId}:${ref.messageId}:${armored.slice(0, 64)}`;
}

export function useLocalMessageCheck(
  ref: MessageRef | null,
  armored: string | undefined,
): DesktopLocalCheckResult | null {
  const checks = useAtomValue(localMessageChecksAtom);
  if (!ref || !armored) return null;
  return checks.get(localMessageCheckKey(ref, armored)) ?? null;
}

export function setLocalMessageCheck(
  ref: MessageRef,
  armored: string,
  result: DesktopLocalCheckResult,
): void {
  const key = localMessageCheckKey(ref, armored);
  const next = new Map(appAtomRegistry.get(localMessageChecksAtom));
  next.set(key, result);
  appAtomRegistry.set(localMessageChecksAtom, next);
}

export async function runLocalMessageCheck(input: {
  readonly ref: MessageRef;
  readonly statement: SignedStatement;
  readonly text: string;
  readonly armored: string;
  readonly roster?: IdentityRosterSnapshot | null;
}): Promise<DesktopLocalCheckResult | null> {
  const bridge = getDesktopIdentityBridge();
  if (!bridge) return null;
  const result = await bridge.checkMessage({
    statement: input.statement,
    text: input.text,
    armored: input.armored,
    ...(input.roster ? { roster: input.roster } : {}),
  });
  setLocalMessageCheck(input.ref, input.armored, result);
  return result;
}

export function activeDesktopSigningKey(
  state: DesktopSigningKeysState | null,
  projectId?: ProjectId | null,
) {
  if (!state || state.keys.length === 0) return null;
  const overrideFp = projectId ? state.projectKeyOverrides[projectId] : undefined;
  const preferredFp = overrideFp ?? state.defaultFingerprint;
  if (preferredFp) {
    const match = state.keys.find(
      (candidate) => candidate.fingerprint.toUpperCase() === preferredFp.toUpperCase(),
    );
    if (match) return match;
  }
  return state.keys.find((candidate) => candidate.isDefault) ?? state.keys[0] ?? null;
}

export async function signDesktopStatement(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly kind: SignedStatementKind;
  readonly text: string;
  readonly sent?: string;
  readonly overrides?: MessageRef;
  readonly files?: ReadonlyArray<SignedFileRef>;
  readonly contextSha256?: string;
  readonly projectId?: ProjectId | null;
}): Promise<
  | { readonly ok: true; readonly statement: SignedStatement; readonly armored: string }
  | { readonly ok: false; readonly message: string }
> {
  const m = await getMessages();
  const bridge = getDesktopIdentityBridge();
  if (!bridge) {
    return { ok: false, message: m(msg("Signing requires the Mac desktop app.")) };
  }
  const seeded = appAtomRegistry.get(seededDesktopKeysStateAtom);
  const keysState = seeded ?? (await bridge.getKeysState());
  const activeKey = activeDesktopSigningKey(keysState, input.projectId);
  if (!activeKey) {
    return { ok: false, message: m(msg("No signing key is set up on this Mac.")) };
  }
  const signer = `github:${activeKey.github}` as Signer;
  const statement: SignedStatement = {
    version: 1,
    signers: [signer],
    to: {
      environmentId: input.environmentId,
      threadId: input.threadId,
    },
    id: input.messageId,
    date: new Date().toISOString(),
    kind: input.kind,
    ...(input.overrides ? { overrides: input.overrides } : {}),
    ...(input.sent ? { sent: input.sent } : {}),
    files: input.files ? [...input.files] : [],
    ...(input.contextSha256 ? { contextSha256: input.contextSha256 } : {}),
  };
  const result = await bridge.signMessage({
    statement,
    text: input.text,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    fingerprint: activeKey.fingerprint,
  });
  if (result.is === "signed") {
    return { ok: true, statement, armored: result.armored };
  }
  if (result.is === "failed") {
    return { ok: false, message: result.message };
  }
  return {
    ok: false,
    message:
      result.why === "no_key"
        ? m(msg("No signing key is set up on this Mac."))
        : m(msg("Signing requires the Mac desktop app.")),
  };
}

export interface ComposerReplacingMessage {
  readonly target: MessageRef;
  readonly preview: string;
}

export const composerReplacingMessageAtom = Atom.make<
  ReadonlyMap<string, ComposerReplacingMessage>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:composer-replacing"));

export function readComposerReplacingMessage(
  target: ComposerThreadTarget,
): ComposerReplacingMessage | null {
  return appAtomRegistry.get(composerReplacingMessageAtom).get(composerTargetKey(target)) ?? null;
}

export function setComposerReplacingMessage(
  target: ComposerThreadTarget,
  value: ComposerReplacingMessage | null,
): void {
  const key = composerTargetKey(target);
  const current = appAtomRegistry.get(composerReplacingMessageAtom);
  if (value === null) {
    if (!current.has(key)) return;
    const next = new Map(current);
    next.delete(key);
    appAtomRegistry.set(composerReplacingMessageAtom, next);
    return;
  }
  const next = new Map(current);
  next.set(key, value);
  appAtomRegistry.set(composerReplacingMessageAtom, next);
}

export function useComposerReplacingMessage(
  target: ComposerThreadTarget,
): ComposerReplacingMessage | null {
  const map = useAtomValue(composerReplacingMessageAtom);
  return map.get(composerTargetKey(target)) ?? null;
}

export type ComposerSigningNotice =
  | {
      readonly kind: "signing_failed";
      readonly message: string;
      readonly canSendUnsigned: boolean;
    }
  | {
      readonly kind: "signed_only";
      readonly rejection: SignedOnlyRejection;
    };

export const composerSigningNoticeAtom = Atom.make<ReadonlyMap<string, ComposerSigningNotice>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:composer-signing-notice"));

export function setComposerSigningNotice(
  routeThreadKey: string,
  notice: ComposerSigningNotice | null,
): void {
  const current = appAtomRegistry.get(composerSigningNoticeAtom);
  if (notice === null) {
    if (!current.has(routeThreadKey)) return;
    const next = new Map(current);
    next.delete(routeThreadKey);
    appAtomRegistry.set(composerSigningNoticeAtom, next);
    return;
  }
  const next = new Map(current);
  next.set(routeThreadKey, notice);
  appAtomRegistry.set(composerSigningNoticeAtom, next);
}

export function useComposerSigningNotice(routeThreadKey: string): ComposerSigningNotice | null {
  const map = useAtomValue(composerSigningNoticeAtom);
  return map.get(routeThreadKey) ?? null;
}

export interface PendingOverrideNotify {
  readonly environmentId: EnvironmentId;
  readonly target: MessageRef;
  readonly kind: "retract" | "replace";
}

export const pendingOverrideNotifyAtom = Atom.make<PendingOverrideNotify | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("signed-messages:pending-override-notify"),
);

export function openOverrideNotifyModal(value: PendingOverrideNotify | null): void {
  appAtomRegistry.set(pendingOverrideNotifyAtom, value);
}

export interface StartTurnSigningOptions {
  readonly sendUnsigned?: boolean;
  readonly overrides?: MessageRef;
}

export function withStartTurnSigningOptions<T extends Record<string, unknown>>(
  input: T,
  options: StartTurnSigningOptions,
): T {
  if (!options.sendUnsigned && !options.overrides) return input;
  return {
    ...input,
    ...(options.sendUnsigned ? { sendUnsigned: true } : {}),
    ...(options.overrides ? { overrides: options.overrides } : {}),
  };
}

export function navigateToIdentitySettings(navigate: ReturnType<typeof useNavigate>): void {
  void navigate({ to: "/settings/identity" });
}
