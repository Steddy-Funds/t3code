import type { MailDetail, MailReplyInput } from "@t3tools/contracts";
import {
  buildMailReplyStatement,
  replyForPolicyAgent,
  replyForSender,
} from "@t3tools/shared/mailReplySignedText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { MessageSigner, unavailable } from "../platform/messageSigner.ts";
import { getInitialServerConfig } from "../rpc/client.ts";
import {
  MessageSigningFailedError,
  resolveSigningKey,
  selectedKeySigningFailed,
  signWithKey,
} from "./signedMessageHelpers.ts";

type Reply = MailReplyInput["mails"][number];
export type MailReplyToSign = Pick<Reply, "messageId" | "lastSeen" | "reply"> & {
  readonly mail: Pick<MailDetail, "id" | "originalTitle" | "origin" | "messages" | "policyTarget">;
};

export const signMailReplyBatch = Effect.fn("MessageSigner.signMailReplyBatch")(function* (
  entries: ReadonlyArray<MailReplyToSign>,
) {
  const rows: ReadonlyArray<Reply> = entries.map(({ mail, ...entry }) => ({
    ...entry,
    mailId: mail.id,
  }));
  const service = yield* Effect.serviceOption(MessageSigner);
  if (Option.isNone(service) || service.value === unavailable) return rows;
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.mailboxSignedReplies !== true) return rows;
  const signer = service.value;
  const { target } = yield* EnvironmentSupervisor;
  const key = yield* resolveSigningKey(signer, { environmentId: target.environmentId });
  if (key === undefined) return rows;
  const sign = Effect.fnUntraced(function* (input: Parameters<typeof buildMailReplyStatement>[0]) {
    const signature = yield* signWithKey(signer, key, buildMailReplyStatement(input));
    if (!signature) return yield* selectedKeySigningFailed();
    return signature;
  });
  const date = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* (row, index): Effect.fn.Return<Reply, MessageSigningFailedError> {
      const { mail } = entries[index]!;
      const { claimed } = mail.origin;
      const base = { ...row, title: mail.originalTitle, date, signers: key.signers };
      const policy = mail.policyTarget;
      const sender = replyForSender(row.reply, policy?.questionId ?? null);
      const answer = policy && replyForPolicyAgent(row.reply, policy.questionId);
      const signature =
        sender && claimed.origin !== "external" && claimed.thread
          ? yield* sign({
              ...base,
              scope: "sender",
              reply: sender,
              messages: mail.messages,
              to: { environmentId: claimed.environmentId, threadId: claimed.thread.threadId },
            })
          : undefined;
      if (policy && answer) {
        const question = mail.messages
          .flatMap((message) =>
            message.by === "agent" && message.seq <= row.lastSeen ? (message.questions ?? []) : [],
          )
          .find((q) => q.id === policy.questionId && q.askedBy === "policy_agent");
        if (!question)
          return yield* new MessageSigningFailedError(
            translatableMessage(msg("Could not hash message context for signing.")),
          );
        const policySignature = yield* sign({
          ...base,
          scope: "policy_agent",
          reply: answer,
          question,
          to: { environmentId: target.environmentId, threadId: policy.threadId },
        });
        return { ...row, ...(signature ? { signature } : {}), policySignature };
      }
      return signature ? { ...row, signature } : row;
    }),
  );
});
