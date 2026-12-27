import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  IdentityError,
  type IdentityGetSignedBlockInput,
  type IdentityGetSignedBlockResult,
  type IdentityRosterSnapshot,
  MessageId,
  type MessageRef,
  type MessageSignature,
  type OrchestrationMessageContext,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  type PeerAttestedQuote,
  type PeerAttestedQuoteAnswer,
  type PeerSignedQuoteMeta,
  type ProjectId,
  type Quote,
  type QuoteContextRecord,
  type QuoteOverride,
  type QuoteRequest,
  type QuotedAnswer,
  type QuotedChipSummary,
  type QuotedRemovedKey,
  type QuotedSigner,
  RuntimeRequestId,
  type Signer,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  formatContextPayloadForProvider,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import {
  approvalFeedbackRequestId,
  approvalMessageId,
  approvalRequestAnswerValue,
  approvalRequestIdFromMessageId,
  formatApprovalSignedText,
  userInputRequestAnswerValue,
} from "@t3tools/shared/questionAnswers";
import {
  canonicalAnswerSha256,
  extractSignatureBody,
  sha256Hex,
  type FoundSignedBlock,
  signedBlock,
} from "@t3tools/shared/signedText";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { fencingLinkOrigin } from "../mcp/linkOrigin.ts";
import { readableDelegatedTaskId, readCaller } from "../mcp/threadAccess.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as IdentityRoster from "./IdentityRoster.ts";
import * as Overrides from "./Overrides.ts";
import * as SignatureCheck from "./SignatureCheck.ts";

const ANSWER_MAX_CHARS = 8_000;
const ANSWER_UNAVAILABLE_TEXT = "(answered message not available here)";
const isTruncatedAnswerDisplay = (text: string): boolean =>
  text.includes("more characters; read the rest with t3_thread_read");
const REMOTE_LOOKUP_MS = 5000;
const MAX_REMOTE_BLOCKS = 5;
const MAX_EXTRACTED_QUOTES = 100;
const QUOTE_UNAVAILABLE_MESSAGE = "Cannot quote that message.";
const MAX_FLATTEN_HOPS = 8;
const MAX_REMOTE_PAGES = 20;
const MAX_REMOTE_TEXT_PAGES = 20;
const MAX_FORK_TIMELINE_PAGES = 10;
const REMOTE_PAGE_LIMIT = 100;
const REMOTE_PAGE_CHARS = 20_000;
const CONTROL_AND_BIDI = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]+/gu;

export interface QuoteCallerContext {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly linkOriginSessionId?: string;
  readonly capabilities?: ReadonlySet<string>;
  readonly attestedBy?: EnvironmentId;
  readonly linkedEnvironments?: boolean;
  readonly peerAnswers?: ReadonlyArray<PeerAttestedQuoteAnswer>;
  readonly peerSignedQuotesMeta?: ReadonlyArray<PeerSignedQuoteMeta>;
  readonly externalUntrusted?: boolean;
  readonly remoteDeadline?: number;
  readonly scope?: McpInvocationContext.McpInvocationScope;
}

export const quoteCallerFromScope = (
  scope: McpInvocationContext.McpInvocationScope,
): QuoteCallerContext => {
  const fenced = fencingLinkOrigin({ scope, caller: undefined });
  return {
    environmentId: scope.environmentId,
    ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
    ...(fenced === undefined ? {} : { linkOriginSessionId: fenced.sessionId }),
    capabilities: scope.capabilities,
    ...(scope.client?.linked === true &&
    scope.thread === undefined &&
    scope.client.peerEnvironmentId !== undefined
      ? { attestedBy: scope.client.peerEnvironmentId }
      : {}),
    ...(scope.linkedEnvironments === undefined
      ? {}
      : { linkedEnvironments: scope.linkedEnvironments }),
    ...(scope.client?.peerQuoteAnswers === undefined
      ? {}
      : { peerAnswers: scope.client.peerQuoteAnswers }),
    ...(scope.client?.peerSignedQuotesMeta === undefined
      ? {}
      : { peerSignedQuotesMeta: scope.client.peerSignedQuotesMeta }),
    scope,
  };
};

const stripControls = (value: string): string => value.replace(CONTROL_AND_BIDI, " ").trim();

const quoteRecordLabel = (quote: Quote): string => {
  if (quote.found === "not_found") {
    const id = quote.claimed?.messageId;
    return sanitizeComposerContextLabel(
      id === undefined ? "Unverified quote" : `Quote ${stripControls(id)}`,
      "quote",
    );
  }
  const who =
    quote.signer?.person ??
    (quote.author.createdBy === "agent"
      ? "Agent"
      : quote.found === "original" && quote.attestedBy !== undefined
        ? `Unsigned (${quote.attestedBy})`
        : "Unsigned");
  const snippet = stripControls(quote.focus ?? quote.text).slice(0, 64);
  const raw = snippet.length > 0 ? `${stripControls(who)}: ${snippet}` : stripControls(who);
  return sanitizeComposerContextLabel(raw, "quote");
};

const buildQuoteContextRecord = (
  request: QuoteRequest,
  quote: Quote,
  seed: string,
): QuoteContextRecord => ({
  version: 1,
  kind: "quote",
  contextId: toKindScopedComposerContextId("quote", seed),
  label: quoteRecordLabel(quote),
  request,
  quote,
});

export const appendQuoteReferences = (
  text: string,
  records: ReadonlyArray<QuoteContextRecord>,
  existing?: OrchestrationMessageContext,
): {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
} => {
  if (records.length === 0) {
    return { text, context: existing };
  }
  const existingRecords = existing?.records ?? [];
  const usedIds = new Set<string>(existingRecords.map((record) => record.contextId));
  const referencedIds = new Set<string>(
    collectComposerContextReferences(text).map((occurrence) => occurrence.contextId),
  );
  const uniqueRecords: QuoteContextRecord[] = [];
  const refsToAppend: string[] = [];
  for (const record of records) {
    let contextId = record.contextId;
    let suffix = 2;
    while (usedIds.has(contextId)) {
      contextId = toKindScopedComposerContextId("quote", `${record.contextId}_${suffix}`);
      suffix += 1;
    }
    usedIds.add(contextId);
    const normalized: QuoteContextRecord =
      contextId === record.contextId ? record : { ...record, contextId };
    uniqueRecords.push(normalized);
    if (!referencedIds.has(normalized.contextId)) {
      refsToAppend.push(formatComposerContextReference(normalized));
      referencedIds.add(normalized.contextId);
    }
  }
  const nextText =
    refsToAppend.length === 0
      ? text
      : text.trim().length === 0
        ? refsToAppend.join("\n")
        : `${text}\n\n${refsToAppend.join("\n")}`;
  return {
    text: nextText,
    context: {
      version: 1,
      records: [...existingRecords, ...uniqueRecords],
    },
  };
};

const fallbackAnnotations = (
  quote: Extract<Quote, { readonly found: "original" | "carried" }>,
): ReadonlyArray<string> => {
  const lines: string[] = [];
  if (quote.clientSurface !== undefined) {
    lines.push(`Sent from: ${stripControls(quote.clientSurface)}`);
  }
  if (quote.focus !== undefined) {
    lines.push(`Focus: ${stripControls(quote.focus)}`);
  }
  if (quote.signature?.verdict.is === "bad") {
    lines.push(
      quote.signature.verdict.why === "key_removed" && quote.removedKey !== undefined
        ? `Warning: bad signature (key of ${stripControls(quote.removedKey.person)} removed on ${stripControls(quote.removedKey.removedAt)})`
        : `Warning: bad signature (${quote.signature.verdict.why})`,
    );
  }
  if (quote.overridden !== undefined) {
    const reason =
      quote.overridden.reason === undefined ? "" : ` (${stripControls(quote.overridden.reason)})`;
    lines.push(`Note: ${quote.overridden.how} at ${stripControls(quote.overridden.at)}${reason}`);
  }
  for (const answer of quote.answers ?? []) {
    lines.push(
      `Answers ${stripControls(answer.messageId)}: ${
        answer.hashMatches === false
          ? "(answered a different text than the one here)"
          : stripControls(answer.text).slice(0, 200)
      }`,
    );
  }
  const { signed, unsigned } = quote.laterFromSigner;
  if (signed > 0 || unsigned > 0) {
    const who = quote.signer?.person ? stripControls(quote.signer.person) : "Signer";
    const parts: string[] = [];
    if (signed > 0) parts.push(`${signed} later signed message${signed === 1 ? "" : "s"}`);
    if (unsigned > 0) parts.push(`${unsigned} later unsigned message${unsigned === 1 ? "" : "s"}`);
    lines.push(`Note: ${who} wrote ${parts.join(" and ")} there.`);
  }
  return lines;
};

export const formatQuoteAsPlainFallback = (quote: Quote): string => {
  if (quote.found === "not_found") {
    if (quote.reason === "timeout") {
      return quote.claimed === undefined
        ? "Quote could not be checked: remote machine could not be reached in time."
        : `Quote could not be checked: ${stripControls(quote.claimed.environmentId)} could not be reached in time for message ${stripControls(quote.claimed.messageId)}.`;
    }
    const id = quote.claimed?.messageId;
    return id === undefined
      ? "Quote cannot be found."
      : `Quote cannot be found for message ${stripControls(id)}.`;
  }
  const notes = fallbackAnnotations(quote);
  if (quote.signature !== undefined) {
    try {
      const rendered = signedBlock.render(
        {
          statement: quote.signature.statement,
          text: quote.text,
          armored: quote.signature.armored,
        },
        "sig",
      );
      return notes.length === 0 ? rendered : `${rendered}\n${notes.join("\n")}`;
    } catch {
      return `Quote cannot be found for message ${stripControls(quote.source.messageId)}.`;
    }
  }
  const source = `t3-thread://v2/${stripControls(quote.source.environmentId)}/${stripControls(quote.source.threadId)} (message ${stripControls(quote.source.messageId)})`;
  const who =
    quote.author.createdBy === "agent"
      ? quote.author.senderThreadId === undefined
        ? "agent message"
        : `agent message from ${stripControls(quote.author.senderThreadId)}`
      : quote.found === "original" && quote.attestedBy !== undefined
        ? `unsigned message according to ${stripControls(quote.attestedBy)}`
        : "unsigned message";
  const body = quote.text
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  const base = `[Quoted ${who} from ${source} at ${stripControls(quote.sentAt)}]\n${body}`;
  return notes.length === 0 ? base : `${base}\n${notes.join("\n")}`;
};

const parseIsoMs = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : undefined;
};

const effectiveMessageTimeMs = (message: OrchestrationV2ConversationMessage): number => {
  const firstSight = DateTime.toEpochMillis(message.createdAt);
  const sig = message.signature;
  if (sig === undefined || sig.verdict.is !== "valid") return firstSight;
  const signedRef =
    sig.statement.kind === "confirm"
      ? parseIsoMs(sig.statement.sent)
      : parseIsoMs(sig.statement.date);
  return signedRef === undefined ? firstSight : Math.min(signedRef, firstSight);
};

const signerFromRoster = (
  signature: MessageSignature | undefined,
  roster: IdentityRosterSnapshot,
): QuotedSigner | undefined => {
  if (signature === undefined || signature.verdict.is !== "valid") return undefined;
  const fp = signature.fingerprint.trim().toUpperCase();
  const key = roster.keys.find((candidate) => candidate.fingerprint.trim().toUpperCase() === fp);
  if (key === undefined) return undefined;
  const githubSet = new Set(key.github.map((login) => login.toLowerCase()));
  const checkedSigners: Signer[] = [];
  const uncheckedSigners: Signer[] = [];
  for (const signer of signature.statement.signers) {
    if (
      signer.startsWith("github:") &&
      githubSet.has(signer.slice("github:".length).toLowerCase())
    ) {
      checkedSigners.push(signer);
    } else {
      uncheckedSigners.push(signer);
    }
  }
  return {
    person: key.person,
    github: key.github,
    role: key.role,
    ...(checkedSigners.length > 0 ? { checkedSigners } : {}),
    ...(uncheckedSigners.length > 0 ? { uncheckedSigners } : {}),
    ...(key.removedAt !== undefined ? { keyRemovedLater: true } : {}),
  };
};

const removedKeyFromRoster = (
  signature: MessageSignature | undefined,
  roster: IdentityRosterSnapshot,
): QuotedRemovedKey | undefined => {
  if (
    signature === undefined ||
    signature.verdict.is !== "bad" ||
    signature.verdict.why !== "key_removed"
  )
    return undefined;
  const fp = signature.fingerprint.trim().toUpperCase();
  const key = roster.keys.find(
    (candidate) =>
      candidate.fingerprint.trim().toUpperCase() === fp && candidate.removedAt !== undefined,
  );
  if (key === undefined || key.removedAt === undefined) return undefined;
  return { person: key.person, removedAt: key.removedAt };
};

const countLaterFromSigner = (
  target: OrchestrationV2ConversationMessage,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  roster: IdentityRosterSnapshot,
  targetSigner: QuotedSigner | undefined,
): { readonly signed: number; readonly unsigned: number } => {
  if (targetSigner === undefined && target.createdBy !== "user") {
    return { signed: 0, unsigned: 0 };
  }
  const targetTime = effectiveMessageTimeMs(target);
  const targetIndex = messages.findIndex((candidate) => candidate.id === target.id);
  const keyPersonByFp = new Map(
    roster.keys.map((key) => [key.fingerprint.trim().toUpperCase(), key] as const),
  );
  let signed = 0;
  let unsigned = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const candidate = messages[i]!;
    if (candidate.id === target.id || candidate.role !== "user") continue;
    const candidateTime = effectiveMessageTimeMs(candidate);
    if (candidateTime < targetTime) continue;
    if (candidateTime === targetTime && targetIndex !== -1 && i <= targetIndex) continue;
    const sig = candidate.signature;
    if (sig !== undefined && sig.verdict.is === "valid") {
      const candidateKey = keyPersonByFp.get(sig.fingerprint.trim().toUpperCase());
      if (candidateKey === undefined) {
        if (candidate.createdBy === "user") unsigned += 1;
        continue;
      }
      if (targetSigner !== undefined) {
        if (
          candidateKey.person === targetSigner.person &&
          candidateKey.role === targetSigner.role
        ) {
          signed += 1;
        }
      } else if (candidateKey.role === "person") {
        signed += 1;
      }
      continue;
    }
    if (candidate.createdBy === "user" && (sig === undefined || sig.verdict.is === "unknown_key")) {
      unsigned += 1;
    }
  }
  return { signed, unsigned };
};

const formatAnswerText = (
  rawText: string,
  source: MessageRef,
  localEnvId: EnvironmentId,
  messageId: string,
  itemId?: string,
): string => {
  if (rawText.length <= ANSWER_MAX_CHARS) return rawText;
  const opening = rawText.slice(0, ANSWER_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  const remaining = rawText.length - opening.length;
  const envArg =
    source.environmentId === localEnvId
      ? ""
      : ` environmentId="${stripControls(source.environmentId)}"`;
  const itemArg =
    itemId === undefined
      ? `, find messageId="${stripControls(messageId)}", then read again with its itemId and`
      : ` itemId="${stripControls(itemId)}"`;
  return `${opening}\n... (${remaining} more characters; read the rest with t3_thread_read threadId="${stripControls(source.threadId)}"${envArg}${itemArg} textOffset=${opening.length})`;
};

const chipContentFromRecord = (record: ComposerContextRecord): string | undefined => {
  if ("payload" in record) {
    return formatContextPayloadForProvider(record);
  }
  switch (record.kind) {
    case "image":
    case "file":
      return `${record.name} (${record.mimeType}, ${record.sizeBytes} bytes)`;
    case "terminal":
      return `${record.terminalLabel} (${record.lineStart}-${record.lineEnd})\n${record.text}`;
    case "element":
      return [
        record.pageTitle ? `${record.pageTitle} (${record.pageUrl})` : record.pageUrl,
        `${record.tagName} ${record.selector}`,
        record.htmlPreview,
      ]
        .filter((part) => part.trim().length > 0)
        .join("\n");
    case "preview-annotation":
      return [
        record.pageTitle ? `${record.pageTitle} (${record.pageUrl})` : record.pageUrl,
        record.comment,
        record.targetSummary ?? "",
      ]
        .filter((part) => part.trim().length > 0)
        .join("\n");
    case "review-comment":
      return [
        record.image
          ? `${record.image.name} (pin ${record.image.pin})`
          : `${record.filePath} ${record.rangeLabel}`,
        record.text,
        record.diff,
      ]
        .filter((part) => part.trim().length > 0)
        .join("\n");
    case "mention":
      return record.path;
    case "skill":
      return record.name;
    case "thread":
      return `${record.title} (t3-thread://v2/${record.environmentId}/${record.threadId})`;
    case "environment":
      return `${record.label} (${record.environmentId})`;
    case "response":
      return record.citation.text;
    case "quote":
      return undefined;
  }
};

export const chipsFromOriginalMessage = (
  message: Pick<OrchestrationV2ConversationMessage, "attachments" | "context">,
): ReadonlyArray<QuotedChipSummary> => {
  const chips: QuotedChipSummary[] = [];
  const coveredAttachments = new Set<string>();
  for (const record of message.context?.records ?? []) {
    if (record.kind === "quote") continue;
    if ((record.kind === "file" || record.kind === "image") && "attachmentId" in record) {
      coveredAttachments.add(record.attachmentId);
    }
    const content = chipContentFromRecord(record);
    chips.push({
      kind: record.kind,
      label: record.label,
      ...(content !== undefined && content.length > 0 ? { content } : {}),
    });
  }
  for (const attachment of message.attachments) {
    if (coveredAttachments.has(attachment.id)) continue;
    chips.push({
      kind: attachment.type === "image" ? "image" : "file",
      label: attachment.name,
      content: `${attachment.name} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)`,
    });
  }
  return chips;
};

const chipsFromCarriedBlock = (
  block: FoundSignedBlock,
  peerChips?: ReadonlyArray<QuotedChipSummary>,
): ReadonlyArray<QuotedChipSummary> => {
  const remainingPeer = [...(peerChips ?? [])];
  const takeMatchingFile = (name: string): QuotedChipSummary | undefined => {
    const index = remainingPeer.findIndex(
      (chip) => (chip.kind === "file" || chip.kind === "image") && chip.label === name,
    );
    if (index === -1) return undefined;
    return remainingPeer.splice(index, 1)[0];
  };
  const signedFiles: QuotedChipSummary[] = block.statement.files.map((file) => {
    const matched = takeMatchingFile(file.name);
    return {
      kind: matched?.kind ?? "file",
      label: file.name,
      ...(matched?.content !== undefined && matched.content.length > 0
        ? { content: matched.content }
        : {}),
    };
  });
  return [...signedFiles, ...remainingPeer];
};

const turnItemRequestAnswerValue = (
  item: Extract<
    OrchestrationV2TurnItem,
    { readonly type: "user_input_request" | "approval_request" }
  >,
): { readonly text: string; readonly hashValue: unknown } => {
  if (item.type === "user_input_request") {
    return userInputRequestAnswerValue(item.questions);
  }
  return approvalRequestAnswerValue(item);
};

const resolveAnswersForMessage = (input: {
  readonly message: OrchestrationV2ConversationMessage;
  readonly source: MessageRef;
  readonly localEnvId: EnvironmentId;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly itemIdByMessageId?: ReadonlyMap<string, string> | undefined;
  readonly peerAnswers?: ReadonlyArray<PeerAttestedQuoteAnswer> | undefined;
}): ReadonlyArray<QuotedAnswer> => {
  const { message, source, localEnvId, messages, turnItems, peerAnswers } = input;
  const itemIdByMessageId = new Map<string, string>(input.itemIdByMessageId);
  const requestItemById = new Map<
    string,
    Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" | "approval_request" }>
  >();
  for (const item of turnItems) {
    if (item.type === "user_message" || item.type === "assistant_message") {
      itemIdByMessageId.set(item.messageId, item.id);
    } else if (item.type === "user_input_request" || item.type === "approval_request") {
      requestItemById.set(item.requestId, item);
      requestItemById.set(item.id, item);
    }
  }
  const messageById = new Map(messages.map((candidate) => [candidate.id as string, candidate]));
  const peerById = new Map(
    (peerAnswers ?? []).map((candidate) => [candidate.messageId as string, candidate]),
  );
  const statementAnswers = conversationAnswers(message.signature?.statement);
  if (statementAnswers !== undefined && statementAnswers.length > 0) {
    return statementAnswers.map((answer): QuotedAnswer => {
      const answeredMessage = messageById.get(answer.id);
      if (answeredMessage !== undefined) {
        const covered = answer.sha256 !== undefined;
        const hashMatches = covered
          ? canonicalAnswerSha256(answeredMessage.text) === answer.sha256
          : undefined;
        return {
          messageId: MessageId.make(answer.id),
          text: formatAnswerText(
            answeredMessage.text,
            source,
            localEnvId,
            answer.id,
            itemIdByMessageId.get(answer.id),
          ),
          covered,
          ...(hashMatches === undefined ? {} : { hashMatches }),
        };
      }
      const answeredRequest = requestItemById.get(answer.id);
      if (answeredRequest !== undefined) {
        const { text, hashValue } = turnItemRequestAnswerValue(answeredRequest);
        const covered = answer.sha256 !== undefined;
        const hashMatches = covered
          ? canonicalAnswerSha256(hashValue) === answer.sha256 ||
            canonicalAnswerSha256(text) === answer.sha256
          : undefined;
        return {
          messageId: MessageId.make(answer.id),
          text: formatAnswerText(text, source, localEnvId, answer.id, answeredRequest.id),
          covered,
          ...(hashMatches === undefined ? {} : { hashMatches }),
        };
      }
      const peer = peerById.get(answer.id);
      if (peer !== undefined) {
        const covered = answer.sha256 !== undefined;
        const hashMatches = covered
          ? (peer.hashValue !== undefined &&
              canonicalAnswerSha256(peer.hashValue) === answer.sha256) ||
            canonicalAnswerSha256(peer.text) === answer.sha256
          : undefined;
        return {
          messageId: MessageId.make(answer.id),
          text: formatAnswerText(peer.text, source, localEnvId, answer.id),
          covered,
          ...(hashMatches === undefined ? {} : { hashMatches }),
        };
      }
      return {
        messageId: MessageId.make(answer.id),
        text: ANSWER_UNAVAILABLE_TEXT,
        covered: answer.sha256 !== undefined,
      };
    });
  }
  const responseAnswers: QuotedAnswer[] = [];
  for (const record of message.context?.records ?? []) {
    if (record.kind !== "response" || !("itemId" in record) || !("citation" in record)) continue;
    const item = turnItems.find((candidate) => candidate.id === record.itemId);
    const linkedMessage =
      item !== undefined && (item.type === "user_message" || item.type === "assistant_message")
        ? messageById.get(item.messageId)
        : undefined;
    const rawText = linkedMessage?.text ?? record.citation.text;
    responseAnswers.push({
      messageId: linkedMessage?.id ?? MessageId.make(record.itemId),
      text: formatAnswerText(
        rawText,
        source,
        localEnvId,
        linkedMessage?.id ?? record.itemId,
        record.itemId,
      ),
      covered: false,
    });
  }
  return responseAnswers;
};

const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const conversationAnswers = (statement: FoundSignedBlock["statement"] | undefined) =>
  statement?.kind === "mail-reply" ? undefined : statement?.answers;

const resolveAnswersFromBlock = (
  block: Pick<FoundSignedBlock, "statement">,
  localEnvId: EnvironmentId,
  peerAnswers?: ReadonlyArray<PeerAttestedQuoteAnswer>,
): ReadonlyArray<QuotedAnswer> => {
  const answers = conversationAnswers(block.statement);
  if (answers === undefined || answers.length === 0) return [];
  const peersById = new Map<string, PeerAttestedQuoteAnswer[]>();
  for (const candidate of peerAnswers ?? []) {
    const list = peersById.get(candidate.messageId);
    if (list === undefined) {
      peersById.set(candidate.messageId, [candidate]);
    } else {
      list.push(candidate);
    }
  }
  const source: MessageRef = {
    environmentId: block.statement.to.environmentId,
    threadId: block.statement.to.threadId,
    messageId: block.statement.id,
  };
  return answers.map((answer): QuotedAnswer => {
    const candidates = peersById.get(answer.id);
    if (candidates === undefined || candidates.length === 0) {
      return {
        messageId: MessageId.make(answer.id),
        text: ANSWER_UNAVAILABLE_TEXT,
        covered: answer.sha256 !== undefined,
      };
    }
    const covered = answer.sha256 !== undefined;
    const matchesHash = (candidate: PeerAttestedQuoteAnswer): boolean =>
      answer.sha256 !== undefined &&
      ((candidate.hashValue !== undefined &&
        canonicalAnswerSha256(candidate.hashValue) === answer.sha256) ||
        canonicalAnswerSha256(candidate.text) === answer.sha256);
    const peer = covered ? (candidates.find(matchesHash) ?? candidates[0]!) : candidates[0]!;
    const hashMatches = covered ? matchesHash(peer) : undefined;
    return {
      messageId: MessageId.make(answer.id),
      text: formatAnswerText(peer.text, source, localEnvId, answer.id),
      covered,
      ...(hashMatches === undefined ? {} : { hashMatches }),
    };
  });
};

const normalizedSigBody = (armored: string): string | null => {
  try {
    return extractSignatureBody(armored);
  } catch {
    return null;
  }
};

const delegatedTaskThreadId = (threadId: ThreadId): ThreadId | null =>
  threadId.startsWith("task:") ? ThreadId.make(`thread:delegated-task:${threadId.slice(5)}`) : null;

export const renderMessageBlock = Effect.fn("QuoteResolver.renderMessageBlock")(function* (
  message: OrchestrationV2ConversationMessage,
  format: IdentityGetSignedBlockInput["format"],
) {
  const { signature } = message;
  if (signature === undefined) {
    return yield* new IdentityError({
      code: "invalid_input",
      message: "Message is not signed.",
    });
  }
  const block = yield* Effect.try({
    try: () =>
      signedBlock.render(
        {
          statement: signature.statement,
          text: signature.signedText ?? message.text,
          armored: signature.armored,
        },
        format,
      ),
    catch: (cause) =>
      new IdentityError({
        code: "invalid_input",
        message: cause instanceof Error ? cause.message : "Unable to format signed block.",
        cause,
      }),
  });
  return { block };
});

export class QuoteResolver extends Context.Service<
  QuoteResolver,
  {
    readonly fromRequests: (
      caller: QuoteCallerContext,
      requests: ReadonlyArray<QuoteRequest>,
    ) => Effect.Effect<ReadonlyArray<QuoteContextRecord>, OrchestratorMcpFailure>;
    readonly fromText: (
      text: string,
      caller?: QuoteCallerContext,
    ) => Effect.Effect<
      { readonly text: string; readonly records: ReadonlyArray<QuoteContextRecord> },
      IdentityError
    >;
    readonly fromPeerAttested: (
      attestedBy: EnvironmentId,
      quotes: ReadonlyArray<PeerAttestedQuote>,
    ) => Effect.Effect<ReadonlyArray<QuoteContextRecord>, IdentityError>;
    readonly resolveOne: (
      request: QuoteRequest,
      caller?: QuoteCallerContext,
    ) => Effect.Effect<Quote, IdentityError>;
    readonly renderSignedBlock: (
      input: IdentityGetSignedBlockInput,
    ) => Effect.Effect<IdentityGetSignedBlockResult, IdentityError>;
    readonly rawAnswersFor: (
      records: ReadonlyArray<QuoteContextRecord>,
    ) => Effect.Effect<ReadonlyArray<PeerAttestedQuoteAnswer>>;
  }
>()("t3/identity/QuoteResolver") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const rosterService = yield* IdentityRoster.IdentityRoster;
  const signatureCheck = yield* SignatureCheck.SignatureCheck;
  const overrides = yield* Overrides.Overrides;
  const links = yield* PeerLinks.PeerLinks;
  const peerMcp = yield* PeerMcpClient.PeerMcpClient;
  const localEnvironmentId = environment.getEnvironmentId;
  const currentRoster = rosterService.current.pipe(
    Effect.orElseSucceed(() => EMPTY_IDENTITY_ROSTER_SNAPSHOT),
  );
  const overrideOf = (
    ref: MessageRef,
    signature?: MessageSignature,
  ): Effect.Effect<QuoteOverride | undefined> =>
    overrides
      .of(
        ref,
        signature?.verdict.is === "valid" && signature.fingerprint.length > 0
          ? { fingerprint: signature.fingerprint }
          : undefined,
      )
      .pipe(
        Effect.map((record): QuoteOverride | undefined =>
          record === null
            ? undefined
            : {
                by: record.by,
                how: record.how,
                at: record.at,
                ...(record.text.length > 0 ? { reason: record.text } : {}),
              },
        ),
        Effect.orElseSucceed(() => undefined),
      );

  const checkBlockLocally = Effect.fn("QuoteResolver.checkBlockLocally")(function* (
    block: FoundSignedBlock,
    expected?: MessageRef,
  ) {
    if (
      expected &&
      (block.statement.id !== expected.messageId ||
        block.statement.to.threadId !== expected.threadId ||
        block.statement.to.environmentId !== expected.environmentId)
    )
      return undefined;
    return yield* signatureCheck
      .check({ statement: block.statement, armored: block.armored }, block.words, {
        expectedTo: expected ?? block.statement.to,
        expectedMessageId: expected?.messageId ?? block.statement.id,
        checkReplay: false,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
  });

  const loadLocalThreadShell = Effect.fn("QuoteResolver.loadLocalThreadShell")(function* (
    threadId: ThreadId,
  ) {
    const exact = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const candidate =
      exact === null
        ? (delegatedTaskThreadId(threadId) ?? readableDelegatedTaskId(threadId))
        : null;
    const shell =
      candidate === null
        ? exact
        : yield* threads.getThreadShell(candidate).pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) return null;
    return shell;
  });

  const findLocalMessageLocationBySql = Effect.fn("QuoteResolver.findLocalMessageLocationBySql")(
    function* (input: {
      readonly messageId?: MessageId;
      readonly threadId?: ThreadId;
      readonly armored?: string;
      readonly externalUntrusted?: boolean;
    }): Effect.fn.Return<{ readonly threadId: ThreadId; readonly messageId: MessageId } | null> {
      const targetBody = input.armored === undefined ? null : normalizedSigBody(input.armored);
      if (targetBody !== null) {
        const here = yield* localEnvironmentId;
        const hits = input.externalUntrusted
          ? yield* sql<{ readonly threadId: string; readonly messageId: string }>`
              SELECT thread_id AS "threadId", message_id AS "messageId" FROM signed_messages
              WHERE signature_hash = ${sha256Hex(targetBody)}
                AND environment_id = ${here}
                AND verified_at IS NOT NULL
              LIMIT 1
            `.pipe(Effect.orElseSucceed(() => []))
          : yield* sql<{ readonly threadId: string; readonly messageId: string }>`
              SELECT thread_id AS "threadId", message_id AS "messageId" FROM signed_messages
              WHERE signature_hash = ${sha256Hex(targetBody)}
                AND environment_id = ${here}
                AND (verified_at IS NOT NULL OR (
                  thread_id = ${input.threadId ?? null}
                  AND message_id = ${input.messageId ?? null}
                ))
              ORDER BY verified_at IS NOT NULL DESC LIMIT 1
            `.pipe(Effect.orElseSucceed(() => []));
        const hit = hits[0];
        if (hit)
          return {
            threadId: ThreadId.make(hit.threadId),
            messageId: MessageId.make(hit.messageId),
          };
      }
      if (input.externalUntrusted) return null;
      if (input.messageId !== undefined) {
        const rows =
          input.threadId === undefined
            ? yield* sql<{ readonly threadId: string; readonly messageId: string }>`
                SELECT thread_id AS "threadId", message_id AS "messageId"
                FROM orchestration_v2_projection_messages
                WHERE message_id = ${input.messageId}
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => []))
            : yield* sql<{ readonly threadId: string; readonly messageId: string }>`
                SELECT thread_id AS "threadId", message_id AS "messageId"
                FROM orchestration_v2_projection_messages
                WHERE thread_id = ${input.threadId} AND message_id = ${input.messageId}
                LIMIT 1
              `.pipe(Effect.orElseSucceed(() => []));
        const hit = rows[0];
        if (hit !== undefined) {
          return {
            threadId: ThreadId.make(hit.threadId),
            messageId: MessageId.make(hit.messageId),
          };
        }
      }
      return null;
    },
  );

  const loadMessageItemIds = Effect.fn("QuoteResolver.loadMessageItemIds")(function* (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ): Effect.fn.Return<ReadonlyMap<string, string>> {
    if (messageIds.length === 0) return new Map();
    const rows = yield* sql<{ readonly turnItemId: string; readonly messageId: string }>`
      SELECT turn_item_id AS "turnItemId", json_extract(payload_json, '$.messageId') AS "messageId"
      FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE thread_id = ${threadId}
        AND type IN ('user_message', 'assistant_message')
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(messageIds)}))
      ORDER BY ordinal ASC, turn_item_id ASC
    `.pipe(Effect.orElseSucceed(() => []));
    const byMessageId = new Map<string, string>();
    for (const row of rows) {
      byMessageId.set(row.messageId, row.turnItemId);
    }
    return byMessageId;
  });

  const loadRequestTurnItems = Effect.fn("QuoteResolver.loadRequestTurnItems")(function* (
    shell: { readonly id: ThreadId; readonly projectId: ProjectId },
    missingIds: ReadonlyArray<MessageId>,
  ) {
    if (missingIds.length === 0) return [] as ReadonlyArray<OrchestrationV2TurnItem>;
    const loadedByRequestId = yield* threads
      .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["turnItems"], {
        turnItemTypes: ["user_input_request", "approval_request"],
        turnItemRequestIds: missingIds.map((id) => RuntimeRequestId.make(id)),
      })
      .pipe(Effect.orElseSucceed(() => null));
    const items: OrchestrationV2TurnItem[] = [...(loadedByRequestId?.turnItems ?? [])];
    const matchedIds = new Set<string>();
    for (const item of items) {
      matchedIds.add(item.id);
      if (item.type === "user_input_request" || item.type === "approval_request") {
        matchedIds.add(item.requestId);
      }
    }
    const remainingIds = missingIds.filter((id) => !matchedIds.has(id));
    if (remainingIds.length > 0) {
      const fetched = yield* Effect.forEach(
        remainingIds,
        (id) =>
          threads
            .getTurnItem({ threadId: shell.id, itemId: TurnItemId.make(id) })
            .pipe(Effect.orElseSucceed(() => null)),
        { concurrency: 6 },
      );
      for (const result of fetched) {
        const item = result?.item;
        if (
          item != null &&
          (item.type === "user_input_request" || item.type === "approval_request") &&
          !matchedIds.has(item.id)
        ) {
          items.push(item);
          matchedIds.add(item.id);
          matchedIds.add(item.requestId);
        }
      }
    }
    return items;
  });

  const buildLocalOriginalQuote = Effect.fn("QuoteResolver.buildLocalOriginalQuote")(
    function* (input: {
      readonly shell: { readonly id: ThreadId; readonly projectId: ProjectId };
      readonly message: OrchestrationV2ConversationMessage;
      readonly focus?: string | undefined;
      readonly carriedText?: string | undefined;
      readonly peerAnswers?: ReadonlyArray<PeerAttestedQuoteAnswer> | undefined;
    }): Effect.fn.Return<Extract<Quote, { readonly found: "original" }>> {
      const localEnvId = yield* localEnvironmentId;
      const roster = yield* currentRoster;
      const source: MessageRef = {
        environmentId: localEnvId,
        threadId: input.shell.id,
        messageId: input.message.id,
      };
      const signer = signerFromRoster(input.message.signature, roster);
      const removedKey = removedKeyFromRoster(input.message.signature, roster);
      const threadRef = { projectId: input.shell.projectId, threadId: input.shell.id };

      let laterMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = [];
      if (signer !== undefined || input.message.createdBy === "user") {
        const targetTime = effectiveMessageTimeMs(input.message);
        const loadedLater = yield* threads
          .getProjectThreadRecords(threadRef, ["messages"], {
            messageRoles: ["user"],
            messageCreatedAtFrom: DateTime.makeUnsafe(targetTime),
          })
          .pipe(Effect.orElseSucceed(() => null));
        laterMessages = loadedLater?.messages ?? [];
      }
      const laterFromSigner = countLaterFromSigner(input.message, laterMessages, roster, signer);

      let answerMessages: ReadonlyArray<OrchestrationV2ConversationMessage> = [];
      let answerTurnItems: ReadonlyArray<OrchestrationV2TurnItem> = [];
      let itemIdByMessageId: ReadonlyMap<string, string> = new Map();
      const statementAnswers = conversationAnswers(input.message.signature?.statement);
      if (statementAnswers !== undefined && statementAnswers.length > 0) {
        const answerIds = statementAnswers.map((answer) => MessageId.make(answer.id));
        const loadedAnswers = yield* threads
          .getProjectThreadRecords(threadRef, ["messages"], { messageIds: answerIds })
          .pipe(Effect.orElseSucceed(() => null));
        answerMessages = loadedAnswers?.messages ?? [];
        const foundMessageIds = new Set(answerMessages.map((candidate) => candidate.id as string));
        const missingAnswerIds = answerIds.filter((id) => !foundMessageIds.has(id));
        if (missingAnswerIds.length > 0) {
          answerTurnItems = yield* loadRequestTurnItems(input.shell, missingAnswerIds);
        }
        const longAnswerIds = answerMessages
          .filter((candidate) => candidate.text.length > ANSWER_MAX_CHARS)
          .map((candidate) => candidate.id);
        if (longAnswerIds.length > 0) {
          itemIdByMessageId = yield* loadMessageItemIds(input.shell.id, longAnswerIds);
        }
      } else {
        const responseItemIds = (input.message.context?.records ?? []).flatMap((record) =>
          record.kind === "response" && "itemId" in record && "citation" in record
            ? [record.itemId]
            : [],
        );
        if (responseItemIds.length > 0) {
          const fetchedItems = yield* Effect.forEach(
            responseItemIds,
            (itemId) =>
              threads
                .getTurnItem({ threadId: input.shell.id, itemId })
                .pipe(Effect.orElseSucceed(() => null)),
            { concurrency: 6 },
          );
          answerTurnItems = fetchedItems.flatMap((result) =>
            result?.item != null ? [result.item] : [],
          );
          const linkedMessageIds = answerTurnItems.flatMap((item) =>
            item.type === "user_message" || item.type === "assistant_message"
              ? [item.messageId]
              : [],
          );
          if (linkedMessageIds.length > 0) {
            const loadedLinked = yield* threads
              .getProjectThreadRecords(threadRef, ["messages"], { messageIds: linkedMessageIds })
              .pipe(Effect.orElseSucceed(() => null));
            answerMessages = loadedLinked?.messages ?? [];
          }
        }
      }

      const overridden = yield* overrideOf(source, input.message.signature);
      const answers = resolveAnswersForMessage({
        message: input.message,
        source,
        localEnvId,
        messages: answerMessages,
        turnItems: answerTurnItems,
        itemIdByMessageId,
        peerAnswers: input.peerAnswers,
      });
      const chips = chipsFromOriginalMessage(input.message);
      const sentAt =
        input.message.signature?.statement.kind === "confirm" &&
        input.message.signature.statement.sent !== undefined
          ? input.message.signature.statement.sent
          : DateTime.formatIso(input.message.createdAt);
      const text = input.message.signature?.signedText ?? input.message.text;
      return {
        found: "original",
        source,
        text,
        author: {
          createdBy: input.message.createdBy,
          ...(input.message.senderThreadId === undefined
            ? {}
            : { senderThreadId: input.message.senderThreadId }),
        },
        ...(input.message.clientSurface === undefined
          ? {}
          : { clientSurface: input.message.clientSurface }),
        ...(signer === undefined ? {} : { signer }),
        ...(removedKey === undefined ? {} : { removedKey }),
        sentAt,
        ...(input.message.signature === undefined
          ? {}
          : {
              signedAt: input.message.signature.statement.date,
              signature: input.message.signature,
            }),
        ...(answers.length > 0 ? { answers } : {}),
        ...(input.focus === undefined ? {} : { focus: input.focus }),
        ...(overridden === undefined ? {} : { overridden }),
        laterFromSigner,
        ...(chips.length > 0 ? { chips } : {}),
        ...(input.carriedText !== undefined && input.carriedText !== text
          ? { carriedText: input.carriedText }
          : {}),
      };
    },
  );

  const quoteSourceKey = (quote: Quote): string =>
    quote.found === "not_found"
      ? `not_found:${quote.claimed === undefined ? quote.text : `${quote.claimed.environmentId}:${quote.claimed.threadId}:${quote.claimed.messageId}`}`
      : `${quote.source.environmentId}:${quote.source.threadId}:${quote.source.messageId}`;

  const countLaterFromRemoteItems = (
    foundItem: OrchestratorMcpThreadReadResult["items"][number],
    collectedItems: ReadonlyArray<OrchestratorMcpThreadReadResult["items"][number]>,
    targetSigners: ReadonlyArray<Signer> | undefined,
  ): { readonly signed: number; readonly unsigned: number } => {
    if (typeof foundItem.position !== "number") return { signed: 0, unsigned: 0 };
    if (targetSigners === undefined && foundItem.createdBy !== "user") {
      return { signed: 0, unsigned: 0 };
    }
    const targetSet =
      targetSigners === undefined
        ? null
        : new Set(targetSigners.map((signer) => signer.toLowerCase()));
    let signed = 0;
    let unsigned = 0;
    const seen = new Set<string>();
    for (const candidate of collectedItems) {
      if (candidate.itemId === foundItem.itemId || seen.has(candidate.itemId)) continue;
      seen.add(candidate.itemId);
      if (typeof candidate.position !== "number" || candidate.position <= foundItem.position) {
        continue;
      }
      if (candidate.standing === "person") {
        if (targetSet === null) {
          signed += 1;
        } else if (
          candidate.signers === undefined ||
          candidate.signers.length === 0 ||
          candidate.signers.some((signer) => targetSet.has(signer.toLowerCase()))
        ) {
          signed += 1;
        }
      } else if (candidate.createdBy === "user" && candidate.standing === "unsigned") {
        unsigned += 1;
      }
    }
    return { signed, unsigned };
  };

  const reverifyCarriedQuoteRecord = Effect.fn("QuoteResolver.reverifyCarriedQuoteRecord")(
    function* (
      carriedQuote: Extract<Quote, { readonly found: "original" | "carried" }>,
      options: {
        readonly caller?: QuoteCallerContext | undefined;
        readonly focus?: string | undefined;
        readonly fromPeer?: EnvironmentId | undefined;
        readonly nested?: Quote[];
        readonly visited: Set<string>;
        readonly seenSources?: Set<string>;
      },
    ): Effect.fn.Return<Quote | null> {
      const localEnvId = yield* localEnvironmentId;
      if (carriedQuote.source.environmentId === localEnvId) {
        const local = yield* resolveLocalByRef(
          carriedQuote.source.threadId,
          carriedQuote.source.messageId,
          {
            ...(options.caller === undefined ? {} : { caller: options.caller }),
            ...(options.focus === undefined ? {} : { focus: options.focus }),
            ...(options.nested === undefined ? {} : { nested: options.nested }),
            visited: options.visited,
            ...(options.seenSources === undefined ? {} : { seenSources: options.seenSources }),
          },
        );
        if (local !== null) return local;
      }
      const {
        removedKey: _ignoredRemovedKey,
        signer: _ignoredSigner,
        overridden: _ignoredOverridden,
        focus: _ignoredFocus,
        answers: _ignoredAnswers,
        signedAt: _ignoredSignedAt,
        ...rest
      } = carriedQuote;
      const preservedAttestedBy =
        carriedQuote.found === "original" ? carriedQuote.attestedBy : undefined;
      const preservedCarriedText =
        carriedQuote.found === "original" && options.fromPeer === undefined
          ? carriedQuote.carriedText
          : undefined;
      const cleanBase = {
        source: rest.source,
        text: rest.text,
        author: rest.author,
        ...(rest.clientSurface === undefined ? {} : { clientSurface: rest.clientSurface }),
        laterFromSigner: rest.laterFromSigner,
        ...(rest.chips === undefined ? {} : { chips: rest.chips }),
      };
      if (carriedQuote.signature !== undefined) {
        const checked = yield* signatureCheck
          .check(
            {
              statement: carriedQuote.signature.statement,
              armored: carriedQuote.signature.armored,
            },
            carriedQuote.text,
            {
              expectedTo: carriedQuote.source,
              expectedMessageId: carriedQuote.source.messageId,
              checkReplay: false,
            },
          )
          .pipe(Effect.orElseSucceed(() => undefined));
        const resolveReverifiedAnswers = (
          statement: FoundSignedBlock["statement"],
        ): ReadonlyArray<QuotedAnswer> => {
          const statementAnswers = conversationAnswers(statement);
          if (statementAnswers === undefined || statementAnswers.length === 0) return [];
          const candidateAnswers: PeerAttestedQuoteAnswer[] = [
            ...(carriedQuote.answers ?? [])
              .filter(
                (answer) =>
                  answer.text !== ANSWER_UNAVAILABLE_TEXT && !isTruncatedAnswerDisplay(answer.text),
              )
              .map((answer) => ({ messageId: answer.messageId, text: answer.text })),
            ...(options.caller?.peerAnswers ?? []),
          ];
          const computed = resolveAnswersFromBlock({ statement }, localEnvId, candidateAnswers);
          if (options.fromPeer !== undefined) return computed;
          const storedById = new Map(
            (carriedQuote.answers ?? []).map((answer) => [answer.messageId as string, answer]),
          );
          const computedById = new Map(
            computed.map((answer) => [answer.messageId as string, answer]),
          );
          return statementAnswers.map((stmtAnswer): QuotedAnswer => {
            const stored = storedById.get(stmtAnswer.id);
            if (stored !== undefined && stored.text !== ANSWER_UNAVAILABLE_TEXT) {
              const covered = stmtAnswer.sha256 !== undefined;
              return {
                messageId: stored.messageId,
                text: stored.text,
                covered,
                ...(covered && stored.hashMatches !== undefined
                  ? { hashMatches: stored.hashMatches }
                  : {}),
              };
            }
            return (
              computedById.get(stmtAnswer.id) ?? {
                messageId: MessageId.make(stmtAnswer.id),
                text: ANSWER_UNAVAILABLE_TEXT,
                covered: stmtAnswer.sha256 !== undefined,
              }
            );
          });
        };
        const peerOwnsRecord =
          options.fromPeer === undefined || carriedQuote.source.environmentId === options.fromPeer;
        const resolvedFound: "original" | "carried" =
          carriedQuote.found === "original" && peerOwnsRecord ? "original" : "carried";
        if (checked?.verdict.is === "bad" && checked.verdict.why === "key_removed") {
          const roster = yield* currentRoster;
          const removedKey = removedKeyFromRoster(checked, roster);
          const overridden = yield* overrideOf(carriedQuote.source);
          const answers = resolveReverifiedAnswers(checked.statement);
          const sentAt = checked.statement.sent ?? checked.statement.date;
          const signedAt = checked.statement.date;
          if (resolvedFound === "original") {
            return {
              found: "original",
              ...cleanBase,
              sentAt,
              signedAt,
              signature: checked,
              ...(removedKey === undefined ? {} : { removedKey }),
              ...(answers.length > 0 ? { answers } : {}),
              ...(options.focus === undefined ? {} : { focus: options.focus }),
              ...(overridden === undefined ? {} : { overridden }),
              ...(preservedCarriedText === undefined ? {} : { carriedText: preservedCarriedText }),
            };
          }
          return {
            found: "carried",
            ...cleanBase,
            sentAt,
            signedAt,
            signature: checked,
            ...(removedKey === undefined ? {} : { removedKey }),
            ...(answers.length > 0 ? { answers } : {}),
            ...(options.focus === undefined ? {} : { focus: options.focus }),
            ...(overridden === undefined ? {} : { overridden }),
          };
        }
        if (checked?.verdict.is !== "valid")
          return { found: "not_found", text: carriedQuote.text, claimed: carriedQuote.source };
        const roster = yield* currentRoster;
        const signer = signerFromRoster(checked, roster);
        const overridden = yield* overrideOf(carriedQuote.source, checked);
        const answers = resolveReverifiedAnswers(checked.statement);
        const sentAt = checked.statement.sent ?? checked.statement.date;
        const signedAt = checked.statement.date;
        if (resolvedFound === "original") {
          return {
            found: "original",
            ...cleanBase,
            sentAt,
            signedAt,
            signature: checked,
            ...(signer === undefined ? {} : { signer }),
            ...(answers.length > 0 ? { answers } : {}),
            ...(options.focus === undefined ? {} : { focus: options.focus }),
            ...(overridden === undefined ? {} : { overridden }),
            ...(preservedCarriedText === undefined ? {} : { carriedText: preservedCarriedText }),
          };
        }
        return {
          found: "carried",
          ...cleanBase,
          sentAt,
          signedAt,
          signature: checked,
          ...(signer === undefined ? {} : { signer }),
          ...(answers.length > 0 ? { answers } : {}),
          ...(options.focus === undefined ? {} : { focus: options.focus }),
          ...(overridden === undefined ? {} : { overridden }),
        };
      }
      if (carriedQuote.source.environmentId === localEnvId) {
        return { found: "not_found", text: carriedQuote.text, claimed: carriedQuote.source };
      }
      const overridden = yield* overrideOf(carriedQuote.source);
      const attestedBy = options.fromPeer ?? preservedAttestedBy;
      const unsignedAnswers: ReadonlyArray<QuotedAnswer> =
        carriedQuote.answers === undefined
          ? []
          : carriedQuote.answers.map((answer) => ({
              messageId: answer.messageId,
              text: answer.text,
              covered: false,
            }));
      return {
        found: "original",
        ...cleanBase,
        sentAt: rest.sentAt,
        ...(attestedBy === undefined ? {} : { attestedBy }),
        ...(unsignedAnswers.length > 0 ? { answers: unsignedAnswers } : {}),
        ...(options.focus === undefined ? {} : { focus: options.focus }),
        ...(overridden === undefined ? {} : { overridden }),
        ...(preservedCarriedText === undefined ? {} : { carriedText: preservedCarriedText }),
      };
    },
  );

  const findInheritedSourceThreadId = Effect.fn("QuoteResolver.findInheritedSourceThreadId")(
    function* (threadId: ThreadId, messageId: MessageId): Effect.fn.Return<ThreadId | null> {
      let beforePosition = Number.POSITIVE_INFINITY;
      for (let pageIndex = 0; pageIndex < MAX_FORK_TIMELINE_PAGES; pageIndex += 1) {
        const page = yield* threads
          .getTimelinePage(threadId, {
            view: "messages",
            limit: REMOTE_PAGE_LIMIT,
            beforePosition,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (page === null || page.items.length === 0) return null;
        for (const row of page.items) {
          if (
            (row.item.type === "user_message" || row.item.type === "assistant_message") &&
            row.item.messageId === messageId &&
            row.sourceThreadId !== threadId
          ) {
            return row.sourceThreadId;
          }
        }
        if (!page.hasEarlier) return null;
        const earliest = page.items.reduce(
          (min, row) => (row.position < min ? row.position : min),
          page.items[0]!.position,
        );
        if (earliest >= beforePosition) return null;
        beforePosition = earliest;
      }
      return null;
    },
  );

  const resolveLocalByRef = Effect.fn("QuoteResolver.resolveLocalByRef")(function* (
    threadId: ThreadId,
    messageId: MessageId,
    options: {
      readonly caller?: QuoteCallerContext | undefined;
      readonly focus?: string | undefined;
      readonly nested?: Quote[];
      readonly visited: Set<string>;
      readonly seenSources?: Set<string>;
    },
  ): Effect.fn.Return<Quote | null> {
    const visitKey = `${threadId}:${messageId}`;
    if (options.visited.has(visitKey) || options.visited.size >= MAX_FLATTEN_HOPS) return null;
    options.visited.add(visitKey);

    const shell = yield* loadLocalThreadShell(threadId);
    if (shell === null) return null;
    const approvalRequestId =
      approvalRequestIdFromMessageId(messageId) ?? approvalFeedbackRequestId(messageId);
    let approvalMessage: OrchestrationV2ConversationMessage | undefined;
    if (approvalRequestId !== undefined) {
      const requestRecords = yield* threads
        .getProjectThreadRecords(
          { projectId: shell.projectId, threadId: shell.id },
          ["runtimeRequests"],
          { runtimeRequestIds: [approvalRequestId] },
        )
        .pipe(Effect.orElseSucceed(() => null));
      const approvalRequest = requestRecords?.runtimeRequests.find(
        (candidate) =>
          candidate.id === approvalRequestId &&
          candidate.status === "resolved" &&
          candidate.decision !== undefined,
      );
      if (approvalRequest !== undefined && approvalRequest.decision !== undefined) {
        const approvalItems = yield* loadRequestTurnItems(shell, [
          MessageId.make(approvalRequest.id),
        ]);
        const approvalItem = approvalItems.findLast(
          (item) => item.type === "approval_request" && item.requestId === approvalRequest.id,
        );
        approvalMessage = {
          id: approvalMessageId(approvalRequest.id),
          threadId: shell.id,
          runId: null,
          nodeId: approvalRequest.nodeId,
          role: "user",
          text: formatApprovalSignedText({
            decision: approvalRequest.decision,
            options: approvalItem?.type === "approval_request" ? approvalItem.options : undefined,
            feedback: approvalRequest.feedback,
          }),
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "server",
          createdAt: approvalRequest.resolvedAt ?? approvalRequest.createdAt,
          updatedAt: approvalRequest.resolvedAt ?? approvalRequest.createdAt,
          ...(approvalRequest.signature === undefined
            ? {}
            : { signature: approvalRequest.signature }),
        };
      }
    }

    const directRecords =
      approvalMessage !== undefined
        ? null
        : yield* threads
            .getProjectThreadRecords(
              { projectId: shell.projectId, threadId: shell.id },
              ["messages"],
              { messageIds: [messageId] },
            )
            .pipe(Effect.orElseSucceed(() => null));
    if (approvalMessage === undefined && directRecords === null) return null;

    const direct: OrchestrationV2ConversationMessage | undefined =
      approvalMessage ?? directRecords?.messages.find((candidate) => candidate.id === messageId);
    if (direct !== undefined) {
      const embedded = (direct.context?.records ?? []).filter(
        (record): record is QuoteContextRecord => record.kind === "quote" && "request" in record,
      );
      if (embedded.length > 0) {
        const refs = collectComposerContextReferences(direct.text);
        const bare =
          direct.attachments.length === 0 &&
          direct.context?.records.length === 1 &&
          refs.length === 1 &&
          refs[0]?.contextId === embedded[0]?.contextId &&
          direct.text.trim() === refs[0]?.source;
        for (const record of embedded) {
          const inner = record.quote;
          if (!inner || inner.found === "not_found") {
            const missing = inner ?? { found: "not_found" as const, text: "" };
            const key = quoteSourceKey(missing);
            if (!options.seenSources?.has(key)) {
              options.seenSources?.add(key);
              options.nested?.push(missing);
            }
            continue;
          }
          const innerKey = quoteSourceKey(inner);
          if (!bare && options.seenSources?.has(innerKey)) continue;
          const children: Quote[] = [];
          const checked = yield* reverifyCarriedQuoteRecord(inner, {
            ...options,
            focus: bare ? options.focus : undefined,
            visited: new Set(options.visited),
            nested: children,
          });
          const resolved =
            record.fired && checked && checked.found !== "not_found"
              ? { ...checked, chips: inner.chips }
              : checked;
          if (bare && resolved !== null) {
            for (const child of children) {
              const childKey = quoteSourceKey(child);
              if (!options.seenSources?.has(childKey)) {
                options.seenSources?.add(childKey);
                options.nested?.push(child);
              }
            }
            return resolved;
          }
          const finalInner = resolved ?? {
            found: "not_found" as const,
            claimed: inner.source,
            text: inner.text,
          };
          const finalKey = quoteSourceKey(finalInner);
          if (!options.seenSources?.has(finalKey)) {
            options.seenSources?.add(finalKey);
            options.nested?.push(finalInner);
          }
          for (const child of children) {
            const childKey = quoteSourceKey(child);
            if (!options.seenSources?.has(childKey)) {
              options.seenSources?.add(childKey);
              options.nested?.push(child);
            }
          }
        }
      }
      return yield* buildLocalOriginalQuote({
        shell,
        message: direct,
        ...(options.focus === undefined ? {} : { focus: options.focus }),
        peerAnswers: options.caller?.peerAnswers,
      });
    }

    const inheritedThreadId = yield* findInheritedSourceThreadId(shell.id, messageId);
    if (inheritedThreadId !== null) {
      const inherited = yield* resolveLocalByRef(inheritedThreadId, messageId, options);
      if (inherited !== null) return inherited;
    }

    const allMessages = yield* threads
      .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["messages"])
      .pipe(Effect.orElseSucceed(() => null));
    for (const message of allMessages?.messages ?? []) {
      for (const record of message.context?.records ?? []) {
        if (
          record.kind === "quote" &&
          "quote" in record &&
          record.quote !== undefined &&
          record.quote.found !== "not_found" &&
          record.quote.source.messageId === messageId
        ) {
          return yield* reverifyCarriedQuoteRecord(record.quote, options);
        }
      }
    }
    return null;
  });

  const lookupRemoteMessage = Effect.fn("QuoteResolver.lookupRemoteMessage")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly focus?: string | undefined;
    readonly carriedText?: string | undefined;
    readonly remoteDeadline?: number | undefined;
    readonly peerAnswers?: ReadonlyArray<PeerAttestedQuoteAnswer> | undefined;
    readonly caller?: QuoteCallerContext | undefined;
    readonly nested?: Quote[];
    readonly seenSources?: Set<string>;
  }): Effect.fn.Return<Quote | null> {
    const source: MessageRef = {
      environmentId: input.environmentId,
      threadId: input.threadId,
      messageId: input.messageId,
    };
    const link = yield* links
      .get(input.environmentId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(link)) return null;
    const fetchEffect = Effect.gen(function* () {
      const limits: PeerMcpClient.PeerCallLimits = {
        runtimeMode: "approval-required",
        interactionMode: "plan",
      };
      const readFullItemText = Effect.fn("QuoteResolver.readFullItemText")(function* (
        item: OrchestratorMcpThreadReadResult["items"][number],
      ): Effect.fn.Return<string | null, OrchestratorMcpFailure> {
        let fullText = item.text ?? "";
        if (item.textTruncated && item.nextTextOffset == null) return null;
        let nextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
        for (let chunk = 0; chunk < MAX_REMOTE_TEXT_PAGES && nextOffset !== null; chunk += 1) {
          const nextPage = yield* peerMcp.call({
            environmentId: input.environmentId,
            tool: "t3_thread_read",
            arguments: {
              threadId: input.threadId,
              itemId: item.itemId,
              textOffset: nextOffset,
              maxCharsPerItem: REMOTE_PAGE_CHARS,
            },
            limits,
            success: OrchestratorMcpThreadReadResult,
          });
          const nextItem = nextPage.items.find((candidate) => candidate.itemId === item.itemId);
          if (nextItem === undefined || nextItem.text === null) return null;
          if (item.messageId !== null && nextItem.messageId !== item.messageId) return null;
          if (
            nextItem.textTruncated &&
            (nextItem.nextTextOffset == null || nextItem.nextTextOffset <= nextOffset)
          )
            return null;
          fullText += nextItem.text;
          nextOffset = nextItem.textTruncated ? (nextItem.nextTextOffset ?? null) : null;
        }
        return nextOffset === null ? fullText : null;
      });

      const collectedItems: Array<OrchestratorMcpThreadReadResult["items"][number]> = [];
      let beforePosition: number | undefined;
      let afterPosition: number | undefined;
      let foundItem: OrchestratorMcpThreadReadResult["items"][number] | undefined;
      for (let pageIndex = 0; pageIndex < MAX_REMOTE_PAGES; pageIndex += 1) {
        const page = yield* peerMcp.call({
          environmentId: input.environmentId,
          tool: "t3_thread_read",
          arguments: {
            threadId: input.threadId,
            view: "messages",
            limit: REMOTE_PAGE_LIMIT,
            maxCharsPerItem: REMOTE_PAGE_CHARS,
            ...(beforePosition === undefined ? {} : { beforePosition }),
            ...(afterPosition === undefined ? {} : { afterPosition }),
          },
          limits,
          success: OrchestratorMcpThreadReadResult,
        });
        collectedItems.push(...page.items);
        foundItem = page.items.find((item) => item.messageId === input.messageId);
        if (foundItem !== undefined) break;
        if (afterPosition === undefined && page.earlierPosition !== undefined) {
          const earliest = page.items.reduce<number | undefined>(
            (min, item) =>
              typeof item.position === "number" && (min === undefined || item.position < min)
                ? item.position
                : min,
            undefined,
          );
          if (
            earliest === undefined ||
            (beforePosition !== undefined && earliest >= beforePosition) ||
            earliest <= 0
          )
            break;
          beforePosition = earliest;
        } else if (page.hasMore && page.nextPosition !== null) {
          beforePosition = undefined;
          afterPosition = page.nextPosition;
        } else {
          break;
        }
      }
      if (foundItem === undefined) return null;
      const fullText = yield* readFullItemText(foundItem);
      if (fullText === null) return null;

      const itemClaimsSigned =
        foundItem.standing === "person" ||
        foundItem.standing === "bad_signature" ||
        (foundItem.signers !== undefined && foundItem.signers.length > 0);
      let signedItem: OrchestratorMcpThreadReadResult["items"][number] | undefined;
      if (itemClaimsSigned) {
        const signedPage = yield* peerMcp
          .call({
            environmentId: input.environmentId,
            tool: "t3_thread_read",
            arguments: {
              threadId: input.threadId,
              itemId: foundItem.itemId,
              signed: "sig",
            },
            limits,
            success: OrchestratorMcpThreadReadResult,
          })
          .pipe(Effect.orElseSucceed(() => undefined));
        signedItem = signedPage?.items.find((item) => item.itemId === foundItem!.itemId);
      }
      const remoteBlockText = signedItem?.signedBlock;
      if (itemClaimsSigned && remoteBlockText === undefined) return null;

      let remoteFullQuotes: ReadonlyArray<Quote> = [];
      const hasEmbeddedQuotes = foundItem.quotes !== undefined && foundItem.quotes.length > 0;
      if (hasEmbeddedQuotes) {
        const fromSigned = (signedItem?.quotes ?? []).filter(
          (entry): entry is Quote => entry.found !== "preview",
        );
        if (fromSigned.length > 0) {
          remoteFullQuotes = fromSigned;
        } else {
          const itemPage = yield* peerMcp
            .call({
              environmentId: input.environmentId,
              tool: "t3_thread_read",
              arguments: {
                threadId: input.threadId,
                itemId: foundItem.itemId,
                maxCharsPerItem: REMOTE_PAGE_CHARS,
              },
              limits,
              success: OrchestratorMcpThreadReadResult,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          const detailed = itemPage?.items.find((item) => item.itemId === foundItem!.itemId);
          remoteFullQuotes = (detailed?.quotes ?? []).filter(
            (entry): entry is Quote => entry.found !== "preview",
          );
        }
      }

      const parsed = remoteBlockText === undefined ? null : signedBlock.parse(remoteBlockText);
      if (itemClaimsSigned && parsed === null) return null;

      const remoteAnswers: PeerAttestedQuoteAnswer[] = [...(input.peerAnswers ?? [])];
      const haveAnswerIds = new Set(remoteAnswers.map((answer) => answer.messageId as string));
      const answers = conversationAnswers(parsed?.statement);
      if (answers !== undefined && answers.length > 0) {
        const missingIds = answers
          .map((answer) => answer.id)
          .filter((id) => !haveAnswerIds.has(id));
        if (missingIds.length > 0) {
          const unresolved = new Set(missingIds);
          const resolveFrom = Effect.fn("QuoteResolver.resolveRemoteAnswers")(function* (
            items: ReadonlyArray<OrchestratorMcpThreadReadResult["items"][number]>,
          ) {
            for (const candidate of items) {
              const matchId =
                candidate.messageId !== null && unresolved.has(candidate.messageId)
                  ? candidate.messageId
                  : unresolved.has(candidate.itemId)
                    ? candidate.itemId
                    : undefined;
              if (matchId === undefined) continue;
              const answerText = yield* readFullItemText(candidate).pipe(
                Effect.orElseSucceed(() => null),
              );
              if (answerText !== null) {
                remoteAnswers.push({ messageId: MessageId.make(matchId), text: answerText });
                unresolved.delete(matchId);
              }
            }
          });
          yield* resolveFrom(collectedItems);
          if (unresolved.size > 0 && typeof foundItem.position === "number") {
            let answerBefore = foundItem.position;
            for (
              let pageIndex = 0;
              pageIndex < MAX_REMOTE_PAGES && unresolved.size > 0;
              pageIndex += 1
            ) {
              if (answerBefore <= 0) break;
              const earlierPage = yield* peerMcp
                .call({
                  environmentId: input.environmentId,
                  tool: "t3_thread_read",
                  arguments: {
                    threadId: input.threadId,
                    view: "messages",
                    limit: REMOTE_PAGE_LIMIT,
                    maxCharsPerItem: REMOTE_PAGE_CHARS,
                    beforePosition: answerBefore,
                  },
                  limits,
                  success: OrchestratorMcpThreadReadResult,
                })
                .pipe(Effect.orElseSucceed(() => undefined));
              if (earlierPage === undefined || earlierPage.items.length === 0) break;
              yield* resolveFrom(earlierPage.items);
              if (earlierPage.earlierPosition === undefined) break;
              const earliest = earlierPage.items.reduce<number | undefined>(
                (min, item) =>
                  typeof item.position === "number" && (min === undefined || item.position < min)
                    ? item.position
                    : min,
                undefined,
              );
              if (earliest === undefined || earliest >= answerBefore) break;
              answerBefore = earliest;
            }
          }
        }
      }

      return {
        foundItem,
        fullText,
        parsed,
        remoteAnswers,
        remoteFullQuotes,
        collectedItems,
      };
    });
    const remaining =
      input.remoteDeadline === undefined
        ? REMOTE_LOOKUP_MS
        : input.remoteDeadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) {
      return {
        found: "not_found",
        text: "",
        claimed: source,
        reason: "timeout",
      };
    }
    const fetched = yield* fetchEffect.pipe(
      Effect.orElseSucceed(() => null),
      Effect.timeoutOption(Duration.millis(remaining)),
    );
    if (Option.isNone(fetched)) {
      return {
        found: "not_found",
        text: "",
        claimed: source,
        reason: "timeout",
      };
    }
    if (fetched.value === null) return null;
    const { foundItem, fullText, parsed, remoteAnswers, remoteFullQuotes, collectedItems } =
      fetched.value;
    const localEnvId = yield* localEnvironmentId;

    const expandRemoteNested = Effect.fn("QuoteResolver.expandRemoteNested")(function* (
      bodyText: string,
    ): Effect.fn.Return<Quote | null> {
      if (remoteFullQuotes.length === 0) return null;
      const refs = collectComposerContextReferences(bodyText);
      const bare =
        remoteFullQuotes.length === 1 && refs.length === 1 && bodyText.trim() === refs[0]?.source;
      for (const inner of remoteFullQuotes) {
        if (inner.found === "not_found") {
          const key = quoteSourceKey(inner);
          if (!input.seenSources?.has(key)) {
            input.seenSources?.add(key);
            input.nested?.push(inner);
          }
          continue;
        }
        const innerKey = quoteSourceKey(inner);
        if (!bare && input.seenSources?.has(innerKey)) continue;
        const children: Quote[] = [];
        const resolved = yield* reverifyCarriedQuoteRecord(inner, {
          caller: input.caller,
          focus: bare ? input.focus : undefined,
          fromPeer: input.environmentId,
          nested: children,
          visited: new Set<string>(),
          ...(input.seenSources === undefined ? {} : { seenSources: input.seenSources }),
        });
        if (bare && resolved !== null) {
          for (const child of children) {
            const childKey = quoteSourceKey(child);
            if (!input.seenSources?.has(childKey)) {
              input.seenSources?.add(childKey);
              input.nested?.push(child);
            }
          }
          return resolved;
        }
        const finalInner = resolved ?? {
          found: "not_found" as const,
          claimed: inner.source,
          text: inner.text,
        };
        const finalKey = quoteSourceKey(finalInner);
        if (!input.seenSources?.has(finalKey)) {
          input.seenSources?.add(finalKey);
          input.nested?.push(finalInner);
        }
        for (const child of children) {
          const childKey = quoteSourceKey(child);
          if (!input.seenSources?.has(childKey)) {
            input.seenSources?.add(childKey);
            input.nested?.push(child);
          }
        }
      }
      return null;
    });

    if (parsed !== null) {
      const checked = yield* checkBlockLocally(parsed, source);
      if (!checked) return null;
      const laterFromSigner = countLaterFromRemoteItems(
        foundItem,
        collectedItems,
        parsed.statement.signers,
      );
      if (checked.verdict.is === "bad" && checked.verdict.why === "key_removed") {
        const roster = yield* currentRoster;
        const removedKey = removedKeyFromRoster(checked, roster);
        const overridden = yield* overrideOf(source);
        const answers = resolveAnswersFromBlock(parsed, localEnvId, remoteAnswers);
        const chips = chipsFromCarriedBlock(parsed);
        const flattened = yield* expandRemoteNested(parsed.words);
        if (flattened !== null) return flattened;
        return {
          found: "original",
          source,
          text: parsed.words,
          author: {
            createdBy: foundItem.createdBy ?? "agent",
            ...(foundItem.senderThreadId === undefined
              ? {}
              : { senderThreadId: foundItem.senderThreadId }),
          },
          ...(foundItem.clientSurface === undefined
            ? {}
            : { clientSurface: foundItem.clientSurface }),
          ...(removedKey === undefined ? {} : { removedKey }),
          sentAt: foundItem.sentAt ?? parsed.statement.sent ?? parsed.statement.date,
          signedAt: parsed.statement.date,
          signature: checked,
          ...(answers.length > 0 ? { answers } : {}),
          ...(input.focus === undefined ? {} : { focus: input.focus }),
          ...(overridden === undefined ? {} : { overridden }),
          laterFromSigner,
          ...(chips.length > 0 ? { chips } : {}),
          ...(input.carriedText !== undefined && input.carriedText !== parsed.words
            ? { carriedText: input.carriedText }
            : {}),
        };
      }
      if (checked.verdict.is === "bad") return null;
      if (checked.verdict.is === "valid") {
        const roster = yield* currentRoster;
        const signer = signerFromRoster(checked, roster);
        const overridden = yield* overrideOf(source, checked);
        const answers = resolveAnswersFromBlock(parsed, localEnvId, remoteAnswers);
        const chips = chipsFromCarriedBlock(parsed);
        const flattened = yield* expandRemoteNested(parsed.words);
        if (flattened !== null) return flattened;
        return {
          found: "original",
          source,
          text: parsed.words,
          author: {
            createdBy: foundItem.createdBy ?? "agent",
            ...(foundItem.senderThreadId === undefined
              ? {}
              : { senderThreadId: foundItem.senderThreadId }),
          },
          ...(foundItem.clientSurface === undefined
            ? {}
            : { clientSurface: foundItem.clientSurface }),
          ...(signer === undefined ? {} : { signer }),
          sentAt: foundItem.sentAt ?? parsed.statement.sent ?? parsed.statement.date,
          signedAt: parsed.statement.date,
          signature: checked,
          ...(answers.length > 0 ? { answers } : {}),
          ...(input.focus === undefined ? {} : { focus: input.focus }),
          ...(overridden === undefined ? {} : { overridden }),
          laterFromSigner,
          ...(chips.length > 0 ? { chips } : {}),
          ...(input.carriedText !== undefined && input.carriedText !== parsed.words
            ? { carriedText: input.carriedText }
            : {}),
        };
      }
    }
    const flattened = yield* expandRemoteNested(fullText);
    if (flattened !== null) return flattened;
    const laterFromSigner = countLaterFromRemoteItems(foundItem, collectedItems, undefined);
    const overridden = yield* overrideOf(source);
    return {
      found: "original",
      source,
      text: fullText,
      author: {
        createdBy: foundItem.createdBy ?? "agent",
        ...(foundItem.senderThreadId === undefined
          ? {}
          : { senderThreadId: foundItem.senderThreadId }),
      },
      ...(foundItem.clientSurface === undefined ? {} : { clientSurface: foundItem.clientSurface }),
      sentAt: foundItem.sentAt ?? foundItem.updatedAt,
      attestedBy: input.environmentId,
      ...(input.focus === undefined ? {} : { focus: input.focus }),
      ...(overridden === undefined ? {} : { overridden }),
      laterFromSigner,
      ...(input.carriedText !== undefined && input.carriedText !== fullText
        ? { carriedText: input.carriedText }
        : {}),
    };
  });

  const resolveBlockWithThreeRows = Effect.fn("QuoteResolver.resolveBlockWithThreeRows")(function* (
    block: FoundSignedBlock,
    options: {
      readonly caller?: QuoteCallerContext | undefined;
      readonly focus?: string | undefined;
      readonly attestedBy?: EnvironmentId | undefined;
      readonly remoteDeadline?: number | undefined;
      readonly nested?: Quote[];
      readonly seenSources?: Set<string>;
    },
  ): Effect.fn.Return<Quote> {
    const localEnvId = yield* localEnvironmentId;
    const source: MessageRef = {
      environmentId: block.statement.to.environmentId,
      threadId: block.statement.to.threadId,
      messageId: block.statement.id,
    };
    const externalUntrusted = options.caller?.externalUntrusted === true;

    const sqlHit = yield* findLocalMessageLocationBySql({
      armored: block.armored,
      externalUntrusted,
      ...(block.statement.to.environmentId === localEnvId
        ? { messageId: block.statement.id, threadId: block.statement.to.threadId }
        : {}),
    });
    const sameThreadForExternal =
      options.caller?.threadId !== undefined &&
      block.statement.to.environmentId === localEnvId &&
      block.statement.to.threadId === options.caller.threadId;
    const localThreadId =
      sqlHit?.threadId ??
      ((!externalUntrusted || sameThreadForExternal) &&
      block.statement.to.environmentId === localEnvId
        ? block.statement.to.threadId
        : undefined);
    const localMessageId = sqlHit?.messageId ?? block.statement.id;
    if (localThreadId !== undefined) {
      const shell = yield* loadLocalThreadShell(localThreadId);
      if (shell !== null) {
        const records = yield* threads
          .getProjectThreadRecords(
            { projectId: shell.projectId, threadId: shell.id },
            ["messages"],
            { messageIds: [localMessageId] },
          )
          .pipe(Effect.orElseSucceed(() => null));
        const target = records?.messages.find((candidate) => candidate.id === localMessageId);
        if (target !== undefined) {
          return yield* buildLocalOriginalQuote({
            shell,
            message: target,
            ...(options.focus === undefined ? {} : { focus: options.focus }),
            carriedText: block.words,
            peerAnswers: options.caller?.peerAnswers,
          });
        }
      }
    }

    const peerMeta = options.caller?.peerSignedQuotesMeta?.find(
      (candidate) => candidate.messageId === block.statement.id,
    );
    const peerOwnsOriginal =
      options.attestedBy !== undefined &&
      (peerMeta !== undefined
        ? peerMeta.isOriginal
        : block.statement.to.environmentId === options.attestedBy);

    if (options.attestedBy !== undefined && peerOwnsOriginal) {
      const checked = yield* checkBlockLocally(block);
      const answers = resolveAnswersFromBlock(block, localEnvId, options.caller?.peerAnswers);
      const chips = chipsFromCarriedBlock(block, peerMeta?.chips);
      const author = peerMeta?.author ?? { createdBy: "user" as const };
      const peerClientSurface = peerMeta?.clientSurface;
      const laterFromSigner = peerMeta?.laterFromSigner ?? { signed: 0, unsigned: 0 };
      if (checked?.verdict.is === "unknown_key") {
        const overridden = yield* overrideOf(source);
        return {
          found: "original",
          source,
          text: block.words,
          author,
          ...(peerClientSurface === undefined ? {} : { clientSurface: peerClientSurface }),
          attestedBy: options.attestedBy,
          ...(answers.length > 0
            ? {
                answers: answers.map(({ messageId, text }) => ({
                  messageId,
                  text,
                  covered: false,
                })),
              }
            : {}),
          ...(chips.length > 0 ? { chips } : {}),
          ...(overridden === undefined ? {} : { overridden }),
          sentAt: block.statement.sent ?? block.statement.date,
          laterFromSigner,
          ...(options.focus === undefined ? {} : { focus: options.focus }),
        };
      }
      if (checked?.verdict.is === "bad" && checked.verdict.why === "key_removed") {
        const roster = yield* currentRoster;
        const removedKey = removedKeyFromRoster(checked, roster);
        const overridden = yield* overrideOf(source);
        return {
          found: "original",
          source,
          text: block.words,
          author,
          ...(peerClientSurface === undefined ? {} : { clientSurface: peerClientSurface }),
          ...(removedKey === undefined ? {} : { removedKey }),
          sentAt: block.statement.sent ?? block.statement.date,
          signedAt: block.statement.date,
          signature: checked,
          ...(answers.length > 0 ? { answers } : {}),
          ...(options.focus === undefined ? {} : { focus: options.focus }),
          ...(overridden === undefined ? {} : { overridden }),
          laterFromSigner,
          ...(chips.length > 0 ? { chips } : {}),
        };
      }
      if (checked?.verdict.is === "valid") {
        const roster = yield* currentRoster;
        const signer = signerFromRoster(checked, roster);
        const overridden = yield* overrideOf(source, checked);
        return {
          found: "original",
          source,
          text: block.words,
          author,
          ...(peerClientSurface === undefined ? {} : { clientSurface: peerClientSurface }),
          ...(signer === undefined ? {} : { signer }),
          sentAt: block.statement.sent ?? block.statement.date,
          signedAt: block.statement.date,
          signature: checked,
          ...(answers.length > 0 ? { answers } : {}),
          ...(options.focus === undefined ? {} : { focus: options.focus }),
          ...(overridden === undefined ? {} : { overridden }),
          laterFromSigner,
          ...(chips.length > 0 ? { chips } : {}),
        };
      }
      return {
        found: "not_found",
        text: block.words,
        claimed: source,
      };
    }

    const mayReachLinks =
      options.caller?.linkedEnvironments !== false &&
      options.caller?.linkOriginSessionId === undefined;
    const checkedForExternal = externalUntrusted ? yield* checkBlockLocally(block) : undefined;
    const externalMayLookupRemote =
      !externalUntrusted ||
      checkedForExternal?.verdict.is === "valid" ||
      (checkedForExternal?.verdict.is === "bad" &&
        checkedForExternal.verdict.why === "key_removed");
    if (
      block.statement.to.environmentId !== localEnvId &&
      mayReachLinks &&
      externalMayLookupRemote
    ) {
      const remoteOriginal = yield* lookupRemoteMessage({
        environmentId: block.statement.to.environmentId,
        threadId: block.statement.to.threadId,
        messageId: block.statement.id,
        ...(options.focus === undefined ? {} : { focus: options.focus }),
        carriedText: block.words,
        remoteDeadline: options.remoteDeadline,
        peerAnswers: options.caller?.peerAnswers,
        caller: options.caller,
        ...(options.nested === undefined ? {} : { nested: options.nested }),
        ...(options.seenSources === undefined ? {} : { seenSources: options.seenSources }),
      });
      if (
        remoteOriginal !== null &&
        remoteOriginal.found !== "not_found" &&
        (!externalUntrusted || remoteOriginal.signature !== undefined)
      ) {
        return remoteOriginal;
      }
    }

    const checked = externalUntrusted ? checkedForExternal : yield* checkBlockLocally(block);
    const carriedAuthor = peerMeta?.author ?? { createdBy: "user" as const };
    const carriedClientSurface = peerMeta?.clientSurface;
    const carriedLater = peerMeta?.laterFromSigner ?? { signed: 0, unsigned: 0 };
    if (
      checked !== undefined &&
      checked.verdict.is === "bad" &&
      checked.verdict.why === "key_removed"
    ) {
      const roster = yield* currentRoster;
      const removedKey = removedKeyFromRoster(checked, roster);
      const overridden = yield* overrideOf(source);
      const answers = resolveAnswersFromBlock(block, localEnvId, options.caller?.peerAnswers);
      const chips = chipsFromCarriedBlock(block, peerMeta?.chips);
      return {
        found: "carried",
        source,
        text: block.words,
        author: carriedAuthor,
        ...(carriedClientSurface === undefined ? {} : { clientSurface: carriedClientSurface }),
        ...(removedKey === undefined ? {} : { removedKey }),
        sentAt: block.statement.sent ?? block.statement.date,
        signedAt: block.statement.date,
        signature: checked,
        ...(answers.length > 0 ? { answers } : {}),
        ...(options.focus === undefined ? {} : { focus: options.focus }),
        ...(overridden === undefined ? {} : { overridden }),
        laterFromSigner: carriedLater,
        ...(chips.length > 0 ? { chips } : {}),
      };
    }
    if (checked !== undefined && checked.verdict.is === "valid") {
      const roster = yield* currentRoster;
      const signer = signerFromRoster(checked, roster);
      const overridden = yield* overrideOf(source, checked);
      const answers = resolveAnswersFromBlock(block, localEnvId, options.caller?.peerAnswers);
      const chips = chipsFromCarriedBlock(block, peerMeta?.chips);
      return {
        found: "carried",
        source,
        text: block.words,
        author: carriedAuthor,
        ...(carriedClientSurface === undefined ? {} : { clientSurface: carriedClientSurface }),
        ...(signer === undefined ? {} : { signer }),
        sentAt: block.statement.sent ?? block.statement.date,
        signedAt: block.statement.date,
        signature: checked,
        ...(answers.length > 0 ? { answers } : {}),
        ...(options.focus === undefined ? {} : { focus: options.focus }),
        ...(overridden === undefined ? {} : { overridden }),
        laterFromSigner: carriedLater,
        ...(chips.length > 0 ? { chips } : {}),
      };
    }

    return {
      found: "not_found",
      text: block.words,
      claimed: source,
    };
  });

  const readableCaller = Effect.fn("QuoteResolver.readableCaller")(function* (
    caller: QuoteCallerContext,
  ) {
    const denied = () =>
      new OrchestratorMcpFailure({ code: "capability_denied", message: QUOTE_UNAVAILABLE_MESSAGE });
    if (caller.scope === undefined) {
      if (caller.capabilities !== undefined && !caller.capabilities.has("orchestration"))
        return yield* denied();
      return caller;
    }
    const context = yield* readCaller().pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, caller.scope),
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      Effect.mapError(denied),
    );
    const origin = fencingLinkOrigin(context);
    return origin ? { ...caller, linkOriginSessionId: origin.sessionId } : caller;
  });

  const resolveRequestForMcp = Effect.fn("QuoteResolver.resolveRequestForMcp")(function* (
    caller: QuoteCallerContext,
    request: QuoteRequest,
    index: number,
    nested: Quote[],
    seenSources: Set<string>,
  ): Effect.fn.Return<QuoteContextRecord, OrchestratorMcpFailure> {
    const localEnvId = yield* localEnvironmentId;
    const focus = "focus" in request ? request.focus : undefined;

    if (request.carried !== undefined) {
      const parsed = signedBlock.parse(request.carried);
      if (parsed === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Carried quote block is not a valid signed message block.",
        });
      }
      if ("messageId" in request) {
        if (
          parsed.statement.id !== request.messageId ||
          (request.threadId !== undefined && parsed.statement.to.threadId !== request.threadId) ||
          (request.environmentId !== undefined &&
            parsed.statement.to.environmentId !== request.environmentId)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Carried quote block does not match the requested message reference.",
          });
        }
      }
      const quote = yield* resolveBlockWithThreeRows(parsed, {
        caller,
        ...(focus === undefined ? {} : { focus }),
        attestedBy: caller.attestedBy,
        remoteDeadline: caller.remoteDeadline,
        nested,
        seenSources,
      });
      if (focus !== undefined && quote.found !== "not_found" && !quote.text.includes(focus)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Quote focus must match an exact passage of the quoted message.",
        });
      }
      seenSources.add(quoteSourceKey(quote));
      const seed =
        quote.found === "not_found"
          ? `${parsed.statement.id}_${index}`
          : `${quote.source.messageId}_${index}`;
      return buildQuoteContextRecord(request, quote, seed);
    }

    if (!("messageId" in request)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Quote request requires messageId or carried.",
      });
    }

    const targetEnvId = request.environmentId ?? localEnvId;
    const targetThreadId = request.threadId ?? caller.threadId;
    if (targetThreadId === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass threadId when quoting outside a thread.",
      });
    }

    let quote: Quote | null;
    if (targetEnvId === localEnvId) {
      quote = yield* resolveLocalByRef(targetThreadId, request.messageId, {
        caller,
        ...(focus === undefined ? {} : { focus }),
        nested,
        visited: new Set<string>(),
        seenSources,
      });
    } else {
      if (caller.linkedEnvironments === false || caller.linkOriginSessionId !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: QUOTE_UNAVAILABLE_MESSAGE,
        });
      }
      quote = yield* lookupRemoteMessage({
        environmentId: targetEnvId,
        threadId: targetThreadId,
        messageId: request.messageId,
        ...(focus === undefined ? {} : { focus }),
        remoteDeadline: caller.remoteDeadline,
        peerAnswers: caller.peerAnswers,
        caller,
        nested,
        seenSources,
      });
    }

    if (quote === null) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: QUOTE_UNAVAILABLE_MESSAGE,
      });
    }
    if (focus !== undefined && quote.found !== "not_found" && !quote.text.includes(focus)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Quote focus must match an exact passage of the quoted message.",
      });
    }
    seenSources.add(quoteSourceKey(quote));
    const seed =
      quote.found === "not_found"
        ? `${request.messageId}_${index}`
        : `${quote.source.messageId}_${index}`;
    return buildQuoteContextRecord(request, quote, seed);
  });

  const fromRequests: QuoteResolver["Service"]["fromRequests"] = Effect.fn(
    "QuoteResolver.fromRequests",
  )(function* (caller, requests) {
    if (requests.length === 0) return [];
    const readable = yield* readableCaller(caller);
    const deadline = readable.remoteDeadline ?? (yield* Clock.currentTimeMillis) + REMOTE_LOOKUP_MS;
    const readableWithDeadline: QuoteCallerContext = { ...readable, remoteDeadline: deadline };
    const resolved = yield* Effect.forEach(
      requests,
      (request, i) =>
        Effect.gen(function* () {
          const nested: Quote[] = [];
          const seenSources = new Set<string>();
          const record = yield* resolveRequestForMcp(
            readableWithDeadline,
            request,
            i,
            nested,
            seenSources,
          );
          return { record, nested };
        }),
      { concurrency: MAX_REMOTE_BLOCKS + 1 },
    );
    const topLevel = resolved.map((entry) => entry.record);
    const allNested = resolved.flatMap((entry) => entry.nested);
    const emittedKeys = new Set<string>(
      topLevel.flatMap((record) =>
        record.quote === undefined ? [] : [quoteSourceKey(record.quote)],
      ),
    );
    const nestedRecords: QuoteContextRecord[] = [];
    for (const quote of allNested) {
      const key = quoteSourceKey(quote);
      if (emittedKeys.has(key)) continue;
      emittedKeys.add(key);
      const request =
        quote.found === "not_found"
          ? (quote.claimed ?? { carried: quote.text || "unavailable" })
          : quote.source;
      nestedRecords.push(
        buildQuoteContextRecord(request, quote, `nested_${topLevel.length + nestedRecords.length}`),
      );
    }
    return [...topLevel, ...nestedRecords];
  });

  const fromText: QuoteResolver["Service"]["fromText"] = Effect.fn("QuoteResolver.fromText")(
    function* (text, caller) {
      const blocks = signedBlock.find(text).slice(0, MAX_EXTRACTED_QUOTES);
      if (blocks.length === 0) {
        return { text, records: [] };
      }
      const readable =
        caller === undefined
          ? undefined
          : yield* readableCaller(caller).pipe(
              Effect.mapError(
                (cause) =>
                  new IdentityError({
                    code: "invalid_input",
                    message: QUOTE_UNAVAILABLE_MESSAGE,
                    cause,
                  }),
              ),
            );
      const deadline =
        readable?.remoteDeadline ?? (yield* Clock.currentTimeMillis) + REMOTE_LOOKUP_MS;
      const records = yield* Effect.forEach(
        blocks,
        (block, i) =>
          Effect.gen(function* () {
            const quote = yield* resolveBlockWithThreeRows(block, {
              caller: readable,
              remoteDeadline: i < MAX_REMOTE_BLOCKS ? deadline : 0,
            });
            const request: QuoteRequest = {
              messageId: block.statement.id,
              threadId: block.statement.to.threadId,
              environmentId: block.statement.to.environmentId,
              carried: text.slice(block.start, block.end),
            };
            return buildQuoteContextRecord(request, quote, `${block.statement.id}_${i}`);
          }),
        { concurrency: MAX_REMOTE_BLOCKS + 1 },
      );
      return { text, records };
    },
  );

  const fromPeerAttested: QuoteResolver["Service"]["fromPeerAttested"] = Effect.fn(
    "QuoteResolver.fromPeerAttested",
  )(function* (attestedBy, quotes) {
    if (quotes.length === 0) return [];
    const localEnvId = yield* localEnvironmentId;
    const records: QuoteContextRecord[] = [];
    for (let i = 0; i < quotes.length; i += 1) {
      const item = quotes[i]!;
      if (item.focus !== undefined && !item.text.includes(item.focus))
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Quote focus must match an exact passage of the quoted message.",
        });
      const overridden = yield* overrideOf(item.source);
      const quote: Extract<Quote, { readonly found: "original" }> = {
        found: "original",
        source: item.source,
        text: item.text,
        author: item.author,
        ...(item.clientSurface === undefined ? {} : { clientSurface: item.clientSurface }),
        sentAt: item.sentAt,
        attestedBy,
        ...(item.answers !== undefined && item.answers.length > 0
          ? {
              answers: item.answers.map((ans) => ({
                messageId: ans.messageId,
                text: formatAnswerText(ans.text, item.source, localEnvId, ans.messageId),
                covered: false,
              })),
            }
          : {}),
        ...(item.focus === undefined ? {} : { focus: item.focus }),
        ...(overridden === undefined ? {} : { overridden }),
        laterFromSigner: item.laterFromSigner ?? { signed: 0, unsigned: 0 },
        ...(item.chips !== undefined && item.chips.length > 0 ? { chips: item.chips } : {}),
      };
      const request: QuoteRequest = {
        messageId: item.source.messageId,
        threadId: item.source.threadId,
        environmentId: item.source.environmentId,
        ...(item.focus === undefined ? {} : { focus: item.focus }),
      };
      records.push(buildQuoteContextRecord(request, quote, `${item.source.messageId}_peer_${i}`));
    }
    return records;
  });

  const resolveOne: QuoteResolver["Service"]["resolveOne"] = Effect.fn("QuoteResolver.resolveOne")(
    function* (request, caller) {
      const localEnvId = yield* localEnvironmentId;
      const focus = "focus" in request ? request.focus : undefined;
      if (request.carried !== undefined) {
        const parsed = signedBlock.parse(request.carried);
        if (parsed === null) {
          return {
            found: "not_found" as const,
            text: request.carried,
            ...("messageId" in request && request.threadId !== undefined
              ? {
                  claimed: {
                    environmentId: request.environmentId ?? localEnvId,
                    threadId: request.threadId,
                    messageId: request.messageId,
                  },
                }
              : {}),
          };
        }
        if ("messageId" in request) {
          if (
            parsed.statement.id !== request.messageId ||
            (request.threadId !== undefined && parsed.statement.to.threadId !== request.threadId) ||
            (request.environmentId !== undefined &&
              parsed.statement.to.environmentId !== request.environmentId)
          ) {
            return {
              found: "not_found" as const,
              text: parsed.words,
              ...(request.threadId === undefined
                ? {}
                : {
                    claimed: {
                      environmentId: request.environmentId ?? localEnvId,
                      threadId: request.threadId,
                      messageId: request.messageId,
                    },
                  }),
            };
          }
        }
        const resolved = yield* resolveBlockWithThreeRows(parsed, {
          caller,
          focus,
          remoteDeadline: caller?.remoteDeadline,
        });
        if (focus !== undefined && resolved.found !== "not_found" && !resolved.text.includes(focus))
          return yield* new IdentityError({
            code: "invalid_input",
            message: "Quote focus must match an exact passage of the quoted message.",
          });
        return resolved;
      }
      if (!("messageId" in request)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Quote request requires messageId or carried.",
        });
      }
      const targetEnvId = request.environmentId ?? localEnvId;
      let targetThreadId = request.threadId ?? caller?.threadId;
      if (targetThreadId === undefined && targetEnvId === localEnvId) {
        const located = yield* findLocalMessageLocationBySql({ messageId: request.messageId });
        targetThreadId = located?.threadId;
      }
      if (targetThreadId === undefined) {
        return {
          found: "not_found" as const,
          text: "",
        };
      }
      const quote =
        targetEnvId === localEnvId
          ? yield* resolveLocalByRef(targetThreadId, request.messageId, {
              caller,
              ...(focus === undefined ? {} : { focus }),
              visited: new Set<string>(),
            })
          : yield* lookupRemoteMessage({
              environmentId: targetEnvId,
              threadId: targetThreadId,
              messageId: request.messageId,
              ...(focus === undefined ? {} : { focus }),
              remoteDeadline: caller?.remoteDeadline,
              peerAnswers: caller?.peerAnswers,
              caller,
            });
      if (quote === null) {
        return {
          found: "not_found" as const,
          text: "",
          claimed: {
            environmentId: targetEnvId,
            threadId: targetThreadId,
            messageId: request.messageId,
          },
        };
      }
      if (focus !== undefined && quote.found !== "not_found" && !quote.text.includes(focus)) {
        return yield* new IdentityError({
          code: "invalid_input",
          message: "Quote focus must match an exact passage of the quoted message.",
        });
      }
      return quote;
    },
  );

  const renderSignedBlock: QuoteResolver["Service"]["renderSignedBlock"] = Effect.fn(
    "QuoteResolver.renderSignedBlock",
  )(function* (input) {
    const shell = yield* loadLocalThreadShell(input.threadId);
    if (shell === null) {
      return yield* new IdentityError({
        code: "not_found",
        message: "Message not found.",
      });
    }
    const messages = yield* threads
      .getMessagesById(shell.id, [input.messageId])
      .pipe(Effect.orElseSucceed(() => new Map<MessageId, OrchestrationV2ConversationMessage>()));
    const message = messages.get(input.messageId);
    if (message === undefined) {
      return yield* new IdentityError({
        code: "not_found",
        message: "Message not found.",
      });
    }
    return yield* renderMessageBlock(message, input.format);
  });

  const rawAnswersFor: QuoteResolver["Service"]["rawAnswersFor"] = Effect.fn(
    "QuoteResolver.rawAnswersFor",
  )(function* (records) {
    const localEnvId = yield* localEnvironmentId;
    const byId = new Map<MessageId, PeerAttestedQuoteAnswer>();
    const byThread = new Map<ThreadId, Set<MessageId>>();
    for (const record of records) {
      const quote = record.quote;
      if (quote === undefined || quote.found === "not_found") continue;
      if (quote.signature === undefined) continue;
      const statementAnswers = conversationAnswers(quote.signature.statement) ?? [];
      if (statementAnswers.length === 0) continue;
      if (quote.source.environmentId === localEnvId) {
        const set = byThread.get(quote.source.threadId) ?? new Set<MessageId>();
        for (const answer of statementAnswers) {
          set.add(MessageId.make(answer.id));
        }
        byThread.set(quote.source.threadId, set);
      } else {
        const shaById = new Map(statementAnswers.map((answer) => [answer.id, answer.sha256]));
        for (const answer of quote.answers ?? []) {
          if (byId.has(answer.messageId)) continue;
          if (answer.text === ANSWER_UNAVAILABLE_TEXT) continue;
          const expectedSha = shaById.get(answer.messageId);
          if (expectedSha !== undefined) {
            if (canonicalAnswerSha256(answer.text) !== expectedSha) continue;
          } else if (isTruncatedAnswerDisplay(answer.text)) {
            continue;
          }
          byId.set(answer.messageId, { messageId: answer.messageId, text: answer.text });
        }
      }
    }
    for (const [threadId, answerIds] of byThread) {
      const shell = yield* loadLocalThreadShell(threadId);
      if (shell === null) continue;
      const wantedIds = [...answerIds];
      const msgRecords = yield* threads
        .getProjectThreadRecords({ projectId: shell.projectId, threadId: shell.id }, ["messages"], {
          messageIds: wantedIds,
        })
        .pipe(Effect.orElseSucceed(() => null));
      const msgMap = new Map(
        (msgRecords?.messages ?? []).map((m) => [m.id as string, m.text] as const),
      );
      const missingIds: MessageId[] = [];
      for (const answerId of wantedIds) {
        const msgText = msgMap.get(answerId);
        if (msgText !== undefined) {
          byId.set(answerId, { messageId: answerId, text: msgText });
        } else {
          missingIds.push(answerId);
        }
      }
      if (missingIds.length === 0) continue;
      const requestItems = yield* loadRequestTurnItems(shell, missingIds);
      const reqMap = new Map<string, { readonly text: string; readonly hashValue: unknown }>();
      for (const item of requestItems) {
        if (item.type === "user_input_request" || item.type === "approval_request") {
          const value = turnItemRequestAnswerValue(item);
          reqMap.set(item.requestId, value);
          reqMap.set(item.id, value);
        }
      }
      for (const answerId of missingIds) {
        const req = reqMap.get(answerId);
        if (req !== undefined) {
          byId.set(answerId, {
            messageId: answerId,
            text: req.text,
            ...(typeof req.hashValue === "string" ? {} : { hashValue: req.hashValue }),
          });
        }
      }
    }
    return [...byId.values()];
  });

  return QuoteResolver.of({
    fromRequests,
    fromText,
    fromPeerAttested,
    resolveOne,
    renderSignedBlock,
    rawAnswersFor,
  });
});

export const outgoing = (resolver: QuoteResolver["Service"]) =>
  Effect.fn("QuoteResolver.outgoing")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    text: string,
    requests?: readonly QuoteRequest[],
  ) {
    const baseCaller = quoteCallerFromScope(scope);
    const deadline =
      baseCaller.remoteDeadline ?? (yield* Clock.currentTimeMillis) + REMOTE_LOOKUP_MS;
    const caller: QuoteCallerContext = { ...baseCaller, remoteDeadline: deadline };
    const records = [...(yield* resolver.fromRequests(caller, requests ?? []))];
    const failure = (error: IdentityError) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    const scanned = yield* resolver.fromText(text, caller).pipe(Effect.mapError(failure));
    records.push(...scanned.records);
    if (caller.attestedBy !== undefined && scope.client?.peerAttestedQuotes !== undefined) {
      records.push(
        ...(yield* resolver
          .fromPeerAttested(caller.attestedBy, scope.client.peerAttestedQuotes)
          .pipe(Effect.mapError(failure))),
      );
    }
    return appendQuoteReferences(text, records);
  });

export const resolveIntake = (resolver: QuoteResolver["Service"]) =>
  Effect.fn("QuoteResolver.resolveIntake")(function* (input: {
    readonly caller: QuoteCallerContext;
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly hasSignature?: boolean | undefined;
  }) {
    const existingRecords = input.context?.records ?? [];
    const existingQuoteRequests = new Set<string>();
    const deadline =
      input.caller.remoteDeadline ?? (yield* Clock.currentTimeMillis) + REMOTE_LOOKUP_MS;
    const callerWithDeadline: QuoteCallerContext = { ...input.caller, remoteDeadline: deadline };
    let changed = false;
    for (const record of existingRecords) {
      if (record.kind === "quote" && "request" in record) {
        changed = true;
        if (record.request.carried !== undefined) {
          existingQuoteRequests.add(record.request.carried);
        }
        if ("messageId" in record.request) {
          existingQuoteRequests.add(record.request.messageId);
        }
      }
    }
    const resolvedRecords = yield* Effect.forEach(
      existingRecords,
      (record): Effect.Effect<ComposerContextRecord> => {
        if (record.kind === "quote" && "request" in record) {
          return resolver.resolveOne(record.request, callerWithDeadline).pipe(
            Effect.orElseSucceed(() => ({ found: "not_found" as const, text: "" })),
            Effect.map((quote) => ({ ...record, quote })),
          );
        }
        return Effect.succeed(record);
      },
      { concurrency: MAX_REMOTE_BLOCKS + 1 },
    );
    const baseContext: OrchestrationMessageContext | undefined =
      input.context === undefined
        ? undefined
        : changed
          ? { ...input.context, records: resolvedRecords }
          : input.context;
    if (input.hasSignature) {
      return { text: input.text, context: baseContext };
    }
    const scanned = yield* resolver.fromText(input.text, callerWithDeadline).pipe(
      Effect.orElseSucceed(() => ({
        text: input.text,
        records: [] as ReadonlyArray<QuoteContextRecord>,
      })),
    );
    const room = Math.max(0, COMPOSER_CONTEXT_MAX_RECORDS - resolvedRecords.length);
    const fresh = scanned.records
      .filter((record) => {
        if (
          record.request.carried !== undefined &&
          existingQuoteRequests.has(record.request.carried)
        ) {
          return false;
        }
        if ("messageId" in record.request && existingQuoteRequests.has(record.request.messageId)) {
          return false;
        }
        return true;
      })
      .slice(0, room);
    if (fresh.length === 0) {
      return { text: input.text, context: baseContext };
    }
    return appendQuoteReferences(input.text, fresh, baseContext);
  });

export const layer = Layer.effect(QuoteResolver, make);
