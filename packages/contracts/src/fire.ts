import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  FireDeliveryId,
  ForwardCompatibleNullable,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment, ChatAttachmentId } from "./chatAttachment.ts";
import { ScopedThreadRef } from "./environment.ts";
import {
  PeerAttestedQuote,
  QuotedChipSummary,
  SignedMessageSubmission,
  SignedOnlyRejection,
} from "./signedMessage.ts";

const FIRE_NOTE_MAX_CHARS = 500;
const FIRE_CANDIDATES_MAX = 2;

export const ThreadPlace = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
});
export type ThreadPlace = typeof ThreadPlace.Type;

export const FireInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  firedAt: IsoDateTime,
  signature: Schema.optional(SignedMessageSubmission),
});
export type FireInput = typeof FireInput.Type;

export const FireResult = Schema.Struct({
  threadId: ThreadId,
  resumed: Schema.Boolean,
});
export type FireResult = typeof FireResult.Type;

export const FireDeliveryState = Schema.Literals(["sent", "held", "moved", "failed"]);
export type FireDeliveryState = typeof FireDeliveryState.Type;

export const FireDelivery = Schema.Struct({
  id: FireDeliveryId,
  to: Schema.Struct({ ...ThreadPlace.fields, messageId: MessageId }),
  started: Schema.Boolean,
  focus: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  candidates: Schema.optional(Schema.Array(ThreadPlace)),
  at: IsoDateTime,
  state: ForwardCompatibleNullable(FireDeliveryState),
  movedTo: Schema.optional(FireDeliveryId),
  leftRunning: Schema.optional(Schema.Boolean),
});
export type FireDelivery = typeof FireDelivery.Type;

export const ThreadFired = Schema.Struct({
  messageId: MessageId,
  firedAt: IsoDateTime,
  deliveries: Schema.Array(FireDelivery),
});
export type ThreadFired = typeof ThreadFired.Type;

export const QuoteFired = Schema.Struct({
  by: ThreadPlace,
  deliveryId: FireDeliveryId,
  note: Schema.optional(Schema.String),
});
export type QuoteFired = typeof QuoteFired.Type;

export const FireMoveInput = Schema.Struct({
  firedThreadId: ThreadId,
  deliveryId: FireDeliveryId,
  to: ScopedThreadRef,
});
export type FireMoveInput = typeof FireMoveInput.Type;

export class FireError extends Schema.TaggedError<FireError>()("FireError", {
  reason: Schema.Literals(["not-found", "refused", "unavailable", "failed"]),
  detail: Schema.String,
  signedOnly: Schema.optional(SignedOnlyRejection),
}) {
  override get message(): string {
    return this.detail;
  }
}

const NewThreadTarget = {
  projectId: Schema.optional(
    ProjectId.annotate({ description: "Leave it out for a thread without a project." }),
  ),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
};

const FireTargetEnvironment = Schema.optional(
  EnvironmentId.annotate({ description: "A linked environment. Leave it out for this one." }),
);

export const FireDeliverInput = Schema.Struct({
  to: Schema.Union([
    Schema.Struct({ environmentId: FireTargetEnvironment, threadId: ThreadId }),
    Schema.Struct({ environmentId: FireTargetEnvironment, ...NewThreadTarget }),
  ]).annotate({
    description: "`threadId` of an existing thread, or `title` to start a new one.",
  }),
  candidates: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: FireTargetEnvironment, threadId: ThreadId }))
      .check(Schema.isMinLength(1), Schema.isMaxLength(FIRE_CANDIDATES_MAX))
      .annotate({
        description:
          "Only with a new thread, when you weren't sure: the threads it may have belonged to.",
      }),
  ),
  focus: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "An exact passage of the message, when only that part belongs there.",
    }),
  ),
  note: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(FIRE_NOTE_MAX_CHARS)).annotate({
      description: "Your own words, shown as yours beside the user's message.",
    }),
  ),
}).check(
  Schema.makeFilter(
    ({ to, candidates }) =>
      candidates === undefined ||
      !("threadId" in to) ||
      "Pass `candidates` only when `to` starts a new thread.",
  ),
);
export type FireDeliverInput = typeof FireDeliverInput.Type;

export const FireDeliverResult = Schema.Struct({
  link: Schema.String,
  state: Schema.Literals(["sent", "held"]),
});
export type FireDeliverResult = typeof FireDeliverResult.Type;

export const FireReceiveInput = Schema.Struct({
  to: Schema.Union([Schema.Struct({ threadId: ThreadId }), Schema.Struct(NewThreadTarget)]),
  carried: Schema.optional(TrimmedNonEmptyString),
  unsigned: Schema.optional(PeerAttestedQuote),
  focus: Schema.optional(TrimmedNonEmptyString),
  chips: Schema.Array(QuotedChipSummary),
  fired: QuoteFired,
  firedAt: Schema.optional(IsoDateTime),
  pictures: Schema.Array(ChatAttachmentId),
  deliveryId: FireDeliveryId,
}).check(
  Schema.makeFilter(
    ({ carried, unsigned }) =>
      (carried === undefined) !== (unsigned === undefined) ||
      "Pass either `carried` or `unsigned`, not both.",
  ),
  Schema.makeFilter(
    ({ deliveryId, fired }) =>
      deliveryId === fired.deliveryId || "`deliveryId` and `fired.deliveryId` must match.",
  ),
);
export type FireReceiveInput = typeof FireReceiveInput.Type;

export const FireReceiveResult = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  title: Schema.String,
});
export type FireReceiveResult = typeof FireReceiveResult.Type;
