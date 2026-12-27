import type {
  EnvironmentId,
  MailDetail,
  MailReplyInput,
  SignedStatement,
} from "@t3tools/contracts";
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
export type MailReplyToSign = Pick<
  Reply,
  "messageId" | "lastSeen" | "reply" | "kind" | "basedOn"
> & {
  readonly mail: Pick<MailDetail, "id" | "originalTitle" | "origin" | "messages" | "policyTarget">;
};

export const signMailReplyBatch = Effect.fn("MessageSigner.signMailReplyBatch")(function* (
  entries: ReadonlyArray<MailReplyToSign>,
) {
  const rows: ReadonlyArray<Reply> = entries.map(({ mail, ...entry }) => ({
    ...entry,
    mailId: mail.id,
  }));
  if (
    !entries.some(
      ({
        mail: {
          origin: { claimed },
          policyTarget,
        },
      }) => policyTarget || (claimed.origin !== "external" && claimed.thread),
    )
  )
    return rows;
  const service = yield* Effect.serviceOption(MessageSigner);
  if (Option.isNone(service) || service.value === unavailable) return rows;
  const config = yield* getInitialServerConfig();
  if (config.environment.capabilities.mailboxSignedReplies !== true) return rows;
  const signer = service.value;
  const { target } = yield* EnvironmentSupervisor;
  const keys = new Map<EnvironmentId, Effect.Success<ReturnType<typeof resolveSigningKey>>>();
  const sign = Effect.fnUntraced(function* (
    to: SignedStatement["to"],
    compose: (
      headers: Pick<SignedStatement, "to" | "signers">,
    ) => ReturnType<typeof buildMailReplyStatement>,
  ) {
    const { environmentId } = to;
    if (!keys.has(environmentId)) {
      keys.set(environmentId, yield* resolveSigningKey(signer, { environmentId }));
    }
    const key = keys.get(environmentId);
    if (!key) return undefined;
    const signature = yield* signWithKey(signer, key, compose({ to, signers: key.signers }));
    if (!signature) return yield* selectedKeySigningFailed();
    return signature;
  });
  const date = DateTime.formatIso(yield* DateTime.now);
  return yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* (row, index): Effect.fn.Return<Reply, MessageSigningFailedError> {
      const { mail } = entries[index]!;
      const { claimed } = mail.origin;
      const base = { ...row, title: mail.originalTitle, date };
      const policy = mail.policyTarget;
      const sender = replyForSender(row.reply, policy?.questionId ?? null);
      const answer = policy && replyForPolicyAgent(row.reply, policy.questionId);
      const signature =
        sender && claimed.origin !== "external" && claimed.thread
          ? yield* sign(
              { environmentId: claimed.environmentId, threadId: claimed.thread.threadId },
              (headers) =>
                buildMailReplyStatement({
                  ...base,
                  ...headers,
                  scope: "sender",
                  reply: sender,
                  messages: mail.messages,
                }),
            )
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
        const policySignature = yield* sign(
          { environmentId: target.environmentId, threadId: policy.threadId },
          (headers) =>
            buildMailReplyStatement({
              ...base,
              ...headers,
              scope: "policy_agent",
              reply: answer,
              question,
            }),
        );
        return {
          ...row,
          ...(signature ? { signature } : {}),
          ...(policySignature ? { policySignature } : {}),
        };
      }
      return signature ? { ...row, signature } : row;
    }),
  );
});
