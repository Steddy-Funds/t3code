import {
  EnvironmentId,
  type MailAnswersRequest,
  type MailAnswersResponse,
  type MailDeliverRequest,
  type MailDeliverResponse,
  type MailDoneRequest,
  type MailDoneResponse,
  type MailFileHash,
  type MailFileProgress,
  type MailId,
  type MailKey,
  MailRouteRefusal,
  MailStuck,
  type MailUserWordsRequest,
  type MailUserWordsResponse,
  type MailWithdrawRequest,
  type MailWithdrawResponse,
  type MailWriteBackRequest,
  type MailWriteBackResponse,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class MailboxAwayError extends Schema.TaggedError<MailboxAwayError>()("MailboxAwayError", {
  mailbox: EnvironmentId,
  reason: MailStuck.fields.reason,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class MailRefusedError extends Schema.TaggedError<MailRefusedError>()(
  "MailRefusedError",
  MailRouteRefusal.fields,
) {}

export type MailCarrierError = MailboxAwayError | MailRefusedError;

export interface MailFileToSend {
  readonly mailId: MailId;
  readonly key: MailKey;
  readonly sha256: MailFileHash;
  readonly path: string;
  readonly offset: number;
}

export interface MailFileToFetch {
  readonly mailId: MailId;
  readonly key: MailKey;
  readonly sha256: MailFileHash;
  readonly bytes: number;
  readonly path: string;
}

export interface MailCarrier {
  readonly deliver: (
    input: MailDeliverRequest,
  ) => Effect.Effect<MailDeliverResponse, MailCarrierError>;
  readonly writeBack: (
    input: MailWriteBackRequest,
  ) => Effect.Effect<MailWriteBackResponse, MailCarrierError>;
  readonly sendFile: (input: MailFileToSend) => Effect.Effect<MailFileProgress, MailCarrierError>;
  readonly fetchFile: (input: MailFileToFetch) => Effect.Effect<void, MailCarrierError>;
  readonly answers: (
    input: MailAnswersRequest,
  ) => Effect.Effect<MailAnswersResponse, MailCarrierError>;
  readonly withdraw: (
    input: MailWithdrawRequest,
  ) => Effect.Effect<MailWithdrawResponse, MailCarrierError>;
  readonly done: (input: MailDoneRequest) => Effect.Effect<MailDoneResponse, MailCarrierError>;
  readonly userWords: (
    input: MailUserWordsRequest,
  ) => Effect.Effect<MailUserWordsResponse, MailCarrierError>;
}
