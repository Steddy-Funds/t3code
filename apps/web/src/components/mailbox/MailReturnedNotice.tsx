import type { MailDetail, MailReturnedWith } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Alert, AlertDescription } from "../ui/alert";
import { InlineButton } from "../ui/button";
import { messageParts } from "./mailReturned.logic";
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

const Words = ({ children }: { children: string }) => (
  <bdi dir={textDirection(children)}>{children}</bdi>
);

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
  const words = (
    <T>
      Answered by your policy agent, with your words: &quot;
      <Var>
        <Words>{userWords}</Words>
      </Var>
      &quot;
    </T>
  );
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
          <p className={cn("whitespace-pre-wrap wrap-anywhere", !isOpen && "line-clamp-3")}>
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
      {isOpen && saysMore ? <WholeMessage message={message} /> : null}
      {isOpen && note !== undefined ? (
        <p className="whitespace-pre-wrap wrap-anywhere">
          <T>
            Policy agent's note: &quot;
            <Var>
              <Words>{note}</Words>
            </Var>
            &quot;
          </T>
        </p>
      ) : null}
    </>
  );
}

function WholeMessage({ message }: { message: string }) {
  return (
    <p
      className="border-s-2 border-info/40 ps-2 whitespace-pre-wrap wrap-anywhere"
      dir={textDirection(message)}
    >
      {messageParts(message).map(({ at, text, isQuoted }) => (
        <bdi
          key={at}
          dir={textDirection(text)}
          className={isQuoted ? undefined : "text-foreground"}
        >
          {text}
        </bdi>
      ))}
    </p>
  );
}

function PlaceOfWords({
  saidIn: { environmentId, threadId, messageId },
  threadTitle,
  machine,
}: Pick<MailReturnedWith, "saidIn" | "threadTitle" | "machine">) {
  const gt = useGT();
  const thread = {
    environmentId,
    threadId,
    title: threadTitle.trim() === "" ? gt`Open message` : threadTitle,
  };
  const { title, isInThisApp } = useMailThread(thread);
  return isInThisApp ? (
    <MailThreadLink
      thread={thread}
      messageId={messageId}
      className="inline-flex max-w-full items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
    >
      <Words>{title}</Words>
      <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
    </MailThreadLink>
  ) : (
    <Words>{machine}</Words>
  );
}
