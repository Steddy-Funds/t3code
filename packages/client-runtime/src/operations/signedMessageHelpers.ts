import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import type {
  ChatAttachment,
  MessageId,
  MessageSignature,
  OrchestrationMessageContext,
  OrchestrationV2ConversationMessage,
  OrchestrationV2RuntimeRequest,
  RuntimeRequestId,
  Sha256Hex,
  SignedAnswerRef,
  SignedFileRef,
  UploadChatAttachment,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  approvalFeedbackRequestId,
  asyncAnswerMessageId,
  isOverridableMessageId,
} from "@t3tools/shared/questionAnswers";
import { canonicalAnswerSha256, sha256Hex } from "@t3tools/shared/signedText";

export { isOverridableMessageId };

export function resolveMessageSignature(
  message: Pick<OrchestrationV2ConversationMessage, "id" | "signature">,
  runtimeRequests?: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "id" | "signature">>,
): MessageSignature | undefined {
  if (message.signature !== undefined) return message.signature;
  const requestId = approvalFeedbackRequestId(message.id);
  if (requestId === undefined || runtimeRequests === undefined) return undefined;
  return runtimeRequests.find((request) => request.id === requestId)?.signature;
}

export function resolveQuestionAnswerSignature(
  requestId: RuntimeRequestId,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "signature">>,
): MessageSignature | undefined {
  const answerMessageId: MessageId = asyncAnswerMessageId(requestId);
  const signature = messages.find((message) => message.id === answerMessageId)?.signature;
  if (
    signature === undefined ||
    signature.statement.kind !== "answer" ||
    !signature.statement.answers?.some((entry) => entry.id === requestId)
  ) {
    return undefined;
  }
  return signature;
}

export interface AnswerableMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly streaming?: boolean | undefined;
}

export function captureSignedAnswers(messages: ReadonlyArray<AnswerableMessage> = []) {
  const snapshot = messages.slice();
  return (context?: OrchestrationMessageContext, text?: string) =>
    computeSignedAnswers({ messages: snapshot, context, text });
}

export function computeSignedAnswers(input: {
  readonly context?: OrchestrationMessageContext | undefined;
  readonly messages?: ReadonlyArray<AnswerableMessage> | undefined;
  readonly text?: string | undefined;
}): ReadonlyArray<SignedAnswerRef> | undefined {
  const messages = input.messages ?? [];
  const explicitIds: string[] = [];
  if (input.text !== undefined) {
    for (const entry of collectAssistantCitations(input.text)) {
      explicitIds.push(entry.citation.messageId);
    }
  }
  for (const record of input.context?.records ?? []) {
    if (record.kind === "response" && "citation" in record) {
      explicitIds.push(record.citation.messageId);
    }
  }

  if (explicitIds.length > 0) {
    const byId = new Map<string, AnswerableMessage>();
    for (const message of messages) {
      byId.set(message.id, message);
    }
    const seen = new Set<string>();
    const answers: SignedAnswerRef[] = [];
    for (const targetId of explicitIds) {
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      const targetMessage = byId.get(targetId);
      if (targetMessage !== undefined && !targetMessage.streaming) {
        answers.push({
          id: targetId,
          sha256: canonicalAnswerSha256(targetMessage.text),
        });
      } else {
        answers.push({ id: targetId });
      }
    }
    return answers.length > 0 ? answers : undefined;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate !== undefined && candidate.role === "assistant" && candidate.streaming !== true) {
      return [
        {
          id: candidate.id,
          sha256: canonicalAnswerSha256(candidate.text),
        },
      ];
    }
  }

  return undefined;
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array | null {
  if (!dataUrl.startsWith("data:")) return null;
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  const header = dataUrl.slice(5, comma);
  const body = dataUrl.slice(comma + 1);
  if (header.toLowerCase().endsWith(";base64")) {
    return Result.getOrNull(Base64.decode(body));
  }
  try {
    return new TextEncoder().encode(decodeURIComponent(body));
  } catch {
    return null;
  }
}

export async function hashAttachmentBytes(bytes: Uint8Array): Promise<Sha256Hex> {
  if (!globalThis.crypto?.subtle) return sha256Hex(bytes);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice(),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  ) as Sha256Hex;
}

export async function buildAttachmentHashesMap(input: {
  readonly originalAttachments: ReadonlyArray<ChatAttachment | UploadChatAttachment>;
  readonly persistedAttachments: ReadonlyArray<ChatAttachment>;
  readonly attachmentHashes?: Readonly<Record<string, Sha256Hex>> | undefined;
}): Promise<Map<string, Sha256Hex>> {
  const hashMap = new Map<string, Sha256Hex>();
  if (input.attachmentHashes !== undefined) {
    for (const [id, hash] of Object.entries(input.attachmentHashes)) {
      hashMap.set(id, hash);
    }
  }
  for (let i = 0; i < input.originalAttachments.length; i += 1) {
    const original = input.originalAttachments[i];
    const persisted = input.persistedAttachments[i];
    if (original === undefined) continue;
    if ("dataUrl" in original) {
      const bytes = decodeDataUrlBytes(original.dataUrl);
      if (bytes !== null) {
        const hash = await hashAttachmentBytes(bytes);
        if (persisted !== undefined) {
          hashMap.set(persisted.id, hash);
        }
        if ("id" in original && typeof original.id === "string") {
          hashMap.set(original.id, hash);
        }
      }
    } else if (persisted !== undefined) {
      const existing = hashMap.get(original.id);
      if (existing !== undefined) {
        hashMap.set(persisted.id, existing);
      }
    }
  }
  return hashMap;
}

export function buildSignedFiles(
  persistedAttachments: ReadonlyArray<ChatAttachment>,
  hashMap: ReadonlyMap<string, Sha256Hex>,
):
  | { readonly ok: true; readonly files: ReadonlyArray<SignedFileRef> }
  | { readonly ok: false; readonly missingAttachmentId: string } {
  const files: SignedFileRef[] = [];
  for (const attachment of persistedAttachments) {
    const sha256 = hashMap.get(attachment.id);
    if (sha256 === undefined) {
      return { ok: false, missingAttachmentId: attachment.id };
    }
    files.push({ sha256, name: attachment.name });
  }
  return { ok: true, files };
}
