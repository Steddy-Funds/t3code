import { filesWithoutMarkedCopies, withoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import { askedMailQuestion } from "@t3tools/client-runtime/state/mailQuestions";
import type { AgentMailMessage, UserMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailFile, MailId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, FileIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { markdownProseDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Button } from "../ui/button";
import type { MailRef } from "./mailDraft";
import { AnswerWords, MailQuestions } from "./MailQuestions";
import { MailText } from "./MailText";
import { MailThreadLink } from "./MailThreadLink";
import type { MailReplyControl } from "./useMailReply";
import { SentMailComments } from "./SentMailComments";
import { useUndoMail } from "./useUndoMail";

const NEWEST_MESSAGE = "data-newest-mail-message";

export const showNewestMailMessage = () =>
  requestAnimationFrame(() =>
    document.querySelector(`[${NEWEST_MESSAGE}]`)?.scrollIntoView({ block: "nearest" }),
  );

export function MailConversation({
  control,
  machine,
  onUndone,
}: {
  control: MailReplyControl;
  machine: string;
  onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const gt = useGT();
  const [, ...later] = control.messages;
  if (later.length === 0) return null;
  const newestOfUser = later.findLast(({ by }) => by === "user");
  return (
    <ol aria-label={gt`Conversation`} className="flex flex-col gap-5">
      {later.map((message, index) => (
        <li
          key={message.id}
          className="flex scroll-mt-4 scroll-mb-48 flex-col"
          {...(index === later.length - 1 ? { [NEWEST_MESSAGE]: "" } : {})}
        >
          {message.by === "agent" ? (
            <AgentMessage control={control} message={message} />
          ) : (
            <UserMessage
              control={control}
              message={message}
              machine={machine}
              canUndo={message === newestOfUser}
              onUndone={onUndone}
            />
          )}
        </li>
      ))}
    </ol>
  );
}

function AgentMessage({
  control,
  message,
}: {
  control: MailReplyControl;
  message: AgentMailMessage;
}) {
  const m = useMessages();
  const now = useNowMinuteMs();
  return (
    <>
      <p className="mb-1 truncate text-2xs text-muted-foreground">
        {`${control.agent} · ${formatRelativeTimeLabel(message.at, now, m)}`}
      </p>
      <MailText environmentId={control.mailRef.environmentId} message={message} />
      <MailQuestions control={control} message={message} />
    </>
  );
}

function UserMessage({
  control,
  message,
  machine,
  canUndo,
  onUndone,
}: {
  control: MailReplyControl;
  message: UserMailMessage;
  machine: string;
  canUndo: boolean;
  onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const gt = useGT();
  const { undoing, undo } = useUndoMail({ onUndone });
  const { mailRef, messages } = control;
  const { action, answers, comments, text } = message.reply;
  const files = filesWithoutMarkedCopies(message.reply);
  const answered = Object.entries(answers).map(([id, answer]) => ({
    id,
    answer,
    question: askedMailQuestion(messages, id),
  }));
  return (
    <div className="flex max-w-9/10 flex-col items-end gap-1 self-end">
      <div className="flex max-w-full flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-sm">
        {action === undefined ? null : <p className="font-medium wrap-anywhere">{action.label}</p>}
        {answered.length > 0 ? (
          <dl className="flex flex-col gap-1">
            {answered.map(({ id, question, answer }) => (
              <div key={id} className="flex min-w-0 flex-col">
                <dt className="text-2xs text-muted-foreground wrap-anywhere">
                  {question?.header ?? gt`Question`}
                </dt>
                <dd className="font-medium">
                  <AnswerWords question={question} answer={answer} />
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        <SentMailComments comments={comments} />
        {text.trim() === "" ? null : (
          <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(text)}>
            {text}
          </p>
        )}
        {files.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {files.map((file) => (
              <SentFile key={file.name} mailRef={mailRef} file={file} />
            ))}
          </ul>
        ) : null}
      </div>
      {message.undoUntil !== undefined && canUndo && control.canReply ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={undoing}
          onClick={() =>
            void undo({
              ...mailRef,
              messageId: message.id,
              reply: withoutMarkedCopies(
                messages.filter(({ id }) => id !== message.id),
                message.reply,
              ),
            })
          }
        >
          {gt`Undo`}
        </Button>
      ) : (
        <WhereItWent message={message} machine={machine} agent={control.agent} />
      )}
    </div>
  );
}

function SentFile({
  mailRef: { environmentId, mailId },
  file,
}: {
  mailRef: MailRef;
  file: MailFile;
}) {
  const url = useAssetUrlState(environmentId, { _tag: "mail-file", mailId, sha256: file.sha256 });
  const isImage = mailFileShows(file) === "image";
  return (
    <li className="max-w-full">
      <a
        href={url._tag === "Success" ? url.url : undefined}
        target="_blank"
        rel="noreferrer"
        aria-label={file.name}
        className="flex min-w-0 items-center gap-1.5 overflow-hidden rounded-md border border-border text-2xs text-muted-foreground hover:text-foreground"
      >
        {isImage && url._tag === "Success" ? (
          <img src={url.url} alt="" className="h-16 max-w-40 object-cover" />
        ) : (
          <span className="flex min-w-0 items-center gap-1.5 px-2 py-1">
            <FileIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{file.name}</span>
          </span>
        )}
      </a>
    </li>
  );
}

const ON_ITS_WAY_MS = 60_000;

function WhereItWent({
  message: { at, delivery },
  machine,
  agent,
}: {
  message: UserMailMessage;
  machine: string;
  agent: string;
}) {
  const gt = useGT();
  const now = useNowMinuteMs();
  switch (delivery.reached) {
    case "thread":
      return null;
    case "not_yet":
      return now - Date.parse(at) < ON_ITS_WAY_MS ? null : (
        <DeliveryLine>{gt`Goes to ${{ machine }} when it's back`}</DeliveryLine>
      );
    case "moved_thread":
      return (
        <DeliveryLine>
          <MailThreadLink
            thread={delivery.thread}
            className="inline-flex items-center gap-1 hover:text-foreground"
          >
            {gt`Went to the thread's new place`}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </MailThreadLink>
        </DeliveryLine>
      );
    case "nobody":
      return (
        <DeliveryLine>
          {delivery.reason === "thread_deleted"
            ? gt`This reached nobody: its thread was deleted`
            : gt`Waits here until ${{ agent }} looks`}
        </DeliveryLine>
      );
  }
}

const DeliveryLine = ({ children }: { children: ReactNode }) => (
  <p className="px-1 text-end text-2xs text-muted-foreground">{children}</p>
);
