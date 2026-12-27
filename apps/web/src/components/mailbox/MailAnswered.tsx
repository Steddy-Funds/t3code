import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type MailboxView,
  mailDelayed,
  mailDelayedCount,
  mailRowTime,
  mergeClosedMailPages,
  replyBringingMailBack,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, useContext, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { create } from "zustand";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import {
  mailboxEnvironment,
  type MailboxState,
  useCanDelayMail,
  useMailboxSupportsDelay,
} from "~/state/mailbox";

import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { BringBackMailButton, MailReturnTime } from "./MailDelay";
import {
  LoadingRows,
  MailRow,
  moveBetweenRows,
  useMailQueueSections,
  useOpenMailId,
} from "./MailQueue";
import { mailQueueRows } from "@t3tools/client-runtime/state/mailBundle";

const INITIAL_CURSORS: ReadonlyArray<string | undefined> = [undefined];

type MailList = "queue" | "answered" | "delayed";

const useMailListMode = create<{
  readonly list: MailList;
  readonly workingExpanded: boolean;
  readonly pagination: {
    readonly key: string | null;
    readonly cursors: ReadonlyArray<string | undefined>;
  };
}>(() => ({
  list: "queue",
  workingExpanded: true,
  pagination: { key: null, cursors: INITIAL_CURSORS },
}));

const useMailList = () => useMailListMode((state) => state.list);

export const useMailWorkingExpanded = () => useMailListMode((state) => state.workingExpanded);

export const toggleMailWorkingExpanded = () => {
  useMailListMode.setState((state) => ({ workingExpanded: !state.workingExpanded }));
};

const returnToMailQueue = () => {
  useMailListMode.setState({
    list: "queue",
    pagination: { key: null, cursors: INITIAL_CURSORS },
  });
};

export function useEffectiveMailList(mailbox: MailboxState): MailList {
  const list = useMailList();
  const ready = mailbox.state === "ready" ? mailbox : null;
  const supportsDelay = useMailboxSupportsDelay(ready?.environmentId ?? null);
  const leaveDelayed =
    list === "delayed" &&
    ready !== null &&
    (!supportsDelay || mailDelayedCount(ready.view.mails) === 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets the stored sublist once the last delayed mail wakes or the mailbox changes
  useEffect(() => {
    if (leaveDelayed) returnToMailQueue();
  }, [leaveDelayed]);

  return leaveDelayed ? "queue" : list;
}

export const showMailQueue = () => {
  useMailListMode.setState({
    list: "queue",
    workingExpanded: true,
    pagination: { key: null, cursors: INITIAL_CURSORS },
  });
};

const closedPageAtom = (environmentId: EnvironmentId, cursor: string | undefined) =>
  mailboxEnvironment.closed({
    environmentId,
    input: cursor === undefined ? {} : { cursor },
  });

const EMPTY_CLOSED_PAGES_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof closedPageAtom>>>
>([]).pipe(Atom.withLabel("web-mailbox:closed-pages:empty"));

const closedMailPagesAtom = Atom.family((pagesKey: string) => {
  const [environmentId, cursors] = JSON.parse(pagesKey) as [EnvironmentId, Array<string | null>];
  const pageAtoms = cursors.map((cursor) => closedPageAtom(environmentId, cursor ?? undefined));
  return Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web-mailbox:closed-pages:${pagesKey}`),
  );
});

function useClosedMails(
  environmentId: EnvironmentId | null,
  view: MailboxView | null,
  enabled: boolean,
) {
  const registry = useContext(RegistryContext);
  const pagination = useMailListMode((state) => state.pagination);
  const key =
    enabled && environmentId !== null && view !== null
      ? `${environmentId}:${view.closedRevision}`
      : null;
  const cursors = key !== null && pagination.key === key ? pagination.cursors : INITIAL_CURSORS;
  const pagesKey =
    key !== null && environmentId !== null ? JSON.stringify([environmentId, cursors]) : null;
  const results = useAtomValue(
    pagesKey === null ? EMPTY_CLOSED_PAGES_ATOM : closedMailPagesAtom(pagesKey),
  );
  const values = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const merged = mergeClosedMailPages(values);
  const liveIds = new Set((view?.mails ?? []).map(({ id }) => id));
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
    if (key === null || !hasMore || isLoadingMore || merged.nextCursor === null) return;
    const nextCursor = merged.nextCursor;
    useMailListMode.setState((state) => {
      const current = state.pagination.key === key ? state.pagination.cursors : INITIAL_CURSORS;
      return current.includes(nextCursor)
        ? state
        : { ...state, pagination: { key, cursors: [...current, nextCursor] } };
    });
  };

  const retry = () => {
    if (environmentId === null || failedIndex === -1) return;
    registry.refresh(closedPageAtom(environmentId, cursors[failedIndex]));
  };

  return {
    mails,
    icons: merged.icons,
    hasMore,
    isLoadingFirst,
    isLoadingMore,
    hasError,
    loadNext,
    retry,
  };
}

export function useVisibleMailIds(mailbox: MailboxState): ReadonlyArray<MailId> {
  const list = useEffectiveMailList(mailbox);
  const workingExpanded = useMailWorkingExpanded();
  const openMailId = useOpenMailId();
  const ready = mailbox.state === "ready" ? mailbox : null;
  const sections = useMailQueueSections(
    list === "queue" ? (ready?.environmentId ?? null) : null,
    list === "queue" ? (ready?.view ?? null) : null,
    openMailId,
  );
  const closed = useClosedMails(
    ready?.environmentId ?? null,
    ready?.view ?? null,
    list === "answered" && ready !== null,
  );
  if (ready === null) return [];
  if (list === "answered") return closed.mails.map(({ id }) => id);
  if (list === "delayed") return mailDelayed(ready.view.mails).map(({ id }) => id);
  const topIds = mailQueueRows(sections.queue).map(({ leadMailId }) => leadMailId);
  return workingExpanded ? [...topIds, ...sections.working.map(({ id }) => id)] : topIds;
}

function switchListAndFocus(origin: HTMLElement, update: () => void, selector: string) {
  const viewport =
    origin.closest("main") ??
    origin.closest('[data-slot="scroll-area-viewport"]') ??
    origin.ownerDocument;
  flushSync(update);
  viewport.querySelector<HTMLElement>(selector)?.focus();
}

function ListLabel({ list }: { list: Exclude<MailList, "queue"> }) {
  return list === "delayed" ? (
    <T context="list of delayed mails">Delayed</T>
  ) : (
    <T context="list of closed mails">Answered</T>
  );
}

export function MailListLinks({
  environmentId,
  view,
  hasQueue = false,
}: {
  environmentId: EnvironmentId;
  view: MailboxView;
  hasQueue?: boolean;
}) {
  const supportsDelay = useMailboxSupportsDelay(environmentId);
  const count = supportsDelay ? mailDelayedCount(view.mails) : 0;
  return (
    <div
      className={cn(
        "flex flex-col gap-0.5",
        hasQueue && "mt-1.5 border-t border-sidebar-border/60 pt-1.5",
      )}
    >
      {(["delayed", "answered"] as const).map((list) =>
        list === "delayed" && count === 0 ? null : (
          <Button
            key={list}
            variant="ghost-muted"
            size="compact"
            className="w-full justify-between"
            data-mail-list={list}
            onClick={(event) => {
              switchListAndFocus(
                event.currentTarget,
                () => useMailListMode.setState({ list }),
                "[data-mail-list-back]",
              );
            }}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <ListLabel list={list} />
              {list === "delayed" ? (
                <span className="rounded-full bg-sidebar-foreground/7 px-1.5 text-2xs tabular-nums">
                  {count}
                </span>
              ) : null}
            </span>
            <ChevronRightIcon aria-hidden />
          </Button>
        ),
      )}
    </div>
  );
}

export function MailSublist({
  list,
  environmentId,
  view,
}: {
  list: Exclude<MailList, "queue">;
  environmentId: EnvironmentId;
  view: MailboxView;
}) {
  const leave = (origin: HTMLElement) => {
    switchListAndFocus(origin, returnToMailQueue, `[data-mail-list="${list}"]`);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      event.key === "Escape" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      leave(event.currentTarget);
    }
  };

  return (
    <div className="flex flex-col gap-0.5" onKeyDown={onKeyDown}>
      <div className="mb-1 flex items-center justify-between gap-2 pe-2">
        <Button
          variant="ghost-muted"
          size="compact"
          className="shrink-0"
          data-mail-list-back=""
          onClick={(event) => leave(event.currentTarget)}
        >
          <ArrowLeftIcon aria-hidden />
          <T context="mailbox">Mail</T>
        </Button>
        <span className="truncate text-xs font-medium text-sidebar-foreground">
          <ListLabel list={list} />
        </span>
      </div>
      {list === "delayed" ? (
        <DelayedRows environmentId={environmentId} view={view} />
      ) : (
        <AnsweredRows environmentId={environmentId} view={view} />
      )}
    </div>
  );
}

type MailRowsProps = { environmentId: EnvironmentId; view: MailboxView };

function DelayedRows({ environmentId, view }: MailRowsProps) {
  const gt = useGT();
  const openMailId = useOpenMailId();
  const canDelay = useCanDelayMail(environmentId);
  const mails = mailDelayed(view.mails);

  return (
    <ul aria-label={gt`Delayed mail`} onKeyDown={moveBetweenRows}>
      {mails.map((mail) => (
        <li key={mail.id}>
          <MailRow
            mail={mail}
            icon={mail.iconId === undefined ? null : view.icons[mail.iconId]}
            isOpen={mail.id === openMailId}
            time={<MailReturnTime until={mailRowTime(mail)} />}
            action={
              canDelay ? (
                <BringBackMailButton
                  mailRef={{ environmentId, mailId: mail.id }}
                  mailTitle={mail.title}
                  waitingReplyId={replyBringingMailBack(mail)?.id}
                  inList
                />
              ) : null
            }
          />
        </li>
      ))}
    </ul>
  );
}

function AnsweredRows({ environmentId, view }: MailRowsProps) {
  const gt = useGT();
  const openMailId = useOpenMailId();
  const closed = useClosedMails(environmentId, view, true);
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const loadMore = useStableCallback(() => {
    closed.loadNext();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the sentinel at the bottom of the closed list to load the next page on scroll
  useEffect(() => {
    if (sentinel === null || typeof IntersectionObserver === "undefined") return;
    const root = sentinel.closest('[data-slot="scroll-area-viewport"]');
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { root, rootMargin: "160px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loadMore, sentinel]);

  return (
    <>
      {closed.isLoadingFirst ? <LoadingRows /> : null}
      {!closed.isLoadingFirst && closed.mails.length === 0 && !closed.hasError ? (
        <p className="px-2 py-2 text-xs text-sidebar-muted-foreground">
          <T>No answered mail yet.</T>
        </p>
      ) : null}
      {closed.mails.length > 0 ? (
        <ul aria-label={gt`Answered mail`} onKeyDown={moveBetweenRows}>
          {closed.mails.map((mail) => (
            <li key={mail.id}>
              <MailRow
                mail={mail}
                icon={
                  mail.iconId === undefined
                    ? null
                    : (closed.icons[mail.iconId] ?? view.icons[mail.iconId])
                }
                isOpen={mail.id === openMailId}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {closed.isLoadingMore ? <LoadingRows /> : null}
      {closed.hasError ? (
        <Alert variant="error" size="compact" className="mt-1">
          <AlertDescription>
            <T>Answered mail couldn't be loaded.</T>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={closed.retry}>
              <T>Retry</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {closed.hasMore ? <div ref={setSentinel} aria-hidden className="h-px shrink-0" /> : null}
    </>
  );
}
