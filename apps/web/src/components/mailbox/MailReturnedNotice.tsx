import type { MailDetail, MailReturnedWith } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Alert, AlertDescription } from "../ui/alert";
import { InlineButton } from "../ui/button";
import { MailThreadLink, useMailThread } from "./MailThreadLink";

const LONGEST_UNFOLDED_WORDS = 180;

export function MailReturnedNotice({
  mail,
  at,
  dismiss,
}: {
  mail: MailDetail;
  at: string;
  dismiss: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const answered = formatRelativeTimeLabel(at, now, m);
  return (
    <Alert variant="info" size="compact" controlAlignment="first-line">
      <ShieldIcon />
      <AlertDescription>
        {mail.returnedWith === undefined ? (
          `${gt`Answered by your policy agent`} · ${answered}`
        ) : (
          <WordsOfUser key={mail.id} returnedWith={mail.returnedWith} answered={answered} />
        )}
      </AlertDescription>
      {dismiss}
    </Alert>
  );
}

function WordsOfUser({
  returnedWith: { userWords, message, note, saidIn, threadTitle, machine },
  answered,
}: {
  returnedWith: MailReturnedWith;
  answered: string;
}) {
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(false);
  const folds = userWords.length > LONGEST_UNFOLDED_WORDS || userWords.includes("\n");
  const saysMore = message.trim() !== userWords.trim();
  const wordsAt = message.indexOf(userWords);
  const isInMessageBelow = saysMore && wordsAt !== -1;
  const words = gt`Answered by your policy agent, with your words: "${{ words: userWords }}"`;
  const details = (
    <>
      {answered}
      {" · "}
      <PlaceOfWords saidIn={saidIn} threadTitle={threadTitle} machine={machine} />
      {folds || saysMore || note !== undefined ? (
        <>
          {" · "}
          <InlineButton
            tone="muted"
            aria-expanded={isOpen}
            onClick={() => setIsOpen((open) => !open)}
          >
            {isOpen
              ? gt({ context: "folds a quoted message" })`Show less`
              : gt({ context: "opens a quoted message in full" })`Show more`}
          </InlineButton>
        </>
      ) : null}
    </>
  );
  return (
    <>
      {folds ? (
        <>
          <p
            className={cn(
              "whitespace-pre-wrap wrap-anywhere",
              (!isOpen || isInMessageBelow) && "line-clamp-3",
            )}
          >
            {words}
          </p>
          <p className="wrap-anywhere">{details}</p>
        </>
      ) : (
        <p className="wrap-anywhere">
          {words}
          {" · "}
          {details}
        </p>
      )}
      {isOpen && saysMore ? (
        <p
          className="border-s-2 border-info/40 ps-2 whitespace-pre-wrap wrap-anywhere"
          dir={textDirection(message)}
        >
          {isInMessageBelow ? (
            <>
              {message.slice(0, wordsAt)}
              <mark className="rounded-xs bg-warning/25 px-0.5 text-inherit">{userWords}</mark>
              {message.slice(wordsAt + userWords.length)}
            </>
          ) : (
            message
          )}
        </p>
      ) : null}
      {isOpen && note !== undefined ? (
        <p className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(note)}>
          {gt`Policy agent's note: "${{ note }}"`}
        </p>
      ) : null}
    </>
  );
}

function PlaceOfWords({
  saidIn: { environmentId, threadId, messageId },
  threadTitle,
  machine,
}: Pick<MailReturnedWith, "saidIn" | "threadTitle" | "machine">) {
  const thread = {
    environmentId,
    threadId,
    ...(threadTitle.trim() === "" ? {} : { title: threadTitle }),
  };
  const { title, isInThisApp } = useMailThread(thread);
  return isInThisApp ? (
    <MailThreadLink
      thread={thread}
      messageId={messageId}
      className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
    >
      {title}
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
    </MailThreadLink>
  ) : (
    machine
  );
}
