import {
  type AuthSessionId,
  type EnvironmentId,
  type IsoDateTime,
  type MailAgentMessage,
  type MailAlreadyClosedError,
  MailboxNotAvailableError,
  type MailboxStorageError,
  type MailboxUnreachableError,
  type MailClosing,
  type MailDelivery,
  type MailDraft,
  type MailId,
  type MailKind,
  type MailNotFoundError,
  type MailSaidDraft,
  type MailStuck,
  type MailUserMessage,
  OrchestratorMcpClientRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class MailDraftRefusedError extends Schema.TaggedError<MailDraftRefusedError>()(
  "MailDraftRefusedError",
  { problem: Schema.String },
) {
  override get message() {
    return this.problem;
  }
}

export class MailFileUnreadableError extends Schema.TaggedError<MailFileUnreadableError>()(
  "MailFileUnreadableError",
  { path: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return `The file ${this.path} couldn't be read, so the mail wasn't sent.`;
  }
}

export class MailRequestReusedError extends Schema.TaggedError<MailRequestReusedError>()(
  "MailRequestReusedError",
  { clientRequestId: OrchestratorMcpClientRequestId },
) {
  override get message() {
    return `Nothing was sent: the clientRequestId "${this.clientRequestId}" belongs to another mail or message of yours. Reuse one only to retry the same call.`;
  }
}

export type MailCaller =
  | { readonly origin: "internal"; readonly threadId: ThreadId }
  | {
      readonly origin: "external";
      readonly sessionId: AuthSessionId;
      readonly client: string;
    };

export type SentMailState =
  | { readonly state: "queued"; readonly stuck: MailStuck["reason"] | null }
  | {
      readonly state: "scheduled";
      readonly deliverAt: IsoDateTime;
      readonly atMailbox: boolean;
    }
  | { readonly state: "open" }
  | { readonly state: "answered" }
  | { readonly state: "closed"; readonly closing: MailClosing };

export type SentMailMessage =
  | (Omit<MailAgentMessage, "seq"> & { readonly seq: number | null })
  | (MailUserMessage & { readonly delivery: MailDelivery });

export interface SentMail {
  readonly id: MailId;
  readonly title: string;
  readonly kind: MailKind;
  readonly sentAt: IsoDateTime;
  readonly mailbox: EnvironmentId;
  readonly status: SentMailState;
}

export interface SentMailDetail extends SentMail {
  readonly messages: ReadonlyArray<SentMailMessage>;
}

type OutboxError = MailboxNotAvailableError | MailboxStorageError;
type WriteError =
  | MailDraftRefusedError
  | MailFileUnreadableError
  | MailRequestReusedError
  | OutboxError;

export class MailOutbox extends Context.Service<
  MailOutbox,
  {
    readonly send: (input: {
      readonly caller: MailCaller;
      readonly draft: MailDraft;
      readonly clientRequestId?: typeof OrchestratorMcpClientRequestId.Type;
    }) => Effect.Effect<SentMail, WriteError>;
    readonly reply: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
      readonly said: MailSaidDraft;
      readonly clientRequestId?: typeof OrchestratorMcpClientRequestId.Type;
    }) => Effect.Effect<SentMail, MailNotFoundError | MailAlreadyClosedError | WriteError>;
    readonly list: (input: {
      readonly caller: MailCaller;
    }) => Effect.Effect<ReadonlyArray<SentMail>, OutboxError>;
    readonly read: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
    }) => Effect.Effect<SentMailDetail, MailNotFoundError | OutboxError>;
    readonly withdraw: (input: {
      readonly caller: MailCaller;
      readonly mailId: MailId;
    }) => Effect.Effect<
      SentMail,
      MailNotFoundError | MailAlreadyClosedError | MailboxUnreachableError | OutboxError
    >;
  }
>()("t3/mailbox/MailOutbox") {}

const notAvailable = (operation: string) => () =>
  Effect.fail(new MailboxNotAvailableError({ operation }));

export const layer = Layer.succeed(MailOutbox, {
  send: notAvailable("outbox.send"),
  reply: notAvailable("outbox.reply"),
  list: notAvailable("outbox.list"),
  read: notAvailable("outbox.read"),
  withdraw: notAvailable("outbox.withdraw"),
});
