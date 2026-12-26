import { useAtomValue } from "@effect/atom-react";
import {
  findOverrideForMessage,
  sameMessageRef,
  validateConfirmPayload,
} from "@t3tools/client-runtime/signed-message-ui";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopIdentityBridge,
  DesktopLocalCheckResult,
  DesktopSigningKeysState,
  EnvironmentId,
  IdentityConfirmPayloadResult,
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
import { AsyncResult, Atom } from "effect/reactivity";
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

export const seededOffersSignedMessagesAtom = Atom.make<ReadonlyMap<EnvironmentId, boolean>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:seeded-offered"));

export const offersSignedMessagesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const seeded = get(seededOffersSignedMessagesAtom).get(environmentId);
    if (seeded !== undefined) return seeded;
    return (
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .signedMessages === true
    );
  }).pipe(Atom.withLabel(`signed-messages:offered:${environmentId}`)),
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

const environmentRosterAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityRosterSnapshot | null => {
    const seeded = get(seededIdentityRosterAtom).get(environmentId);
    if (seeded) return seeded;
    if (!get(offersSignedMessagesAtom(environmentId))) return null;
    return get(identityEnvironment.rosterValue(environmentId));
  }).pipe(Atom.withLabel(`signed-messages:roster:${environmentId}`)),
);

const environmentOverridesAtom = Atom.family((environmentId: EnvironmentId) =>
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

export function isMacDesktopSigningAvailable(): boolean {
  if (typeof window === "undefined") return false;
  const bridge = window.desktopBridge;
  if (!bridge?.identity) return false;
  const platform = bridge.getClientPlatform?.();
  if (platform !== undefined && platform !== "darwin") return false;
  return true;
}

export function getDesktopIdentityBridge(): DesktopIdentityBridge | null {
  if (!isMacDesktopSigningAvailable()) return null;
  return window.desktopBridge?.identity ?? null;
}

const desktopSigningKeysAtom = Atom.make<DesktopSigningKeysState | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("signed-messages:desktop-keys"),
);

let desktopSigningKeysLoaded = false;
let desktopSigningKeysInFlight: Promise<DesktopSigningKeysState | null> | null = null;

export function setDesktopSigningKeysState(state: DesktopSigningKeysState | null): void {
  appAtomRegistry.set(desktopSigningKeysAtom, state);
  desktopSigningKeysLoaded = state !== null;
}

export async function refreshDesktopSigningKeys(): Promise<DesktopSigningKeysState | null> {
  const bridge = getDesktopIdentityBridge();
  if (!bridge || typeof bridge.getKeysState !== "function") {
    setDesktopSigningKeysState(null);
    return null;
  }
  const promise = bridge.getKeysState().then(
    (state) => {
      if (desktopSigningKeysInFlight === promise) {
        desktopSigningKeysInFlight = null;
      }
      setDesktopSigningKeysState(state);
      return state;
    },
    () => {
      if (desktopSigningKeysInFlight === promise) {
        desktopSigningKeysInFlight = null;
      }
      desktopSigningKeysLoaded = false;
      return null;
    },
  );
  desktopSigningKeysInFlight = promise;
  return promise;
}

export function useDesktopSigningKeys(): DesktopSigningKeysState | null {
  const seeded = useAtomValue(seededDesktopKeysStateAtom);
  const loaded = useAtomValue(desktopSigningKeysAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads desktop signing key availability from the Electron bridge and retries if an earlier read failed
  useEffect(() => {
    if (seeded !== null || desktopSigningKeysLoaded || desktopSigningKeysInFlight !== null) return;
    if (!getDesktopIdentityBridge()) return;
    void refreshDesktopSigningKeys();
  }, [seeded]);
  return seeded ?? loaded;
}

export const localMessageChecksAtom = Atom.make<ReadonlyMap<string, DesktopLocalCheckResult>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:local-checks"));

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function localMessageCheckKey(input: {
  readonly ref: MessageRef;
  readonly statement?: SignedStatement | undefined;
  readonly text?: string | undefined;
  readonly armored: string;
}): string {
  const statementPart = input.statement ? stableStringify(input.statement) : "";
  const textPart = input.text ?? "";
  return `${input.ref.environmentId}\0${input.ref.threadId}\0${input.ref.messageId}\0${statementPart}\0${textPart}\0${input.armored}`;
}

const nullLocalCheckAtom = Atom.make<DesktopLocalCheckResult | null>(null).pipe(
  Atom.withLabel("signed-messages:local-check:null"),
);

const localMessageCheckByKeyAtom = Atom.family((key: string) =>
  Atom.make((get) => get(localMessageChecksAtom).get(key) ?? null).pipe(
    Atom.withLabel(`signed-messages:local-check:${key.slice(0, 48)}`),
  ),
);

const localCheckGenerations = new Map<string, number>();

export function useLocalMessageCheck(
  ref: MessageRef | null,
  armored: string | undefined,
  statement?: SignedStatement | undefined,
  text?: string | undefined,
): DesktopLocalCheckResult | null {
  const key = ref && armored ? localMessageCheckKey({ ref, statement, text, armored }) : null;
  return useAtomValue(key === null ? nullLocalCheckAtom : localMessageCheckByKeyAtom(key));
}

function setLocalMessageCheck(key: string, result: DesktopLocalCheckResult): void {
  const next = new Map(appAtomRegistry.get(localMessageChecksAtom));
  next.set(key, result);
  appAtomRegistry.set(localMessageChecksAtom, next);
}

export async function runLocalMessageCheck(input: {
  readonly ref: MessageRef;
  readonly statement: SignedStatement;
  readonly text: string;
  readonly armored: string;
}): Promise<DesktopLocalCheckResult | null> {
  const bridge = getDesktopIdentityBridge();
  if (!bridge) return null;
  const key = localMessageCheckKey(input);
  const generation = (localCheckGenerations.get(key) ?? 0) + 1;
  localCheckGenerations.set(key, generation);
  const result = await bridge.checkMessage({
    statement: input.statement,
    text: input.text,
    armored: input.armored,
  });
  if (localCheckGenerations.get(key) !== generation) return null;
  setLocalMessageCheck(key, result);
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
  readonly fingerprint?: string | undefined;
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
  const requestedFp = input.fingerprint?.toUpperCase();
  const activeKey = requestedFp
    ? (keysState?.keys.find((candidate) => candidate.fingerprint.toUpperCase() === requestedFp) ??
      null)
    : activeDesktopSigningKey(keysState, input.projectId);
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

export async function confirmAndSignMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly sentAt: string;
  readonly attachmentCount?: number | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly fingerprint?: string | undefined;
  readonly getConfirmPayload: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId; readonly messageId: MessageId };
  }) => Promise<AtomCommandResult<IdentityConfirmPayloadResult, unknown>>;
  readonly confirmMessage: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly statement: SignedStatement;
      readonly armored: string;
      readonly text: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly interrupted?: boolean }
> {
  const m = await getMessages();
  const payloadResult = await input.getConfirmPayload({
    environmentId: input.environmentId,
    input: { threadId: input.threadId, messageId: input.messageId },
  });
  if (payloadResult._tag === "Failure") {
    return {
      ok: false,
      message: m(msg("Could not prepare message for signing.")),
      interrupted: isAtomCommandInterrupted(payloadResult),
    };
  }
  const payload = payloadResult.value;
  const check = validateConfirmPayload(
    {
      environmentId: input.environmentId,
      threadId: input.threadId,
      messageId: input.messageId,
      text: input.text,
      sentAt: input.sentAt,
      ...(input.attachmentCount !== undefined ? { attachmentCount: input.attachmentCount } : {}),
    },
    payload,
  );
  if (!check.ok) {
    return {
      ok: false,
      message: m(
        msg(
          "The server returned a different message than the one on screen. Signing was cancelled.",
        ),
      ),
    };
  }
  const signed = await signDesktopStatement({
    environmentId: payload.environmentId,
    threadId: payload.threadId,
    messageId: payload.messageId,
    kind: "confirm",
    text: payload.text,
    sent: payload.sentAt,
    files: payload.files,
    ...(payload.contextSha256 ? { contextSha256: payload.contextSha256 } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
  }).catch((error: unknown) => ({
    ok: false as const,
    message: error instanceof Error ? error.message : m(msg("Could not sign this message.")),
  }));
  if (!signed.ok) {
    return { ok: false, message: signed.message };
  }
  const confirmed = await input.confirmMessage({
    environmentId: input.environmentId,
    input: {
      statement: signed.statement,
      armored: signed.armored,
      text: payload.text,
    },
  });
  if (confirmed._tag === "Failure") {
    return {
      ok: false,
      message: m(msg("Could not save signature on this server.")),
      interrupted: isAtomCommandInterrupted(confirmed),
    };
  }
  return { ok: true };
}

export interface ComposerReplacingMessage {
  readonly target: MessageRef;
  readonly preview: string;
  readonly fingerprint?: string | undefined;
}

const composerReplacingMessageAtom = Atom.make<ReadonlyMap<string, ComposerReplacingMessage>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("signed-messages:composer-replacing"));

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
      readonly onRetry?: (() => void) | undefined;
      readonly onSendUnsigned?: (() => void) | undefined;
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
  readonly signingFingerprint?: string;
}

export function withStartTurnSigningOptions<T extends Record<string, unknown>>(
  input: T,
  options: StartTurnSigningOptions,
): T {
  if (options.sendUnsigned) {
    return { ...input, sendUnsigned: true };
  }
  if (!options.overrides) return input;
  return {
    ...input,
    overrides: options.overrides,
    ...(options.signingFingerprint ? { signingFingerprint: options.signingFingerprint } : {}),
  };
}

function hasRecordedOverrideForReplacement(input: {
  readonly environmentId: EnvironmentId;
  readonly target: MessageRef;
  readonly by: MessageRef;
}): boolean {
  const snapshot = appAtomRegistry.get(environmentOverridesAtom(input.environmentId));
  if (!snapshot) return false;
  const override = findOverrideForMessage(snapshot.overrides, input.target);
  return override !== null && sameMessageRef(override.by, input.by);
}

export async function waitForRecordedOverride(input: {
  readonly environmentId: EnvironmentId;
  readonly target: MessageRef;
  readonly by: MessageRef;
}): Promise<boolean> {
  if (hasRecordedOverrideForReplacement(input)) return true;
  if (appAtomRegistry.get(seededIdentityOverridesAtom).has(input.environmentId)) {
    return false;
  }
  const queryAtom = identityEnvironment.getOverrides({
    environmentId: input.environmentId,
    input: { refs: [input.target] },
  });
  appAtomRegistry.refresh(queryAtom);
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      resolve(value);
    };
    const check = (result: AsyncResult.AsyncResult<IdentityOverridesSnapshot, unknown>) => {
      if (result.waiting) return;
      if (AsyncResult.isSuccess(result)) {
        const override = findOverrideForMessage(result.value.overrides, input.target);
        finish(override !== null && sameMessageRef(override.by, input.by));
      } else if (AsyncResult.isFailure(result)) {
        finish(false);
      }
    };
    const unsubscribe = appAtomRegistry.subscribe(queryAtom, check);
    const timer = setTimeout(() => finish(hasRecordedOverrideForReplacement(input)), 3_000);
    check(appAtomRegistry.get(queryAtom));
  });
}

export function navigateToIdentitySettings(navigate: ReturnType<typeof useNavigate>): void {
  void navigate({ to: "/settings/identity" });
}
