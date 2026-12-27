import * as Schema from "effect/Schema";

import {
  ClientSurface,
  EnvironmentId,
  ForwardCompatibleOptional,
  IsoDateTime,
  MessageId,
  NonBlankString,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const SIGNER_PATTERN = /^[a-z][a-z0-9-]{0,31}:[^\s\x00-\x1f\x7f"'<>\\,;]+$/;
export const Signer = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.isPattern(SIGNER_PATTERN),
);
export type Signer = typeof Signer.Type;

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const Sha256Hex = Schema.String.check(Schema.isPattern(SHA256_HEX_PATTERN));
export type Sha256Hex = typeof Sha256Hex.Type;

export const MessageRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
});
export type MessageRef = typeof MessageRef.Type;

export const SIGNED_STATEMENT_KINDS = [
  "message",
  "edit",
  "answer",
  "approval",
  "schedule",
  "mail-reply",
  "confirm",
  "retract",
] as const;
export const SignedStatementKind = Schema.Literals(SIGNED_STATEMENT_KINDS);
export type SignedStatementKind = typeof SignedStatementKind.Type;

export const SignedAnswerRef = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  sha256: Schema.optional(Sha256Hex),
});
export type SignedAnswerRef = typeof SignedAnswerRef.Type;

export const SignedFileRef = Schema.Struct({
  sha256: Sha256Hex,
  name: NonBlankString.check(Schema.isMaxLength(512)),
});
export type SignedFileRef = typeof SignedFileRef.Type;

export const SignedStatement = Schema.Struct({
  version: Schema.Literal(1),
  signers: Schema.Array(Signer).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  to: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
  id: MessageId,
  date: IsoDateTime,
  kind: SignedStatementKind,
  answers: Schema.optional(Schema.Array(SignedAnswerRef).check(Schema.isMaxLength(64))),
  overrides: Schema.optional(MessageRef),
  sent: Schema.optional(IsoDateTime),
  files: Schema.Array(SignedFileRef).check(Schema.isMaxLength(200)),
  contextSha256: Schema.optional(Sha256Hex),
});
export type SignedStatement = typeof SignedStatement.Type;

export const SIGNATURE_PROBLEMS = [
  "unreadable",
  "mismatch",
  "wrong_address",
  "reused",
  "outdated_edit",
  "file_changed",
  "context_changed",
  "key_removed",
  "wrong_signer",
] as const;
export const SignatureProblem = Schema.Literals(SIGNATURE_PROBLEMS);
export type SignatureProblem = typeof SignatureProblem.Type;

export const SignatureVerdict = Schema.Union([
  Schema.Struct({ is: Schema.Literal("valid") }),
  Schema.Struct({ is: Schema.Literal("unknown_key") }),
  Schema.Struct({ is: Schema.Literal("bad"), why: SignatureProblem }),
]);
export type SignatureVerdict = typeof SignatureVerdict.Type;

export const SignedOnlyRejection = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("unsigned") }),
  Schema.Struct({ reason: Schema.Literal("unknown_key") }),
  Schema.Struct({ reason: Schema.Literal("bad_signature"), problem: SignatureProblem }),
]);
export type SignedOnlyRejection = typeof SignedOnlyRejection.Type;

export const SignedMessageSubmission = Schema.Struct({
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
});
export type SignedMessageSubmission = typeof SignedMessageSubmission.Type;

export const MessageSignature = Schema.Struct({
  signedText: Schema.optionalKey(Schema.String),
  statement: SignedStatement,
  armored: TrimmedNonEmptyString,
  fingerprint: Schema.String,
  checkedAt: IsoDateTime,
  verdict: SignatureVerdict,
});
export type MessageSignature = typeof MessageSignature.Type;

export const MessageStanding = Schema.Literals(["person", "agent", "unsigned", "bad_signature"]);
export type MessageStanding = typeof MessageStanding.Type;

export const SignResult = Schema.Union([
  Schema.Struct({ is: Schema.Literal("signed"), armored: TrimmedNonEmptyString }),
  Schema.Struct({
    is: Schema.Literal("unavailable"),
    why: Schema.Literals(["client", "no_key"]),
  }),
  Schema.Struct({ is: Schema.Literal("failed"), message: Schema.String }),
]);
export type SignResult = typeof SignResult.Type;

export const QuoteRequest = Schema.Union([
  Schema.Struct({
    messageId: MessageId,
    threadId: Schema.optional(ThreadId),
    environmentId: Schema.optional(EnvironmentId),
    focus: Schema.optional(TrimmedNonEmptyString),
    carried: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    carried: TrimmedNonEmptyString,
  }),
]);
export type QuoteRequest = typeof QuoteRequest.Type;

export const QuotedAnswer = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  covered: Schema.Boolean,
  hashMatches: Schema.optional(Schema.Boolean),
});
export type QuotedAnswer = typeof QuotedAnswer.Type;

export const QuoteOverride = Schema.Struct({
  by: MessageRef,
  how: Schema.Literals(["withdrawn", "replaced"]),
  at: IsoDateTime,
  reason: Schema.optional(Schema.String),
});
export type QuoteOverride = typeof QuoteOverride.Type;

export const QuotedChipSummary = Schema.Struct({
  kind: TrimmedNonEmptyString,
  label: Schema.String,
  content: Schema.optional(Schema.String),
});
export type QuotedChipSummary = typeof QuotedChipSummary.Type;

export const MessageAuthorActor = Schema.Literals(["user", "agent", "system"]);
export type MessageAuthorActor = typeof MessageAuthorActor.Type;

export const RosterRole = Schema.Literals(["person", "agent", "swarm"]);
export type RosterRole = typeof RosterRole.Type;

/** Roster-verified identity of a quote's signer, filled only by the verifying server. */
export const QuotedSigner = Schema.Struct({
  person: TrimmedNonEmptyString,
  github: Schema.Array(TrimmedNonEmptyString),
  role: RosterRole,
  checkedSigners: Schema.optional(Schema.Array(Signer)),
  uncheckedSigners: Schema.optional(Schema.Array(Signer)),
  keyRemovedLater: Schema.optional(Schema.Boolean),
});
export type QuotedSigner = typeof QuotedSigner.Type;

export const QuotedRemovedKey = Schema.Struct({
  person: TrimmedNonEmptyString,
  removedAt: IsoDateTime,
});
export type QuotedRemovedKey = typeof QuotedRemovedKey.Type;

export const PeerAttestedQuoteAnswer = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  hashValue: Schema.optional(Schema.Unknown),
});
export type PeerAttestedQuoteAnswer = typeof PeerAttestedQuoteAnswer.Type;

export const PeerSignedQuoteMeta = Schema.Struct({
  messageId: MessageId,
  isOriginal: Schema.Boolean,
  author: Schema.Struct({
    createdBy: MessageAuthorActor,
    senderThreadId: Schema.optional(ThreadId),
  }),
  clientSurface: ForwardCompatibleOptional(ClientSurface),
  laterFromSigner: Schema.optional(
    Schema.Struct({
      signed: NonNegativeInt,
      unsigned: NonNegativeInt,
    }),
  ),
  chips: Schema.optional(Schema.Array(QuotedChipSummary)),
});
export type PeerSignedQuoteMeta = typeof PeerSignedQuoteMeta.Type;

/**
 * Server-to-server envelope for an unsigned original quoted across a peer link.
 * Never exposed on MCP tool inputs; the receiving server sets `attestedBy` from the peer link.
 */
export const PeerAttestedQuote = Schema.Struct({
  source: MessageRef,
  text: Schema.String,
  author: Schema.Struct({
    createdBy: MessageAuthorActor,
    senderThreadId: Schema.optional(ThreadId),
  }),
  clientSurface: ForwardCompatibleOptional(ClientSurface),
  sentAt: IsoDateTime,
  answers: Schema.optional(Schema.Array(PeerAttestedQuoteAnswer)),
  focus: Schema.optional(Schema.String),
  laterFromSigner: Schema.optional(
    Schema.Struct({
      signed: NonNegativeInt,
      unsigned: NonNegativeInt,
    }),
  ),
  chips: Schema.optional(Schema.Array(QuotedChipSummary)),
});
export type PeerAttestedQuote = typeof PeerAttestedQuote.Type;

const QuotedFields = {
  source: MessageRef,
  text: Schema.String,
  author: Schema.Struct({
    createdBy: MessageAuthorActor,
    senderThreadId: Schema.optional(ThreadId),
  }),
  clientSurface: ForwardCompatibleOptional(ClientSurface),
  signer: Schema.optional(QuotedSigner),
  removedKey: Schema.optional(QuotedRemovedKey),
  sentAt: IsoDateTime,
  signedAt: Schema.optional(IsoDateTime),
  answers: Schema.optional(Schema.Array(QuotedAnswer)),
  focus: Schema.optional(Schema.String),
  overridden: Schema.optional(QuoteOverride),
  laterFromSigner: Schema.Struct({
    signed: NonNegativeInt,
    unsigned: NonNegativeInt,
  }),
  chips: Schema.optional(Schema.Array(QuotedChipSummary)),
} as const;

export const Quoted = Schema.Struct(QuotedFields);
export type Quoted = typeof Quoted.Type;

export const Quote = Schema.Union([
  Schema.Struct({
    found: Schema.Literal("original"),
    ...QuotedFields,
    signature: Schema.optional(MessageSignature),
    attestedBy: Schema.optional(EnvironmentId),
    carriedText: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    found: Schema.Literal("carried"),
    ...QuotedFields,
    signature: MessageSignature,
  }),
  Schema.Struct({
    found: Schema.Literal("not_found"),
    text: Schema.String,
    claimed: Schema.optional(MessageRef),
    reason: Schema.optional(Schema.Literals(["timeout"])),
  }),
]);
export type Quote = typeof Quote.Type;

export function messageStanding(
  message: {
    readonly createdBy: MessageAuthorActor;
    readonly signature?: MessageSignature | undefined;
  },
  roster: {
    readonly keys: ReadonlyArray<{ readonly fingerprint: string; readonly role: RosterRole }>;
  },
): MessageStanding {
  const { signature } = message;
  if (signature !== undefined) {
    if (signature.verdict.is === "bad") return "bad_signature";
    if (signature.verdict.is === "valid") {
      const normalized = signature.fingerprint.trim().toUpperCase();
      const key = roster.keys.find(
        (candidate) => candidate.fingerprint.trim().toUpperCase() === normalized,
      );
      if (key !== undefined) {
        return key.role === "person" ? "person" : "agent";
      }
      return message.createdBy === "agent" ? "agent" : "unsigned";
    }
    return message.createdBy === "agent" ? "agent" : "unsigned";
  }
  return message.createdBy === "agent" ? "agent" : "unsigned";
}
