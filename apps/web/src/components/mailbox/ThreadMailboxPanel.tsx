import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type MailIcons, mailToOpenNext } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailId, MailSummary, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, CircleCheckIcon } from "lucide-react";
import { useState } from "react";

import { useThreadShell } from "~/state/entities";
import { mailboxEnvironment, useMailboxState, useThreadMailQueue } from "~/state/mailbox";
import { useEnvironmentQuery } from "~/state/query";

import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { AnsweredLine } from "./MailAnswered";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { LoadingMail, MailboxProblem } from "./MailboxShell";
import { LoadingRows, MailRow } from "./MailQueue";
import { useHeldMailIds } from "./mailSend";
import { MailUndoNotice } from "./MailUndoNotice";
import { OpenMail } from "./OpenMail";

export function ThreadMailboxPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const shell = useThreadShell(threadRef);
  const rootThreadRef = scopeThreadRef(
    threadRef.environmentId,
    shell?.lineage.rootThreadId ?? threadRef.threadId,
  );
  const rootKey = scopedThreadKey(rootThreadRef);
  const mailbox = useMailboxState();
  const queue = useThreadMailQueue(rootThreadRef);
  const held = useHeldMailIds();
  const [selection, setSelection] = useState<{
    readonly rootKey: string;
    readonly mailId: MailId | null;
  }>({ rootKey, mailId: null });
  const [answeredState, setAnsweredState] = useState<{
    readonly rootKey: string;
    readonly showing: boolean;
  }>({ rootKey, showing: false });

  const selectedMailId = selection.rootKey === rootKey ? selection.mailId : null;
  const showingAnswered = answeredState.rootKey === rootKey && answeredState.showing;
  const setSelectedMailId = (mailId: MailId | null) => setSelection({ rootKey, mailId });
  const setShowingAnswered = (showing: boolean) => setAnsweredState({ rootKey, showing });

  if (mailbox.state === "loading") {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background p-3">
        <LoadingMail />
      </div>
    );
  }

  if (mailbox.state !== "ready") {
    return (
      <MailboxProblem title={<T>Thread mailbox unavailable</T>} onRetry={null}>
        <T>The mailbox machine is not connected.</T>
      </MailboxProblem>
    );
  }

  const activeQueue = queue.filter(({ id }) => !held.has(id));

  if (selectedMailId !== null) {
    const selectedSummary = queue.find(({ id }) => id === selectedMailId);
    const advance = () => {
      if (selectedSummary === undefined) {
        setSelectedMailId(null);
        return;
      }
      const next = mailToOpenNext(activeQueue, selectedSummary);
      setSelectedMailId(next?.id ?? null);
    };
    return (
      <OpenMail
        key={selectedMailId}
        environmentId={mailbox.environmentId}
        mailId={selectedMailId}
        queue={queue}
        embedded
        onBack={() => setSelectedMailId(null)}
        onAfterSend={advance}
        onScopeChanged={advance}
      />
    );
  }

  return (
    <div
      data-thread-mailbox-panel=""
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div className="@container/mail-queue flex flex-col gap-0.5 px-2.5 py-2">
          {showingAnswered ? (
            <ThreadAnsweredList
              environmentId={mailbox.environmentId}
              rootThread={rootThreadRef}
              liveQueue={queue}
              onSelect={setSelectedMailId}
              onBack={() => setShowingAnswered(false)}
            />
          ) : (
            <ThreadWaitingList
              mails={activeQueue}
              icons={mailbox.view.icons}
              onSelect={setSelectedMailId}
              onOpenAnswered={() => setShowingAnswered(true)}
            />
          )}
        </div>
      </ScrollArea>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-3 empty:hidden">
        <MailboxAwayNotice />
        <MailUndoNotice />
      </div>
    </div>
  );
}

function ThreadWaitingList({
  mails,
  icons,
  onSelect,
  onOpenAnswered,
}: {
  mails: ReadonlyArray<MailSummary>;
  icons: MailIcons;
  onSelect: (mailId: MailId) => void;
  onOpenAnswered: () => void;
}) {
  const gt = useGT();
  return (
    <>
      {mails.length > 0 ? (
        <ul aria-label={gt`Thread mail waiting for you`}>
          {mails.map((mail) => (
            <li key={mail.id}>
              <MailRow
                mail={mail}
                icon={mail.iconId === undefined ? null : icons[mail.iconId]}
                isOpen={false}
                onSelect={() => onSelect(mail.id)}
              />
            </li>
          ))}
        </ul>
      ) : (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CircleCheckIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No thread mail</T>
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      <AnsweredLine hasQueue={mails.length > 0} onOpen={onOpenAnswered} />
    </>
  );
}

function ThreadAnsweredList({
  environmentId,
  rootThread,
  liveQueue,
  onSelect,
  onBack,
}: {
  environmentId: EnvironmentId;
  rootThread: ScopedThreadRef;
  liveQueue: ReadonlyArray<MailSummary>;
  onSelect: (mailId: MailId) => void;
  onBack: () => void;
}) {
  const gt = useGT();
  const { data, error, refresh } = useEnvironmentQuery(
    mailboxEnvironment.closed({
      environmentId,
      input: { scope: "thread", rootThread },
    }),
  );
  const liveIds = new Set(liveQueue.map(({ id }) => id));
  const mails = (data?.mails ?? []).filter(({ id }) => !liveIds.has(id));
  return (
    <>
      <div className="mb-1 border-b border-border/60 pb-1">
        <Button
          size="compact"
          variant="ghost-muted"
          className="w-full justify-start"
          onClick={onBack}
        >
          <ArrowLeftIcon aria-hidden className="size-3.5" />
          <T>Back</T>
        </Button>
      </div>
      {data === null && error === null ? (
        <LoadingRows />
      ) : error !== null ? (
        <MailboxProblem title={<T>Answered mail unavailable</T>} onRetry={refresh}>
          <T>The mailbox didn't answer.</T>
        </MailboxProblem>
      ) : mails.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>No answered thread mail</T>
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul aria-label={gt`Answered thread mail`}>
          {mails.map((mail) => (
            <li key={mail.id}>
              <MailRow
                mail={mail}
                icon={mail.iconId === undefined ? null : data?.icons[mail.iconId]}
                isOpen={false}
                onSelect={() => onSelect(mail.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
