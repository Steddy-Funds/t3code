import type {
  MailAlreadyClosedError,
  MailboxStorageError,
  MailFileProgress,
  MailMessageIdReusedError,
  MailNotFoundError,
  MailReplyRefusedError,
  MailRouteRefusal,
} from "@t3tools/contracts";

import type { MailFileOffsetError, MailFileSpoiltError } from "./MailFiles.ts";

export type MailArrivalError =
  | MailNotFoundError
  | MailMessageIdReusedError
  | MailAlreadyClosedError
  | MailReplyRefusedError
  | MailFileOffsetError
  | MailFileSpoiltError
  | MailboxStorageError;

type Refused = MailRouteRefusal["refused"];

const REFUSED = {
  MailNotFoundError: "mail_not_found",
  MailMessageIdReusedError: "message_id_reused",
  MailAlreadyClosedError: "mail_closed",
  MailReplyRefusedError: "reply_refused",
  MailFileOffsetError: "wrong_offset",
  MailFileSpoiltError: "wrong_hash",
  MailboxStorageError: "not_available",
} as const satisfies Record<MailArrivalError["_tag"], Refused>;

export interface MailRefusal {
  readonly refused: Refused;
  readonly file?: MailFileProgress;
}

export const refusalOf = (error: MailArrivalError): MailRefusal => ({
  refused: REFUSED[error._tag],
  ...(error._tag === "MailFileOffsetError" ? { file: error.progress } : {}),
});

export const REFUSAL_STATUS = {
  invalid_mail: 400,
  not_a_link: 403,
  link_read_only: 403,
  mail_not_found: 404,
  file_not_found: 404,
  mail_closed: 409,
  message_id_reused: 409,
  reply_refused: 409,
  wrong_offset: 409,
  wrong_hash: 422,
  not_available: 503,
} as const satisfies Record<Refused, number>;
