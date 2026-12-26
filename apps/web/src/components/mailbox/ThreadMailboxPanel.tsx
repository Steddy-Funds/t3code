import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type MailboxView,
  type MailIcons,
  mailToOpenNext,
  mergeClosedMailPages,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailId, MailSummary, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, CircleCheckIcon } from "lucide-react";
import { useContext, useState } from "react";

import {
  mailboxEnvironment,
  useMailboxRootThreadRef,
  useMailboxState,
  useThreadMailQueue,
} from "~/state/mailbox";

import { Alert, AlertAction, AlertDescription } from "../ui/alert";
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

const INITIAL_CURSORS: ReadonlyArray<string | undefined> = [undefined];

const threadClosedPageAtom = (
  environmentId: EnvironmentId,
  rootThread: ScopedThreadRef,
  cursor: string | undefined,
) =>
  mailboxEnvironment.closed({
    environmentId,
    input:
      cursor === undefined
        ? { scope: "thread", rootThread }
        : { scope: "thread", rootThread, cursor },
  });

const threadClosedMailPagesAtom = Atom.family((pagesKey: string) => {
  const [environmentId, rootThread, cursors] = JSON.parse(pagesKey) as [
    EnvironmentId,
    ScopedThreadRef,
    Array<string | null>,
  ];
  const pageAtoms = cursors.map((cursor) =>
    threadClosedPageAtom(environmentId, rootThread, cursor ?? undefined),
  );
  return Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web-mailbox:thread-closed-pages:${pagesKey}`),
  );
});

export function ThreadMailboxPanel({ threadRef }: { threadRef: ScopedThreadRef }) {
  const rootThreadRef = useMailboxRootThreadRef(threadRef);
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
        onUndone={setSelectedMailId}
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
              view={mailbox.view}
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
        <MailUndoNotice onUndone={setSelectedMailId} />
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
  view,
  rootThread,
  liveQueue,
  onSelect,
  onBack,
}: {
  environmentId: EnvironmentId;
  view: MailboxView;
  rootThread: ScopedThreadRef;
  liveQueue: ReadonlyArray<MailSummary>;
  onSelect: (mailId: MailId) => void;
  onBack: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const pageKey = `${environmentId}:${scopedThreadKey(rootThread)}:${view.closedRevision}`;
  const [pagination, setPagination] = useState<{
    readonly key: string;
    readonly cursors: ReadonlyArray<string | undefined>;
  }>({ key: pageKey, cursors: INITIAL_CURSORS });
  const cursors = pagination.key === pageKey ? pagination.cursors : INITIAL_CURSORS;
  const results = useAtomValue(
    threadClosedMailPagesAtom(
      JSON.stringify([
        environmentId,
        { environmentId: rootThread.environmentId, threadId: rootThread.threadId },
        cursors.map((cursor) => cursor ?? null),
      ]),
    ),
  );
  const values = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const merged = mergeClosedMailPages(values);
  const liveIds = new Set(liveQueue.map(({ id }) => id));
  const mails = merged.mails.filter(({ id }) => !liveIds.has(id));
  const failedIndex = results.findIndex((result) => result._tag === "Failure" && !result.waiting);
  const hasError = failedIndex !== -1;
  const isWaiting = results.some((result) => result.waiting);
  const last = results.at(-1);
  const isLoadingFirst =
    (values.length === 0 && !hasError && results.length > 0) ||
    (mails.length === 0 && isWaiting && !hasError);
  const isLoadingMore = results.length > 1 && last !== undefined && last.waiting;
  const hasMore =
    !hasError &&
    values.length === results.length &&
    values.length > 0 &&
    merged.nextCursor !== null;

  const loadNext = () => {
    if (!hasMore || isLoadingMore || merged.nextCursor === null) return;
    const nextCursor = merged.nextCursor;
    setPagination((current) => {
      const existing = current.key === pageKey ? current.cursors : INITIAL_CURSORS;
      return existing.includes(nextCursor)
        ? current
        : { key: pageKey, cursors: [...existing, nextCursor] };
    });
  };

  const retry = () => {
    if (failedIndex === -1) return;
    registry.refresh(threadClosedPageAtom(environmentId, rootThread, cursors[failedIndex]));
  };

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
      {isLoadingFirst ? <LoadingRows /> : null}
      {!isLoadingFirst && mails.length === 0 && !hasError ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>No answered thread mail</T>
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : null}
      {mails.length > 0 ? (
        <ul aria-label={gt`Answered thread mail`}>
          {mails.map((mail) => (
            <li key={mail.id}>
              <MailRow
                mail={mail}
                icon={
                  mail.iconId === undefined
                    ? null
                    : (merged.icons[mail.iconId] ?? view.icons[mail.iconId])
                }
                isOpen={false}
                onSelect={() => onSelect(mail.id)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {isLoadingMore ? <LoadingRows /> : null}
      {hasError ? (
        <Alert variant="error" size="compact" className="mt-1">
          <AlertDescription>
            <T>Answered mail couldn't be loaded.</T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={retry}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {hasMore ? (
        <div className="mt-1">
          <Button size="compact" variant="ghost-muted" className="w-full" onClick={loadNext}>
            <T>Show more</T>
          </Button>
        </div>
      ) : null}
    </>
  );
}
