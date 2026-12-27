import {
  ComposerContextId,
  type ClientSurface,
  type ComposerContextClipboardFragment,
  type ComposerContextRecord,
  type DesktopLocalCheckResult,
  type DesktopSigningKeysState,
  type EnvironmentId,
  type IdentityConfirmPayloadResult,
  type IdentityRosterSnapshot,
  type MessageAuthorActor,
  type MessageId,
  type MessageRef,
  type MessageSignature,
  type MessageStanding,
  type OrchestrationMessageContext,
  type OrchestrationV2CreationSource,
  type OverrideRecord,
  type ProjectId,
  type Quote,
  type QuotedAnswer,
  type QuoteContextRecord,
  type QuoteRequest,
  type RosterKey,
  type SignatureProblem,
  type SignedOnlyRejection,
  type ThreadId,
  messageStanding,
} from "@t3tools/contracts";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { signedBlock } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg, type Msg } from "gt-i18n";

import type { ActiveSigningKey } from "./platform/messageSigner.ts";

export type LocalMacCheckComparison =
  | "matches"
  | "mac_disagrees_bad"
  | "server_disagrees_bad"
  | "mac_unknown_key"
  | "server_unknown_mac_bad"
  | "server_unknown_mac_valid"
  | "both_unknown";

export interface MessageStandingDisplay {
  readonly visible: boolean;
  readonly baseStanding: MessageStanding;
  readonly effectiveStanding: MessageStanding;
  readonly rosterKey: RosterKey | null;
  readonly isUnknownKey: boolean;
  readonly keyRemovedLater: boolean;
  readonly multiplePeopleInRoster: boolean;
  readonly macComparison: LocalMacCheckComparison | null;
  readonly localCheck: DesktopLocalCheckResult | null;
  readonly override: OverrideRecord | null;
  readonly replaces: OverrideRecord | null;
}

function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/g, "").toUpperCase();
}

export function formatFingerprint(fingerprint: string): string {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return "";
  return normalized.replace(/(.{4})(?=.)/g, "$1 ");
}

export function formatShortFingerprint(fingerprint: string): string {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return "";
  const tail = normalized.length > 16 ? normalized.slice(-16) : normalized;
  return tail.replace(/(.{4})(?=.)/g, "$1 ");
}

export function isOwnDesktopKey(
  desktopKeys: Pick<DesktopSigningKeysState, "keys"> | null | undefined,
  fingerprint: string | undefined,
): boolean {
  if (!desktopKeys || desktopKeys.keys.length === 0 || !fingerprint) return false;
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return false;
  return desktopKeys.keys.some((key) => normalizeFingerprint(key.fingerprint) === normalized);
}

export function findRosterKey(
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
  fingerprint: string | undefined,
): RosterKey | null {
  if (!roster || !fingerprint) return null;
  const normalized = normalizeFingerprint(fingerprint);
  return (
    roster.keys.find((candidate) => normalizeFingerprint(candidate.fingerprint) === normalized) ??
    null
  );
}

function isActivePersonSigningKey(
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
  key: Extract<ActiveSigningKey, { is: "available" }>,
): boolean {
  const fingerprint = normalizeFingerprint(key.fingerprint);
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) return false;
  const match = findRosterKey(roster, fingerprint);
  if (!match || match.role !== "person" || match.removedAt !== undefined) return false;
  const handles = key.signers.filter((signer) => signer.startsWith("github:"));
  return (
    handles.length > 0 &&
    handles.every((signer) =>
      match.github.some((handle) => signer.toLowerCase() === `github:${handle.toLowerCase()}`),
    )
  );
}

export type SigningSendState =
  | { readonly status: "unsigned" }
  | { readonly status: "blocked"; readonly reason: string | Msg; readonly showAlert?: boolean }
  | { readonly status: "signed" | "untrusted"; readonly signingFingerprint: string };

export function resolveSigningSendState(input: {
  readonly offersSignedMessages: boolean;
  readonly signedMessagesOnly: boolean;
  readonly key: ActiveSigningKey | "loading" | "error";
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined;
}): SigningSendState {
  const { key, roster, signedMessagesOnly } = input;
  if (!input.offersSignedMessages) {
    return signedMessagesOnly
      ? { status: "blocked", reason: msg("This server requires a trusted signing key.") }
      : { status: "unsigned" };
  }
  if (key === "loading") {
    return {
      status: "blocked",
      reason: msg("Loading signing keys…"),
      showAlert: signedMessagesOnly,
    };
  }
  if (key === "error" || key.is === "failed") {
    return { status: "blocked", reason: msg("Could not access the selected signing key.") };
  }
  if (key.is === "unavailable") {
    return signedMessagesOnly
      ? { status: "blocked", reason: msg("This server requires a trusted signing key.") }
      : { status: "unsigned" };
  }
  const trusted = isActivePersonSigningKey(roster, key);
  if (signedMessagesOnly && !trusted) {
    return {
      status: "blocked",
      reason: roster
        ? msg("This server does not trust the selected signing key.")
        : msg("Could not verify the signing key with this server."),
    };
  }
  return {
    status: roster && !trusted ? "untrusted" : "signed",
    signingFingerprint: normalizeFingerprint(key.fingerprint),
  };
}

function countRosterPeople(
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
): number {
  if (!roster) return 0;
  const people = new Set<string>();
  for (const key of roster.keys) {
    if (key.role === "person" && key.removedAt === undefined) {
      people.add(key.person);
    }
  }
  return people.size;
}

export function sameMessageRef(left: MessageRef, right: MessageRef): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.messageId === right.messageId
  );
}

export function checkedOverrides(
  overrides: ReadonlyArray<OverrideRecord> | null | undefined,
): ReadonlyArray<OverrideRecord> {
  if (!overrides || overrides.length === 0) return [];
  return overrides.filter((entry) => entry.targetUnchecked !== true);
}

export function findOverrideForMessage(
  overrides: ReadonlyArray<OverrideRecord> | null | undefined,
  ref: MessageRef,
): OverrideRecord | null {
  let latest: OverrideRecord | null = null;
  for (const entry of checkedOverrides(overrides)) {
    if (!sameMessageRef(entry.target, ref)) continue;
    if (latest === null || entry.at >= latest.at) {
      latest = entry;
    }
  }
  return latest;
}

export function findOverriddenByMessage(
  overrides: ReadonlyArray<OverrideRecord> | null | undefined,
  ref: MessageRef,
): OverrideRecord | null {
  for (const entry of checkedOverrides(overrides)) {
    if (sameMessageRef(entry.by, ref)) {
      return entry;
    }
  }
  return null;
}

function resolveLocalMacComparison(
  serverSignature: MessageSignature | undefined,
  localCheck: DesktopLocalCheckResult | null | undefined,
): LocalMacCheckComparison | null {
  if (!serverSignature || !localCheck) return null;
  const serverIs = serverSignature.verdict.is;
  const localIs = localCheck.verdict.is;
  if (serverIs === "valid" && localIs === "valid") return "matches";
  if (serverIs === "valid" && localIs === "bad") return "mac_disagrees_bad";
  if (serverIs === "bad" && localIs === "valid") return "server_disagrees_bad";
  if (serverIs === "valid" && localIs === "unknown_key") return "mac_unknown_key";
  if (serverIs === "bad" && localIs === "bad") return "matches";
  if (serverIs === "bad" && localIs === "unknown_key") return "mac_unknown_key";
  if (serverIs === "unknown_key" && localIs === "bad") return "server_unknown_mac_bad";
  if (serverIs === "unknown_key" && localIs === "valid") return "server_unknown_mac_valid";
  return "both_unknown";
}

export function resolveMessageStandingDisplay(input: {
  readonly message: {
    readonly createdBy: MessageAuthorActor;
    readonly signature?: MessageSignature | undefined;
    readonly editedByAgent?: boolean | undefined;
    readonly context?: Pick<OrchestrationMessageContext, "editedByAgent"> | undefined;
  };
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined;
  readonly localCheck?: DesktopLocalCheckResult | null | undefined;
  readonly override?: OverrideRecord | null | undefined;
  readonly replaces?: OverrideRecord | null | undefined;
}): MessageStandingDisplay {
  const checkedOverride =
    input.override && input.override.targetUnchecked !== true ? input.override : null;
  const checkedReplaces =
    input.replaces && input.replaces.targetUnchecked !== true ? input.replaces : null;
  const editedByAgent =
    input.message.editedByAgent === true || input.message.context?.editedByAgent === true;
  if (!input.roster || input.roster.keys.length === 0) {
    const standing: MessageStanding =
      editedByAgent || input.message.createdBy === "agent" ? "agent" : "unsigned";
    return {
      visible: false,
      baseStanding: standing,
      effectiveStanding: standing,
      rosterKey: null,
      isUnknownKey: false,
      keyRemovedLater: false,
      multiplePeopleInRoster: false,
      macComparison: null,
      localCheck: input.localCheck ?? null,
      override: checkedOverride,
      replaces: checkedReplaces,
    };
  }
  if (editedByAgent && input.message.signature?.verdict.is !== "bad") {
    return {
      visible: true,
      baseStanding: "agent",
      effectiveStanding: "agent",
      rosterKey: null,
      isUnknownKey: false,
      keyRemovedLater: false,
      multiplePeopleInRoster: countRosterPeople(input.roster) > 1,
      macComparison: null,
      localCheck: null,
      override: checkedOverride,
      replaces: checkedReplaces,
    };
  }
  const baseStanding = messageStanding(input.message, input.roster);
  const rosterKey = findRosterKey(input.roster, input.message.signature?.fingerprint);
  const isUnknownKey = input.message.signature?.verdict.is === "unknown_key";
  const macComparison = resolveLocalMacComparison(input.message.signature, input.localCheck);
  const effectiveStanding: MessageStanding =
    macComparison === "mac_disagrees_bad" || macComparison === "server_unknown_mac_bad"
      ? "bad_signature"
      : baseStanding;
  const keyRemovedLater =
    rosterKey?.removedAt !== undefined && input.message.signature?.verdict.is === "valid";

  return {
    visible: true,
    baseStanding,
    effectiveStanding,
    rosterKey,
    isUnknownKey,
    keyRemovedLater,
    multiplePeopleInRoster: countRosterPeople(input.roster) > 1,
    macComparison,
    localCheck: input.localCheck ?? null,
    override: checkedOverride,
    replaces: checkedReplaces,
  };
}

function formatRemovedDate(iso: string, locale?: string): string {
  const parsed = DateTime.make(iso);
  if (Option.isNone(parsed)) return iso;
  try {
    return DateTime.formatIntl(
      parsed.value,
      new Intl.DateTimeFormat(locale, { dateStyle: "medium" }),
    );
  } catch {
    return iso;
  }
}

export function signatureProblemMessage(
  problem: SignatureProblem,
  rosterKey?: Pick<RosterKey, "person" | "removedAt"> | null,
  locale?: string,
): string | Msg {
  switch (problem) {
    case "unreadable":
      return msg("The signature could not be read.");
    case "mismatch":
      return msg("The words or the signature changed after signing");
    case "wrong_address":
      return msg("Signed for a different thread or server.");
    case "reused":
      return msg("This signature was already used on another message.");
    case "outdated_edit":
      return msg("Signed for an older version of this message.");
    case "file_changed":
      return msg("An attached file does not match what was signed.");
    case "context_changed":
      return msg("Attached context does not match what was signed.");
    case "key_removed":
      if (rosterKey?.removedAt && rosterKey.person.trim().length > 0) {
        const date = formatRemovedDate(rosterKey.removedAt, locale);
        return msg`Signed with a key of ${{ person: rosterKey.person }}'s that was removed on ${{ date }}; this machine hadn't checked it before then.`;
      }
      return msg("Signed with a key that was removed; this machine hadn't checked it before then.");
    case "wrong_signer":
      return msg("The signing key does not match the claimed signer.");
  }
}

export function unsignedSourceMessage(
  clientSurface: ClientSurface | undefined,
  creationSource: OrchestrationV2CreationSource | undefined,
): string {
  switch (clientSurface) {
    case "desktop":
      return msg("Sent from the desktop app, by its own account");
    case "web":
      return msg("Sent from a browser, by its own account");
    case "mobile":
      return msg("Sent from a phone, by its own account");
    case "cli":
      return msg("Sent from the CLI, by its own account");
    case undefined:
      break;
  }
  switch (creationSource) {
    case "web":
      return msg("Sent from a browser, by its own account");
    case "mobile":
      return msg("Sent from a phone, by its own account");
    case "mcp":
    case "provider":
      return msg("Sent from an agent, by its own account");
    case "server":
      return msg("Sent by the server, by its own account");
    case undefined:
      return msg("Origin unknown");
  }
}

export function signedOnlyComposerBlocker(input: {
  readonly hasBridge: boolean;
  readonly keysLoaded: boolean;
  readonly hasKey: boolean;
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null;
  readonly rosterKey: Pick<RosterKey, "removedAt"> | null;
}) {
  if (!input.hasBridge) return "unsupported";
  if (input.keysLoaded && !input.hasKey) return "no_key";
  if (
    input.hasKey &&
    input.roster?.keys.length &&
    (!input.rosterKey || input.rosterKey.removedAt !== undefined)
  )
    return "unknown_key";
  return null;
}

export function signedOnlyRejectionMessage(
  rejection: SignedOnlyRejection,
  options?: {
    readonly isMobile?: boolean;
    readonly rosterKey?: Pick<RosterKey, "person" | "removedAt"> | null;
    readonly locale?: string;
  },
): string | Msg {
  switch (rejection.reason) {
    case "unsigned":
      return options?.isMobile
        ? msg("This server requires a trusted signing key. Check Identity in Settings.")
        : msg("This server only accepts signed messages.");
    case "unknown_key":
      return msg("Your signing key is not pinned on this server.");
    case "bad_signature":
      return signatureProblemMessage(rejection.problem, options?.rosterKey, options?.locale);
  }
}

export function signedBodyText(text: string, signature: MessageSignature | undefined) {
  return signature?.signedText ?? text;
}

export function buildSignedMessageClipboard(input: {
  readonly text: string;
  readonly signature: MessageSignature | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly messageId: MessageId;
  readonly records?: ReadonlyArray<ComposerContextRecord> | undefined;
}): { readonly plain: string; readonly fragment: string | null } | null {
  if (!input.signature) return null;
  let carried: string;
  try {
    carried = signedBlock.render(
      {
        statement: input.signature.statement,
        text: signedBodyText(input.text, input.signature),
        armored: input.signature.armored,
      },
      "sig",
    );
  } catch {
    return null;
  }
  const fragmentPayload: ComposerContextClipboardFragment = {
    version: 1,
    source: {
      environmentId: input.environmentId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      messageId: input.messageId,
    },
    records: [...(input.records ?? [])],
    quote: {
      messageId: input.messageId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      environmentId: input.environmentId,
      carried,
    },
  };
  return {
    plain: carried,
    fragment: encodeComposerContextFragment(fragmentPayload),
  };
}

export function buildGpgBlock(input: {
  readonly text: string;
  readonly signature: MessageSignature;
}): string | null {
  try {
    return signedBlock.render(
      {
        statement: input.signature.statement,
        text: signedBodyText(input.text, input.signature),
        armored: input.signature.armored,
      },
      "gpg",
    );
  } catch {
    return null;
  }
}

export function findMacSigningKeyForTarget(input: {
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined;
  readonly desktopKeys:
    | Pick<DesktopSigningKeysState, "keys" | "defaultFingerprint" | "projectKeyOverrides">
    | Pick<DesktopSigningKeysState, "keys">
    | null
    | undefined;
  readonly signature: MessageSignature | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): DesktopSigningKeysState["keys"][number] | null {
  if (!input.roster || input.roster.keys.length === 0) return null;
  if (!input.desktopKeys || input.desktopKeys.keys.length === 0) return null;
  if (!input.signature || input.signature.verdict.is !== "valid") return null;
  const targetKey = findRosterKey(input.roster, input.signature.fingerprint);
  if (!targetKey || targetKey.role !== "person") return null;

  const eligible = input.desktopKeys.keys.filter((localKey) => {
    const localRosterKey = findRosterKey(input.roster, localKey.fingerprint);
    return (
      localRosterKey !== null &&
      localRosterKey.role === "person" &&
      localRosterKey.removedAt === undefined &&
      localRosterKey.person === targetKey.person
    );
  });
  if (eligible.length === 0) return null;

  const projectOverrides =
    "projectKeyOverrides" in input.desktopKeys ? input.desktopKeys.projectKeyOverrides : undefined;
  const projectFp = input.projectId ? projectOverrides?.[input.projectId] : undefined;
  if (projectFp) {
    const normalizedProject = normalizeFingerprint(projectFp);
    const match = eligible.find((k) => normalizeFingerprint(k.fingerprint) === normalizedProject);
    if (match) return match;
  }
  const defaultFp =
    "defaultFingerprint" in input.desktopKeys ? input.desktopKeys.defaultFingerprint : undefined;
  if (defaultFp) {
    const normalizedDefault = normalizeFingerprint(defaultFp);
    const match = eligible.find((k) => normalizeFingerprint(k.fingerprint) === normalizedDefault);
    if (match) return match;
  }
  const targetFp = normalizeFingerprint(input.signature.fingerprint);
  const exact = eligible.find((k) => normalizeFingerprint(k.fingerprint) === targetFp);
  if (exact) return exact;
  return eligible[0] ?? null;
}

export function canMacKeyPersonSignTarget(input: {
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined;
  readonly desktopKeys:
    | Pick<DesktopSigningKeysState, "keys" | "defaultFingerprint" | "projectKeyOverrides">
    | Pick<DesktopSigningKeysState, "keys">
    | null
    | undefined;
  readonly signature: MessageSignature | undefined;
  readonly projectId?: ProjectId | null | undefined;
}): boolean {
  return findMacSigningKeyForTarget(input) !== null;
}

const LEGACY_PLAN_PROMPT_PREFIX = "PLEASE IMPLEMENT THIS PLAN:";

export interface BackSignCandidateMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly streaming?: boolean | undefined;
  readonly createdBy?: MessageAuthorActor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly signature?: MessageSignature | undefined;
  readonly text: string;
  readonly scheduledTaskId?: unknown;
  readonly notification?: unknown;
  readonly delegatedCompletion?: unknown;
  readonly idleCompaction?: unknown;
  readonly workflowScript?: boolean | undefined;
  readonly senderThreadId?: unknown;
  readonly linkedSender?: unknown;
  readonly context?:
    | Pick<OrchestrationMessageContext, "guest" | "quickAction" | "typedLength" | "editedByAgent">
    | undefined;
}

export function canBackSignMessage(message: BackSignCandidateMessage): boolean {
  const createdBy = message.createdBy ?? "user";
  return (
    message.role === "user" &&
    message.streaming !== true &&
    createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.signature === undefined &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.context?.guest === undefined &&
    message.context?.quickAction === undefined &&
    (message.context?.typedLength === undefined ||
      message.context.typedLength >= message.text.length) &&
    message.context?.editedByAgent !== true &&
    message.text !== ATTACHMENT_ONLY_BOOTSTRAP_PROMPT &&
    !message.text.startsWith(LEGACY_PLAN_PROMPT_PREFIX) &&
    !message.id.startsWith("async-answer:") &&
    !message.id.startsWith("approval:") &&
    !message.id.startsWith("approval-feedback:") &&
    !message.id.startsWith("mail-reply:")
  );
}

export interface QuotedWordDiffPart {
  readonly kind: "same" | "removed" | "added";
  readonly text: string;
}

function coalesceDiffParts(parts: ReadonlyArray<QuotedWordDiffPart>): QuotedWordDiffPart[] {
  const out: QuotedWordDiffPart[] = [];
  for (const part of parts) {
    if (part.text.length === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.kind === part.kind) {
      out[out.length - 1] = { kind: prev.kind, text: prev.text + part.text };
    } else {
      out.push(part);
    }
  }
  return out;
}

export function diffQuotedWords(
  original: string,
  carried: string,
): ReadonlyArray<QuotedWordDiffPart> {
  if (original === carried) {
    return original.length > 0 ? [{ kind: "same", text: original }] : [];
  }
  if (original.length === 0) {
    return [{ kind: "added", text: carried }];
  }
  if (carried.length === 0) {
    return [{ kind: "removed", text: original }];
  }
  const origTokens = original.match(/\S+|\s+/g) ?? [original];
  const carrTokens = carried.match(/\S+|\s+/g) ?? [carried];
  let prefix = 0;
  const minLen = Math.min(origTokens.length, carrTokens.length);
  while (prefix < minLen && origTokens[prefix] === carrTokens[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    origTokens[origTokens.length - 1 - suffix] === carrTokens[carrTokens.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const a = origTokens.slice(prefix, origTokens.length - suffix);
  const b = carrTokens.slice(prefix, carrTokens.length - suffix);
  const parts: QuotedWordDiffPart[] = [];
  if (prefix > 0) {
    parts.push({ kind: "same", text: origTokens.slice(0, prefix).join("") });
  }
  if (a.length === 0) {
    if (b.length > 0) parts.push({ kind: "added", text: b.join("") });
  } else if (b.length === 0) {
    parts.push({ kind: "removed", text: a.join("") });
  } else if (a.length * b.length > 200_000) {
    parts.push({ kind: "removed", text: a.join("") });
    parts.push({ kind: "added", text: b.join("") });
  } else {
    const m = a.length;
    const n = b.length;
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        parts.push({ kind: "same", text: a[i]! });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * width + j] ?? 0) >= (dp[i * width + j + 1] ?? 0)) {
        parts.push({ kind: "removed", text: a[i]! });
        i += 1;
      } else {
        parts.push({ kind: "added", text: b[j]! });
        j += 1;
      }
    }
    while (i < m) {
      parts.push({ kind: "removed", text: a[i]! });
      i += 1;
    }
    while (j < n) {
      parts.push({ kind: "added", text: b[j]! });
      j += 1;
    }
  }
  if (suffix > 0) {
    parts.push({ kind: "same", text: origTokens.slice(origTokens.length - suffix).join("") });
  }
  return coalesceDiffParts(parts);
}

export interface QuoteAnswersInspection {
  readonly hasMismatch: boolean;
  readonly hasUncovered: boolean;
  readonly hasUncheckedHash: boolean;
  readonly primaryAnswer: QuotedAnswer | null;
}

export function inspectQuoteAnswers(
  answers: ReadonlyArray<QuotedAnswer> | null | undefined,
): QuoteAnswersInspection {
  if (!answers || answers.length === 0) {
    return {
      hasMismatch: false,
      hasUncovered: false,
      hasUncheckedHash: false,
      primaryAnswer: null,
    };
  }
  const mismatch = answers.find((answer) => answer.covered && answer.hashMatches === false);
  const uncovered = answers.find((answer) => !answer.covered);
  const uncheckedHash = answers.find(
    (answer) => answer.covered && answer.hashMatches === undefined,
  );
  return {
    hasMismatch: mismatch !== undefined,
    hasUncovered: uncovered !== undefined,
    hasUncheckedHash: uncheckedHash !== undefined,
    primaryAnswer: mismatch ?? uncovered ?? uncheckedHash ?? answers[0] ?? null,
  };
}

export type ConfirmPayloadMismatch =
  | "environment"
  | "thread"
  | "message"
  | "text"
  | "sentAt"
  | "attachments";

export function validateConfirmPayload(
  expected: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly sentAt: string;
    readonly attachmentCount?: number | undefined;
  },
  payload: IdentityConfirmPayloadResult,
): { readonly ok: true } | { readonly ok: false; readonly mismatch: ConfirmPayloadMismatch } {
  if (payload.environmentId !== expected.environmentId) {
    return { ok: false, mismatch: "environment" };
  }
  if (payload.threadId !== expected.threadId) {
    return { ok: false, mismatch: "thread" };
  }
  if (payload.messageId !== expected.messageId) {
    return { ok: false, mismatch: "message" };
  }
  if (payload.text !== expected.text) {
    return { ok: false, mismatch: "text" };
  }
  if (payload.sentAt !== expected.sentAt) {
    return { ok: false, mismatch: "sentAt" };
  }
  if (expected.attachmentCount !== undefined && payload.files.length !== expected.attachmentCount) {
    return { ok: false, mismatch: "attachments" };
  }
  return { ok: true };
}

export function formatQuoteChipLabel(words: string): string {
  const firstLine = words
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return msg("Quote");
  return firstLine.length > 48 ? `${firstLine.slice(0, 47).trimEnd()}…` : firstLine;
}

export function uncheckedQuoteWords(record: QuoteContextRecord): string {
  const preview = parseQuoteRequestPreview(record.request);
  return preview.words || record.label;
}

export interface ParsedQuoteRequestPreview {
  readonly words: string;
  readonly signers: ReadonlyArray<string>;
  readonly date?: string | undefined;
  readonly messageId?: MessageId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly focus?: string | undefined;
  readonly format?: "sig" | "gpg" | undefined;
}

function parseQuoteRequestPreview(request: QuoteRequest): ParsedQuoteRequestPreview {
  const carried = "carried" in request ? request.carried : undefined;
  if (carried) {
    const parsed = signedBlock.parse(carried);
    if (parsed) {
      return {
        words: parsed.words,
        signers: parsed.statement.signers,
        date: parsed.statement.date,
        messageId: "messageId" in request ? request.messageId : parsed.statement.id,
        threadId:
          "threadId" in request && request.threadId !== undefined
            ? request.threadId
            : parsed.statement.to.threadId,
        environmentId:
          "environmentId" in request && request.environmentId !== undefined
            ? request.environmentId
            : parsed.statement.to.environmentId,
        focus: "focus" in request ? request.focus : undefined,
        format: parsed.format,
      };
    }
  }
  return {
    words: carried ?? "",
    signers: [],
    messageId: "messageId" in request ? request.messageId : undefined,
    threadId: "threadId" in request ? request.threadId : undefined,
    environmentId: "environmentId" in request ? request.environmentId : undefined,
    focus: "focus" in request ? request.focus : undefined,
  };
}

export function extractPastedSignedQuotes(input: {
  readonly text: string;
  readonly fragment: ComposerContextClipboardFragment | null;
  readonly plainTextOnly: boolean;
  readonly makeContextId: () => string;
}): {
  readonly matched: boolean;
  readonly text: string;
  readonly records: ReadonlyArray<QuoteContextRecord>;
} {
  const { text, fragment, plainTextOnly, makeContextId } = input;

  if (plainTextOnly) {
    const carried =
      fragment?.quote && "carried" in fragment.quote ? fragment.quote.carried : undefined;
    if (carried) {
      const parsed = signedBlock.parse(carried);
      if (parsed && text.trim() === carried.trim()) {
        return { matched: true, text: parsed.words, records: [] };
      }
    }
    const blocks = signedBlock.find(text);
    if (blocks.length === 0) {
      return { matched: false, text, records: [] };
    }
    let out = "";
    let cursor = 0;
    for (const block of blocks) {
      out += text.slice(cursor, block.start);
      out += block.words;
      cursor = block.end;
    }
    out += text.slice(cursor);
    return { matched: true, text: out, records: [] };
  }

  if (fragment?.quote) {
    const quoteRequest = fragment.quote;
    const carried = "carried" in quoteRequest ? quoteRequest.carried : undefined;
    const parsed = carried ? signedBlock.parse(carried) : null;
    if (!carried || text.trim() === carried.trim()) {
      const contextId = ComposerContextId.make(makeContextId());
      const label = formatQuoteChipLabel(parsed?.words ?? text);
      const record: QuoteContextRecord = {
        version: 1,
        contextId,
        label,
        kind: "quote",
        request: quoteRequest,
      };
      return {
        matched: true,
        text: formatComposerContextReference(record),
        records: [record],
      };
    }
  }

  const blocks = signedBlock.find(text);
  if (blocks.length === 0) {
    return { matched: false, text, records: [] };
  }

  const records: QuoteContextRecord[] = [];
  let out = "";
  let cursor = 0;
  for (const block of blocks) {
    out += text.slice(cursor, block.start);
    const carried = text.slice(block.start, block.end);
    const contextId = ComposerContextId.make(makeContextId());
    const label = formatQuoteChipLabel(block.words);
    const request: QuoteRequest = {
      messageId: block.statement.id,
      threadId: block.statement.to.threadId,
      environmentId: block.statement.to.environmentId,
      carried,
    };
    const record: QuoteContextRecord = {
      version: 1,
      contextId,
      label,
      kind: "quote",
      request,
    };
    records.push(record);
    out += formatComposerContextReference(record);
    cursor = block.end;
  }
  out += text.slice(cursor);
  return { matched: true, text: out, records };
}

export function splitUserMessageQuotes(
  source: string,
  records?: readonly ComposerContextRecord[],
): {
  readonly text: string;
  readonly quotes: ReadonlyArray<{
    readonly record: QuoteContextRecord;
    readonly start: number;
    readonly source: string;
  }>;
} {
  const quotes: Array<{
    readonly record: QuoteContextRecord;
    readonly start: number;
    readonly source: string;
  }> = [];
  if (!records?.some((record) => record.kind === "quote")) {
    return { text: source, quotes };
  }
  let text = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(source)) {
    if (ref.kind !== "quote") continue;
    const record = records.find((item) => item.contextId === ref.contextId);
    if (record?.kind !== "quote" || !("request" in record)) {
      continue;
    }
    quotes.push({ record, start: ref.start, source: source.slice(ref.start, ref.end) });
    text += source.slice(cursor, ref.start);
    cursor = ref.end;
    if (source[cursor] === " " && (!text || text.endsWith(" "))) cursor++;
  }
  return { text: text + source.slice(cursor), quotes };
}

export function extractQuoteRecordsFromContext(
  context: OrchestrationMessageContext | undefined,
): ReadonlyArray<QuoteContextRecord> {
  if (!context) return [];
  const out: QuoteContextRecord[] = [];
  for (const record of context.records) {
    if (record.kind === "quote" && "request" in record) {
      out.push(record);
    }
  }
  return out;
}

export function quoteCardStanding(
  quote: Quote,
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
): MessageStanding | "not_found" {
  if (quote.found === "not_found") return "not_found";
  if (!roster || roster.keys.length === 0) {
    return quote.author.createdBy === "agent" ? "agent" : "unsigned";
  }
  if (quote.signature) {
    return messageStanding(
      { createdBy: quote.author.createdBy, signature: quote.signature },
      roster,
    );
  }
  if (quote.signer) {
    return quote.signer.role === "person" ? "person" : "agent";
  }
  return quote.author.createdBy === "agent" ? "agent" : "unsigned";
}

export function resolveQuoteProofDisplay(
  quote: Extract<Quote, { found: "original" | "carried" }>,
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
  options?: {
    readonly localCheck?: DesktopLocalCheckResult | null | undefined;
    readonly liveOverride?: OverrideRecord | null | undefined;
  },
): {
  readonly display: MessageStandingDisplay;
  readonly signature?: MessageSignature | undefined;
  readonly removedKey: Pick<RosterKey, "person" | "removedAt"> | null;
} {
  const checkedLiveOverride =
    options?.liveOverride && options.liveOverride.targetUnchecked !== true
      ? options.liveOverride
      : null;
  if (!roster || roster.keys.length === 0) {
    const baseStanding: MessageStanding = quote.author.createdBy === "agent" ? "agent" : "unsigned";
    return {
      display: {
        visible: false,
        baseStanding,
        effectiveStanding: baseStanding,
        rosterKey: null,
        isUnknownKey: false,
        keyRemovedLater: false,
        multiplePeopleInRoster: false,
        macComparison: null,
        localCheck: options?.localCheck ?? null,
        override: checkedLiveOverride,
        replaces: null,
      },
      signature: quote.signature,
      removedKey: null,
    };
  }
  const standing = quoteCardStanding(quote, roster);
  const baseStanding: MessageStanding = standing === "not_found" ? "unsigned" : standing;
  const synthesizedRosterKey: RosterKey | null =
    baseStanding !== "bad_signature" && quote.signer
      ? {
          fingerprint: quote.signature?.fingerprint ?? "",
          person: quote.signer.person,
          github: [...quote.signer.github],
          role: quote.signer.role,
          publicKey: "",
          pinnedAt: quote.sentAt,
          manuallyPinned: true,
        }
      : null;

  if (quote.signature) {
    const resolved = resolveMessageStandingDisplay({
      message: { createdBy: quote.author.createdBy, signature: quote.signature },
      roster,
      localCheck: options?.localCheck,
      override: checkedLiveOverride,
    });
    const effectiveStanding: MessageStanding =
      resolved.macComparison === "mac_disagrees_bad" ||
      resolved.macComparison === "server_unknown_mac_bad"
        ? "bad_signature"
        : resolved.rosterKey === null && synthesizedRosterKey !== null
          ? baseStanding
          : resolved.effectiveStanding;
    const display: MessageStandingDisplay =
      resolved.rosterKey === null && synthesizedRosterKey !== null
        ? {
            ...resolved,
            visible: true,
            baseStanding,
            effectiveStanding,
            rosterKey: synthesizedRosterKey,
            keyRemovedLater: quote.signer?.keyRemovedLater === true,
          }
        : {
            ...resolved,
            visible: true,
            keyRemovedLater: resolved.keyRemovedLater || quote.signer?.keyRemovedLater === true,
          };
    return {
      display,
      signature: quote.signature,
      removedKey: quote.removedKey ?? display.rosterKey,
    };
  }

  const macComparison = resolveLocalMacComparison(quote.signature, options?.localCheck);
  const effectiveStanding: MessageStanding =
    macComparison === "mac_disagrees_bad" || macComparison === "server_unknown_mac_bad"
      ? "bad_signature"
      : baseStanding;
  const display: MessageStandingDisplay = {
    visible: true,
    baseStanding,
    effectiveStanding,
    rosterKey: synthesizedRosterKey,
    isUnknownKey: false,
    keyRemovedLater: quote.signer?.keyRemovedLater === true,
    multiplePeopleInRoster: false,
    macComparison,
    localCheck: options?.localCheck ?? null,
    override: checkedLiveOverride,
    replaces: null,
  };
  return {
    display,
    signature: quote.signature,
    removedKey: quote.removedKey ?? display.rosterKey,
  };
}

export function isMessageSigningFailedError(
  error: unknown,
): error is { readonly _tag: "MessageSigningFailedError"; readonly message: string } {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { readonly _tag?: unknown; readonly message?: unknown };
  return candidate._tag === "MessageSigningFailedError" && typeof candidate.message === "string";
}

export function extractSignedOnlyRejection(error: unknown): SignedOnlyRejection | null {
  if (typeof error !== "object" || error === null) return null;
  const candidate = error as { readonly signedOnly?: unknown; readonly cause?: unknown };
  if (
    typeof candidate.signedOnly === "object" &&
    candidate.signedOnly !== null &&
    "reason" in candidate.signedOnly
  ) {
    return candidate.signedOnly as SignedOnlyRejection;
  }
  if (candidate.cause !== undefined) {
    return extractSignedOnlyRejection(candidate.cause);
  }
  return null;
}
