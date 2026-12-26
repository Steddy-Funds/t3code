import { useAtomValue } from "@effect/atom-react";
import {
  createIdentityEnvironmentAtoms,
  EMPTY_IDENTITY_OVERRIDES_SNAPSHOT,
} from "@t3tools/client-runtime/state/identity";
import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type DesktopIdentityBridge,
  type DesktopLocalCheckResult,
  type DesktopSigningKeysState,
  type EnvironmentId,
  type IdentityOverridesSnapshot,
  type IdentityRosterSnapshot,
  type MessageId,
  type MessageRef,
  type ProjectId,
  type SignedFileRef,
  type SignedOnlyRejection,
  type SignedStatement,
  type SignedStatementKind,
  type Signer,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";
import type { useNavigate } from "@tanstack/react-router";

import { composerTargetKey, type ComposerThreadTarget } from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";

export const identityEnvironment = createIdentityEnvironmentAtoms(connectionAtomRuntime);

export const offersSignedMessagesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .signedMessages === true,
  ).pipe(Atom.withLabel(`identity:offered:${environmentId}`)),
);

export const signedMessagesOnlyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings
        .signedMessagesOnly === true,
  ).pipe(Atom.withLabel(`identity:signed-only:${environmentId}`)),
);

export const seededIdentityRosterAtom = Atom.make<
  ReadonlyMap<EnvironmentId, IdentityRosterSnapshot>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("identity:seeded-roster"));

export const seededIdentityOverridesAtom = Atom.make<
  ReadonlyMap<EnvironmentId, IdentityOverridesSnapshot>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("identity:seeded-overrides"));

export const seededDesktopKeysStateAtom = Atom.make<DesktopSigningKeysState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("identity:seeded-desktop-keys"),
);

const emptyRosterAtom = Atom.make(EMPTY_IDENTITY_ROSTER_SNAPSHOT).pipe(
  Atom.withLabel("identity:roster:empty"),
);

const emptyOverridesAtom = Atom.make(EMPTY_IDENTITY_OVERRIDES_SNAPSHOT).pipe(
  Atom.withLabel("identity:overrides:empty"),
);

const falseAtom = Atom.make(false).pipe(Atom.withLabel("identity:false"));

export const environmentRosterAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityRosterSnapshot => {
    const seeded = get(seededIdentityRosterAtom).get(environmentId);
    if (seeded) return seeded;
    if (!get(offersSignedMessagesAtom(environmentId))) return EMPTY_IDENTITY_ROSTER_SNAPSHOT;
    return get(identityEnvironment.rosterValue(environmentId));
  }).pipe(Atom.withLabel(`identity:roster:${environmentId}`)),
);

export const environmentOverridesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityOverridesSnapshot => {
    const seeded = get(seededIdentityOverridesAtom).get(environmentId);
    if (seeded) return seeded;
    if (!get(offersSignedMessagesAtom(environmentId))) return EMPTY_IDENTITY_OVERRIDES_SNAPSHOT;
    return get(identityEnvironment.overridesValue(environmentId));
  }).pipe(Atom.withLabel(`identity:overrides:${environmentId}`)),
);

export function useEnvironmentRoster(environmentId: EnvironmentId | null): IdentityRosterSnapshot {
  return useAtomValue(
    environmentId === null ? emptyRosterAtom : environmentRosterAtom(environmentId),
  );
}

export function useEnvironmentOverrides(
  environmentId: EnvironmentId | null,
): IdentityOverridesSnapshot {
  return useAtomValue(
    environmentId === null ? emptyOverridesAtom : environmentOverridesAtom(environmentId),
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
  Atom.withLabel("identity:desktop-keys"),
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
).pipe(Atom.keepAlive, Atom.withLabel("identity:local-checks"));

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
  readonly roster?: IdentityRosterSnapshot;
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
  const bridge = getDesktopIdentityBridge();
  if (!bridge) {
    return { ok: false, message: "Signing requires the Mac desktop app." };
  }
  const seeded = appAtomRegistry.get(seededDesktopKeysStateAtom);
  const keysState = seeded ?? (await bridge.listKeys());
  const activeKey = activeDesktopSigningKey(keysState, input.projectId);
  if (!activeKey) {
    return { ok: false, message: "No signing key is set up on this Mac." };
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
        ? "No signing key is set up on this Mac."
        : "Signing requires the Mac desktop app.",
  };
}

export interface ComposerReplacingMessage {
  readonly target: MessageRef;
  readonly preview: string;
}

export const composerReplacingMessageAtom = Atom.make<
  ReadonlyMap<string, ComposerReplacingMessage>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("identity:composer-replacing"));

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
).pipe(Atom.keepAlive, Atom.withLabel("identity:composer-signing-notice"));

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
  Atom.withLabel("identity:pending-override-notify"),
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
  void navigate({ to: "/settings/identity" as never });
}
