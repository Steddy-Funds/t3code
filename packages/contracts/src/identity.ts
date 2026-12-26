import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  ClientSurface,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  MessageRef,
  MessageSignature,
  Quote,
  QuoteRequest,
  RosterRole,
  Sha256Hex,
  SignatureVerdict,
  SignedFileRef,
  SignedStatement,
  SignResult,
} from "./signedMessage.ts";

export const RosterEntryKind = Schema.Literals(["key-add", "key-remove"]);
export type RosterEntryKind = typeof RosterEntryKind.Type;

const RosterEntryBaseFields = {
  person: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  github: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(100))).check(
    Schema.isMaxLength(20),
  ),
  role: RosterRole,
  publicKey: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
} as const;

/** A key pinned manually by the user on this environment (first pin or recovery pin). */
export const PinnedRosterEntry = Schema.Struct({
  ...RosterEntryBaseFields,
  kind: Schema.Literal("key-add"),
  pinned: Schema.Literal(true),
  signedBy: Schema.Null,
  armored: Schema.Null,
});
export type PinnedRosterEntry = typeof PinnedRosterEntry.Type;

/** A key addition or removal signed by an already-pinned key in the roster. */
export const SignedRosterEntry = Schema.Struct({
  ...RosterEntryBaseFields,
  kind: RosterEntryKind,
  pinned: Schema.optional(Schema.Literal(false)),
  signedBy: TrimmedNonEmptyString,
  armored: TrimmedNonEmptyString,
});
export type SignedRosterEntry = typeof SignedRosterEntry.Type;

export const RosterEntry = Schema.Union([PinnedRosterEntry, SignedRosterEntry]);
export type RosterEntry = typeof RosterEntry.Type;

export const RosterKey = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  person: TrimmedNonEmptyString,
  github: Schema.Array(TrimmedNonEmptyString),
  role: RosterRole,
  publicKey: TrimmedNonEmptyString,
  pinnedAt: IsoDateTime,
  removedAt: Schema.optional(IsoDateTime),
  manuallyPinned: Schema.Boolean,
  signedBy: Schema.optional(TrimmedNonEmptyString),
});
export type RosterKey = typeof RosterKey.Type;

export const IdentityRosterSnapshot = Schema.Struct({
  keys: Schema.Array(RosterKey),
  log: Schema.Array(RosterEntry),
  hasRecoveryBreak: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type IdentityRosterSnapshot = typeof IdentityRosterSnapshot.Type;

export const EMPTY_IDENTITY_ROSTER_SNAPSHOT: IdentityRosterSnapshot = {
  keys: [],
  log: [],
  hasRecoveryBreak: false,
  updatedAt: null,
};

export const GitHubGpgKey = Schema.Struct({
  keyId: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  publicKey: TrimmedNonEmptyString,
  emails: Schema.Array(Schema.String),
  createdAt: Schema.optional(IsoDateTime),
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  canSign: Schema.Boolean,
});
export type GitHubGpgKey = typeof GitHubGpgKey.Type;

export const GitHubKeyPublicationStatus = Schema.Struct({
  username: TrimmedNonEmptyString,
  fingerprint: TrimmedNonEmptyString,
  published: Schema.Boolean,
  key: Schema.optional(GitHubGpgKey),
});
export type GitHubKeyPublicationStatus = typeof GitHubKeyPublicationStatus.Type;

export const OverrideHow = Schema.Literals(["withdrawn", "replaced"]);
export type OverrideHow = typeof OverrideHow.Type;

/** Carries the exact signed text so linked servers verify the signature locally; retract reasons come from `text`. */
export const OverrideRecord = Schema.Struct({
  target: MessageRef,
  by: MessageRef,
  how: OverrideHow,
  at: IsoDateTime,
  text: Schema.String,
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
  targetUnchecked: Schema.optional(Schema.Boolean),
});
export type OverrideRecord = typeof OverrideRecord.Type;

export const OverrideHolder = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  active: Schema.Boolean,
  settled: Schema.Boolean,
  alreadyNotified: Schema.Boolean,
});
export type OverrideHolder = typeof OverrideHolder.Type;

export const IdentityOverridesSnapshot = Schema.Struct({
  overrides: Schema.Array(OverrideRecord),
});
export type IdentityOverridesSnapshot = typeof IdentityOverridesSnapshot.Type;

export const UnsignedMessageSummary = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  messageId: MessageId,
  text: Schema.String,
  sentAt: IsoDateTime,
  clientSurface: Schema.optional(ClientSurface),
  creationSource: Schema.Literals(["web", "mobile", "mcp", "provider", "server"]),
  attachmentCount: NonNegativeInt,
});
export type UnsignedMessageSummary = typeof UnsignedMessageSummary.Type;

export const UnsignedMessagesFilter = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  cursor: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type UnsignedMessagesFilter = typeof UnsignedMessagesFilter.Type;

export const UnsignedMessagesPage = Schema.Struct({
  items: Schema.Array(UnsignedMessageSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type UnsignedMessagesPage = typeof UnsignedMessagesPage.Type;

export const IdentityErrorCode = Schema.Literals([
  "not_available",
  "invalid_input",
  "already_pinned",
  "roster_empty",
  "verification_failed",
  "not_found",
  "permission_denied",
  "github_unavailable",
  "storage_error",
]);
export type IdentityErrorCode = typeof IdentityErrorCode.Type;

export class IdentityError extends Schema.TaggedError<IdentityError>()("IdentityError", {
  code: IdentityErrorCode,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const IdentityPinFirstInput = Schema.Struct({
  person: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  github: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(100))).check(
    Schema.isMaxLength(20),
  ),
  role: Schema.optional(RosterRole),
  publicKey: TrimmedNonEmptyString,
  allowRecovery: Schema.optional(Schema.Boolean),
});
export type IdentityPinFirstInput = typeof IdentityPinFirstInput.Type;

export const IdentityAppendRosterEntryInput = Schema.Struct({
  entry: SignedRosterEntry,
});
export type IdentityAppendRosterEntryInput = typeof IdentityAppendRosterEntryInput.Type;

export const IdentitySyncRosterInput = Schema.Struct({
  entries: Schema.Array(SignedRosterEntry).check(Schema.isMaxLength(500)),
});
export type IdentitySyncRosterInput = typeof IdentitySyncRosterInput.Type;

export const IdentitySyncRosterResult = Schema.Struct({
  added: NonNegativeInt,
  rejected: NonNegativeInt,
  roster: IdentityRosterSnapshot,
});
export type IdentitySyncRosterResult = typeof IdentitySyncRosterResult.Type;

export const IdentityFetchGitHubKeysInput = Schema.Struct({
  username: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
});
export type IdentityFetchGitHubKeysInput = typeof IdentityFetchGitHubKeysInput.Type;

export const IdentityFetchGitHubKeysResult = Schema.Struct({
  username: TrimmedNonEmptyString,
  keys: Schema.Array(GitHubGpgKey),
});
export type IdentityFetchGitHubKeysResult = typeof IdentityFetchGitHubKeysResult.Type;

export const IdentityCheckGitHubKeyInput = Schema.Struct({
  username: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  fingerprint: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type IdentityCheckGitHubKeyInput = typeof IdentityCheckGitHubKeyInput.Type;

export const IdentityResolveQuoteInput = Schema.Struct({
  request: QuoteRequest,
});
export type IdentityResolveQuoteInput = typeof IdentityResolveQuoteInput.Type;

export const IdentityGetSignedBlockInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  format: Schema.Literals(["sig", "gpg"]),
});
export type IdentityGetSignedBlockInput = typeof IdentityGetSignedBlockInput.Type;

export const IdentityGetSignedBlockResult = Schema.Struct({
  block: Schema.String,
});
export type IdentityGetSignedBlockResult = typeof IdentityGetSignedBlockResult.Type;

export const IdentityRecordOverrideInput = Schema.Struct({
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
  text: Schema.String,
});
export type IdentityRecordOverrideInput = typeof IdentityRecordOverrideInput.Type;

export const IdentityGetOverridesInput = Schema.Struct({
  refs: Schema.Array(MessageRef).check(Schema.isMaxLength(100)),
});
export type IdentityGetOverridesInput = typeof IdentityGetOverridesInput.Type;

export const IdentityGetOverridesResult = Schema.Struct({
  overrides: Schema.Array(OverrideRecord),
});
export type IdentityGetOverridesResult = typeof IdentityGetOverridesResult.Type;

export const IdentityOverrideHoldersInput = Schema.Struct({
  ref: MessageRef,
});
export type IdentityOverrideHoldersInput = typeof IdentityOverrideHoldersInput.Type;

export const IdentityOverrideHoldersResult = Schema.Struct({
  holders: Schema.Array(OverrideHolder),
});
export type IdentityOverrideHoldersResult = typeof IdentityOverrideHoldersResult.Type;

export const IdentityNotifyOverrideInput = Schema.Struct({
  ref: MessageRef,
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(10)),
});
export type IdentityNotifyOverrideInput = typeof IdentityNotifyOverrideInput.Type;

export const IdentityNotifyOverrideResult = Schema.Struct({
  notified: Schema.Array(ThreadId),
  alreadyNotified: Schema.Array(ThreadId),
  skipped: Schema.Array(ThreadId),
});
export type IdentityNotifyOverrideResult = typeof IdentityNotifyOverrideResult.Type;

export const IdentitySyncOverridesInput = Schema.Struct({
  overrides: Schema.Array(OverrideRecord).check(Schema.isMaxLength(500)),
});
export type IdentitySyncOverridesInput = typeof IdentitySyncOverridesInput.Type;

export const IdentitySyncOverridesResult = Schema.Struct({
  added: NonNegativeInt,
  rejected: NonNegativeInt,
});
export type IdentitySyncOverridesResult = typeof IdentitySyncOverridesResult.Type;

export const IdentityConfirmPayloadInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type IdentityConfirmPayloadInput = typeof IdentityConfirmPayloadInput.Type;

export const IdentityConfirmPayloadResult = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  sentAt: IsoDateTime,
  files: Schema.Array(SignedFileRef),
  contextSha256: Schema.optional(Sha256Hex),
});
export type IdentityConfirmPayloadResult = typeof IdentityConfirmPayloadResult.Type;

export const IdentityConfirmMessageInput = Schema.Struct({
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
  text: Schema.String,
});
export type IdentityConfirmMessageInput = typeof IdentityConfirmMessageInput.Type;

export const IdentityConfirmMessageResult = Schema.Struct({
  signature: MessageSignature,
});
export type IdentityConfirmMessageResult = typeof IdentityConfirmMessageResult.Type;

export const DesktopSigningKeyInfo = Schema.Struct({
  fingerprint: TrimmedNonEmptyString,
  keyId: TrimmedNonEmptyString,
  person: TrimmedNonEmptyString,
  github: TrimmedNonEmptyString,
  publicKey: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  isDefault: Schema.Boolean,
  projectIds: Schema.Array(ProjectId),
  replacementPending: Schema.optional(Schema.Boolean),
});
export type DesktopSigningKeyInfo = typeof DesktopSigningKeyInfo.Type;

export const DesktopSigningKeysState = Schema.Struct({
  supported: Schema.Boolean,
  keys: Schema.Array(DesktopSigningKeyInfo),
  defaultFingerprint: Schema.NullOr(TrimmedNonEmptyString),
  projectKeyOverrides: Schema.Record(ProjectId, TrimmedNonEmptyString),
});
export type DesktopSigningKeysState = typeof DesktopSigningKeysState.Type;

export const DesktopCreateSigningKeyInput = Schema.Struct({
  person: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  github: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  setAsDefault: Schema.optional(Schema.Boolean),
});
export type DesktopCreateSigningKeyInput = typeof DesktopCreateSigningKeyInput.Type;

export const DesktopSignMessageInput = Schema.Struct({
  statement: SignedStatement,
  text: Schema.String,
  projectId: Schema.optional(ProjectId),
  fingerprint: Schema.optional(TrimmedNonEmptyString),
});
export type DesktopSignMessageInput = typeof DesktopSignMessageInput.Type;

export const DesktopSignRosterEntryInput = Schema.Struct({
  kind: RosterEntryKind,
  person: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  github: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(100))).check(
    Schema.isMaxLength(20),
  ),
  role: RosterRole,
  publicKey: TrimmedNonEmptyString,
  createdAt: Schema.optional(IsoDateTime),
  signingFingerprint: Schema.optional(TrimmedNonEmptyString),
});
export type DesktopSignRosterEntryInput = typeof DesktopSignRosterEntryInput.Type;

export const DesktopSignRosterEntryResult = Schema.Union([
  Schema.Struct({ is: Schema.Literal("signed"), entry: SignedRosterEntry }),
  Schema.Struct({
    is: Schema.Literal("unavailable"),
    why: Schema.Literals(["client", "no_key"]),
  }),
  Schema.Struct({ is: Schema.Literal("failed"), message: Schema.String }),
]);
export type DesktopSignRosterEntryResult = typeof DesktopSignRosterEntryResult.Type;

export const DesktopCheckMessageInput = Schema.Struct({
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
  text: Schema.String,
  roster: Schema.optional(IdentityRosterSnapshot),
});
export type DesktopCheckMessageInput = typeof DesktopCheckMessageInput.Type;

export const DesktopLocalCheckResult = Schema.Struct({
  checkedAt: IsoDateTime,
  fingerprint: Schema.String,
  verdict: SignatureVerdict,
  signerName: Schema.optional(TrimmedNonEmptyString),
  signerGithub: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  keyRemovedLater: Schema.optional(Schema.Boolean),
});
export type DesktopLocalCheckResult = typeof DesktopLocalCheckResult.Type;

export type DesktopSignResult = SignResult;

export const IDENTITY_WS_METHODS = {
  identityGetRoster: "identity.getRoster",
  identitySubscribeRoster: "identity.subscribeRoster",
  identityPinFirst: "identity.pinFirst",
  identityAppendRosterEntry: "identity.appendRosterEntry",
  identitySyncRoster: "identity.syncRoster",
  identityFetchGitHubKeys: "identity.fetchGitHubKeys",
  identityCheckGitHubKey: "identity.checkGitHubKey",
  identityResolveQuote: "identity.resolveQuote",
  identityGetSignedBlock: "identity.getSignedBlock",
  identityRecordOverride: "identity.recordOverride",
  identityGetOverrides: "identity.getOverrides",
  identityOverrideHolders: "identity.overrideHolders",
  identityNotifyOverride: "identity.notifyOverride",
  identitySyncOverrides: "identity.syncOverrides",
  identitySubscribeOverrides: "identity.subscribeOverrides",
  identityListUnsignedMessages: "identity.listUnsignedMessages",
  identityGetConfirmPayload: "identity.getConfirmPayload",
  identityConfirmMessage: "identity.confirmMessage",
} as const;

const IdentityRpcError = Schema.Union([IdentityError, EnvironmentAuthorizationError]);

export const WsIdentityRpcs = [
  Rpc.make(IDENTITY_WS_METHODS.identityGetRoster, {
    payload: Schema.Struct({}),
    success: IdentityRosterSnapshot,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identitySubscribeRoster, {
    payload: Schema.Struct({}),
    success: IdentityRosterSnapshot,
    error: IdentityRpcError,
    stream: true,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityPinFirst, {
    payload: IdentityPinFirstInput,
    success: IdentityRosterSnapshot,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityAppendRosterEntry, {
    payload: IdentityAppendRosterEntryInput,
    success: IdentityRosterSnapshot,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identitySyncRoster, {
    payload: IdentitySyncRosterInput,
    success: IdentitySyncRosterResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityFetchGitHubKeys, {
    payload: IdentityFetchGitHubKeysInput,
    success: IdentityFetchGitHubKeysResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityCheckGitHubKey, {
    payload: IdentityCheckGitHubKeyInput,
    success: GitHubKeyPublicationStatus,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityResolveQuote, {
    payload: IdentityResolveQuoteInput,
    success: Quote,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityGetSignedBlock, {
    payload: IdentityGetSignedBlockInput,
    success: IdentityGetSignedBlockResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityRecordOverride, {
    payload: IdentityRecordOverrideInput,
    success: OverrideRecord,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityGetOverrides, {
    payload: IdentityGetOverridesInput,
    success: IdentityGetOverridesResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityOverrideHolders, {
    payload: IdentityOverrideHoldersInput,
    success: IdentityOverrideHoldersResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityNotifyOverride, {
    payload: IdentityNotifyOverrideInput,
    success: IdentityNotifyOverrideResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identitySyncOverrides, {
    payload: IdentitySyncOverridesInput,
    success: IdentitySyncOverridesResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identitySubscribeOverrides, {
    payload: Schema.Struct({}),
    success: IdentityOverridesSnapshot,
    error: IdentityRpcError,
    stream: true,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityListUnsignedMessages, {
    payload: UnsignedMessagesFilter,
    success: UnsignedMessagesPage,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityGetConfirmPayload, {
    payload: IdentityConfirmPayloadInput,
    success: IdentityConfirmPayloadResult,
    error: IdentityRpcError,
  }),
  Rpc.make(IDENTITY_WS_METHODS.identityConfirmMessage, {
    payload: IdentityConfirmMessageInput,
    success: IdentityConfirmMessageResult,
    error: IdentityRpcError,
  }),
] as const;
