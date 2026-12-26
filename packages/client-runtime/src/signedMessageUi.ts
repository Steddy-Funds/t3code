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
  type Quote,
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
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { signedBlock } from "@t3tools/shared/signedText";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg, type Msg } from "gt-i18n";

export type LocalMacCheckComparison =
  | "matches"
  | "mac_disagrees_bad"
  | "server_disagrees_bad"
  | "mac_unknown_key";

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

export function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/\s+/g, "").toUpperCase();
}

export function formatFingerprint(fingerprint: string): string {
  const normalized = normalizeFingerprint(fingerprint);
  if (normalized.length === 0) return "";
  return normalized.replace(/(.{4})(?=.)/g, "$1 ");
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

export function countRosterPeople(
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

export function resolveLocalMacComparison(
  serverSignature: MessageSignature | undefined,
  localCheck: DesktopLocalCheckResult | null | undefined,
): LocalMacCheckComparison | null {
  if (!serverSignature || !localCheck) return null;
  const serverIsValid = serverSignature.verdict.is === "valid";
  const serverIsBad = serverSignature.verdict.is === "bad";
  if (serverIsValid && localCheck.verdict.is === "valid") return "matches";
  if (serverIsValid && localCheck.verdict.is === "bad") return "mac_disagrees_bad";
  if (serverIsBad && localCheck.verdict.is === "valid") return "server_disagrees_bad";
  if (serverIsValid && localCheck.verdict.is === "unknown_key") return "mac_unknown_key";
  if (serverIsBad && localCheck.verdict.is === "bad") return "matches";
  if (localCheck.verdict.is === "bad") return "mac_disagrees_bad";
  return "mac_unknown_key";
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
    macComparison === "mac_disagrees_bad" ? "bad_signature" : baseStanding;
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
      return msg("The words do not match what was signed.");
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
        ? msg("This server only accepts signed messages. Send from the Mac app to sign.")
        : msg("This server only accepts signed messages.");
    case "unknown_key":
      return msg("Your signing key is not pinned on this server.");
    case "bad_signature":
      return signatureProblemMessage(rejection.problem, options?.rosterKey, options?.locale);
  }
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
        text: input.text,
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
        text: input.text,
        armored: input.signature.armored,
      },
      "gpg",
    );
  } catch {
    return null;
  }
}

export function canMacKeyPersonSignTarget(input: {
  readonly roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined;
  readonly desktopKeys: Pick<DesktopSigningKeysState, "keys"> | null | undefined;
  readonly signature: MessageSignature | undefined;
}): boolean {
  if (!input.roster || input.roster.keys.length === 0) return false;
  if (!input.desktopKeys || input.desktopKeys.keys.length === 0) return false;
  if (!input.signature || input.signature.verdict.is !== "valid") return false;
  const targetKey = findRosterKey(input.roster, input.signature.fingerprint);
  if (!targetKey || targetKey.role !== "person") return false;
  const targetFp = normalizeFingerprint(input.signature.fingerprint);
  for (const localKey of input.desktopKeys.keys) {
    if (normalizeFingerprint(localKey.fingerprint) === targetFp) {
      return true;
    }
    const localRosterKey = findRosterKey(input.roster, localKey.fingerprint);
    if (
      localRosterKey &&
      localRosterKey.role === "person" &&
      localRosterKey.person === targetKey.person
    ) {
      return true;
    }
  }
  return false;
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

export function parseQuoteRequestPreview(request: QuoteRequest): ParsedQuoteRequestPreview {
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
  if (quote.signature) {
    if (roster) {
      return messageStanding(
        { createdBy: quote.author.createdBy, signature: quote.signature },
        roster,
      );
    }
    if (quote.signature.verdict.is === "bad") return "bad_signature";
  }
  if (quote.signer) {
    return quote.signer.role === "person" ? "person" : "agent";
  }
  return quote.author.createdBy === "agent" ? "agent" : "unsigned";
}

export function resolveQuoteProofDisplay(
  quote: Extract<Quote, { found: "original" | "carried" }>,
  roster: Pick<IdentityRosterSnapshot, "keys"> | null | undefined,
): {
  readonly display: MessageStandingDisplay;
  readonly signature?: MessageSignature | undefined;
  readonly removedKey: Pick<RosterKey, "person" | "removedAt"> | null;
} {
  const standing = quoteCardStanding(quote, roster);
  const effectiveStanding: MessageStanding = standing === "not_found" ? "unsigned" : standing;
  const synthesizedRosterKey: RosterKey | null =
    effectiveStanding !== "bad_signature" && quote.signer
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

  if (quote.signature && roster && roster.keys.length > 0) {
    const resolved = resolveMessageStandingDisplay({
      message: { createdBy: quote.author.createdBy, signature: quote.signature },
      roster,
    });
    const display: MessageStandingDisplay =
      resolved.rosterKey === null && synthesizedRosterKey !== null
        ? {
            ...resolved,
            visible: true,
            baseStanding: effectiveStanding,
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

  const display: MessageStandingDisplay = {
    visible: true,
    baseStanding: effectiveStanding,
    effectiveStanding,
    rosterKey: synthesizedRosterKey,
    isUnknownKey: quote.signature?.verdict.is === "unknown_key",
    keyRemovedLater: quote.signer?.keyRemovedLater === true,
    multiplePeopleInRoster: false,
    macComparison: null,
    localCheck: null,
    override: null,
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
