import {
  type MailAddFileInput,
  type MailAlreadyClosedError,
  type MailAttachmentNotFoundError,
  type MailboxError,
  MailboxNotAvailableError,
  type MailboxSnapshot,
  type MailClosedInput,
  type MailClosedPage,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailFile,
  type MailFileHash,
  type MailGuidelines,
  type MailHasQuestionsError,
  type MailHeldResult,
  type MailId,
  type MailInput,
  type MailMessageIdReusedError,
  type MailMovedOnError,
  type MailNotFoundError,
  type MailNotYourTurnError,
  type MailReplyInput,
  type MailReplyRefusedError,
  type MailSaveDraftInput,
  type MailSeenInput,
  type MailUndoInput,
  type MailUndoNotNewestError,
  type MailUndoTooLateError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

export interface StoredMailFile {
  readonly path: string;
  readonly fileName: string;
  readonly mimeType: string;
}

export class Mailbox extends Context.Service<
  Mailbox,
  {
    readonly changes: Stream.Stream<MailboxSnapshot, MailboxError>;
    readonly get: (input: MailInput) => Effect.Effect<MailDetail, MailNotFoundError | MailboxError>;
    readonly closed: (input: MailClosedInput) => Effect.Effect<MailClosedPage, MailboxError>;
    readonly reply: (
      input: MailReplyInput,
    ) => Effect.Effect<
      MailHeldResult,
      | MailNotFoundError
      | MailMovedOnError
      | MailNotYourTurnError
      | MailMessageIdReusedError
      | MailReplyRefusedError
      | MailboxError
    >;
    readonly saveDraft: (
      input: MailSaveDraftInput,
    ) => Effect.Effect<void, MailNotFoundError | MailboxError>;
    readonly delay: (
      input: MailDelayInput,
    ) => Effect.Effect<void, MailNotFoundError | MailNotYourTurnError | MailboxError>;
    readonly done: (
      input: MailDoneInput,
    ) => Effect.Effect<
      MailHeldResult,
      | MailNotFoundError
      | MailAlreadyClosedError
      | MailMovedOnError
      | MailHasQuestionsError
      | MailboxError
    >;
    readonly undo: (
      input: MailUndoInput,
    ) => Effect.Effect<
      void,
      MailNotFoundError | MailUndoNotNewestError | MailUndoTooLateError | MailboxError
    >;
    readonly addFile: (
      input: MailAddFileInput,
    ) => Effect.Effect<MailFile, MailNotFoundError | MailAttachmentNotFoundError | MailboxError>;
    readonly opened: (
      input: MailSeenInput,
    ) => Effect.Effect<void, MailNotFoundError | MailboxError>;
    readonly left: (input: MailSeenInput) => Effect.Effect<void, MailNotFoundError | MailboxError>;
    readonly guidelines: Effect.Effect<MailGuidelines, MailboxError>;
    readonly file: (input: {
      readonly mailId: MailId;
      readonly sha256: MailFileHash;
    }) => Effect.Effect<StoredMailFile, MailNotFoundError | MailboxError>;
  }
>()("t3/mailbox/Mailbox") {}

const notAvailable = (operation: string) => () =>
  Effect.fail(new MailboxNotAvailableError({ operation }));

export const layer = Layer.succeed(Mailbox, {
  changes: Stream.fromEffect(notAvailable("mailbox.changes")()),
  get: notAvailable("mailbox.get"),
  closed: notAvailable("mailbox.closed"),
  reply: notAvailable("mailbox.reply"),
  saveDraft: notAvailable("mailbox.saveDraft"),
  delay: notAvailable("mailbox.delay"),
  done: notAvailable("mailbox.done"),
  undo: notAvailable("mailbox.undo"),
  addFile: notAvailable("mailbox.addFile"),
  opened: notAvailable("mailbox.opened"),
  left: notAvailable("mailbox.left"),
  guidelines: notAvailable("mailbox.guidelines")(),
  file: notAvailable("mailbox.file"),
});
