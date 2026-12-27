import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  FireDeliveryId,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ChatAttachment, ChatAttachmentId } from "./chatAttachment.ts";
import {
  FireClientSurface,
  ImageContextRecord,
  ViewContextRecord,
  OrchestrationMessageContext,
  QuoteFired,
  ThreadPlace,
} from "./composerContext.ts";
import { ScopedThreadRef } from "./environment.ts";
import {
  PeerAttestedQuote,
  QuotedChipSummary,
  SignedMessageSubmission,
  SignedOnlyRejection,
} from "./signedMessage.ts";

export { QuoteFired, ThreadPlace };

const FIRE_NOTE_MAX_CHARS = 500;
const FIRE_CANDIDATES_MAX = 2;

export const FireInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  firedAt: IsoDateTime,
  context: Schema.optional(OrchestrationMessageContext),
  clientSurface: Schema.optional(FireClientSurface),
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

const FireShow = Schema.Literals(["beside", "main"]);

export const FireDelivery = Schema.Struct({
  id: FireDeliveryId,
  to: Schema.Struct({ ...ThreadPlace.fields, messageId: MessageId }),
  started: Schema.Boolean,
  screenshots: ForwardCompatibleOptional(
    Schema.Struct({ passed: Schema.Array(PositiveInt), of: NonNegativeInt }),
  ),
  show: ForwardCompatibleOptional(FireShow),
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

export const FireMoveInput = Schema.Struct({
  firedThreadId: ThreadId,
  deliveryId: FireDeliveryId,
  to: ScopedThreadRef,
});
export type FireMoveInput = typeof FireMoveInput.Type;

export const FireRemindDraft = Schema.Struct({
  id: TrimmedNonEmptyString,
  rev: NonNegativeInt,
  text: Schema.String,
  pictures: NonNegativeInt,
  apps: Schema.Array(Schema.String),
});
export type FireRemindDraft = typeof FireRemindDraft.Type;

export const FireRemindInput = Schema.Struct({
  device: TrimmedNonEmptyString,
  day: TrimmedNonEmptyString,
  at: IsoDateTime,
  drafts: Schema.Array(FireRemindDraft),
});
export type FireRemindInput = typeof FireRemindInput.Type;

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

export const FireDeliveryTarget = Schema.Union([
  Schema.Struct({ environmentId: FireTargetEnvironment, threadId: ThreadId }),
  Schema.Struct({ environmentId: FireTargetEnvironment, ...NewThreadTarget }),
]);

export const FireDeliverInput = Schema.Struct({
  screenshots: Schema.optional(Schema.Array(PositiveInt)),
  show: Schema.optional(FireShow),
  to: Schema.Union([
    ...FireDeliveryTarget.members,
    Schema.Struct({ sameAsFiredThreadId: ThreadId }),
  ]).annotate({
    description:
      "An existing thread, a new thread by title, or the destinations of an earlier fire.",
  }),
  candidates: Schema.optional(
    Schema.Array(Schema.Struct({ environmentId: FireTargetEnvironment, threadId: ThreadId }))
      .check(Schema.isMinLength(1), Schema.isMaxLength(FIRE_CANDIDATES_MAX))
      .annotate({
        description: "Other possible threads. Omit when following an earlier fire.",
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
      !("sameAsFiredThreadId" in to) ||
      "Omit `candidates` with `sameAsFiredThreadId`.",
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
  records: Schema.optional(Schema.Array(Schema.Union([ViewContextRecord, ImageContextRecord]))),
  fired: QuoteFired,
  firedAt: Schema.optional(IsoDateTime),
  clientSurface: ForwardCompatibleOptional(FireClientSurface),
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
