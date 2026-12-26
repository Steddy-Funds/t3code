import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type MailboxView,
  mailQueue,
  mergeClosedMailPages,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, useContext, useEffect, useState } from "react";
import { create } from "zustand";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { mailboxEnvironment, type MailboxState } from "~/state/mailbox";

import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { LoadingRows, MailRow, moveBetweenRows, useOpenMailId } from "./MailQueue";
import { mailQueueRows } from "./bundle/mailBundle.logic";

const INITIAL_CURSORS: ReadonlyArray<string | undefined> = [undefined];

const useMailListMode = create<{
  readonly answered: boolean;
  readonly pagination: {
    readonly key: string | null;
    readonly cursors: ReadonlyArray<string | undefined>;
  };
}>(() => ({
  answered: false,
  pagination: { key: null, cursors: INITIAL_CURSORS },
}));

export const useShowingAnsweredMail = (): boolean => useMailListMode((state) => state.answered);

export const openAnsweredMail = () => {
  useMailListMode.setState((state) => (state.answered ? state : { ...state, answered: true }));
};

export const closeAnsweredMail = () => {
  useMailListMode.setState({
    answered: false,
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
  const showingAnswered = useShowingAnsweredMail();
  const ready = mailbox.state === "ready" ? mailbox : null;
  const closed = useClosedMails(
    ready?.environmentId ?? null,
    ready?.view ?? null,
    showingAnswered && ready !== null,
  );
  if (ready === null) return [];
  return showingAnswered
    ? closed.mails.map(({ id }) => id)
    : mailQueueRows(mailQueue(ready.view.mails)).map(({ leadMailId }) => leadMailId);
}

function focusInViewport(origin: HTMLElement, selector: string) {
  const viewport = origin.closest('[data-slot="scroll-area-viewport"]');
  if (viewport === null) return;
  requestAnimationFrame(() => viewport.querySelector<HTMLElement>(selector)?.focus());
}

export function AnsweredLine({ hasQueue, onOpen }: { hasQueue: boolean; onOpen: () => void }) {
  return (
    <div className={cn(hasQueue && "mt-1.5 border-t border-sidebar-border/60 pt-1.5")}>
      <Button
        variant="ghost-muted"
        size="compact"
        className="w-full justify-between"
        data-mail-answered-open=""
        onClick={(event) => {
          onOpen();
          focusInViewport(event.currentTarget, "[data-mail-answered-back]");
        }}
      >
        <T context="list of closed mails">Answered</T>
        <ChevronRightIcon aria-hidden />
      </Button>
    </div>
  );
}

export function AnsweredEmptyAction() {
  return (
    <Button variant="ghost-muted" size="compact" onClick={openAnsweredMail}>
      <T context="list of closed mails">Answered</T>
      <ChevronRightIcon aria-hidden />
    </Button>
  );
}

export function MailAnsweredList({
  environmentId,
  view,
  onBack,
}: {
  environmentId: EnvironmentId;
  view: MailboxView;
  onBack: () => void;
}) {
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

  const leave = (origin: HTMLElement) => {
    onBack();
    focusInViewport(origin, "[data-mail-answered-open]");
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
          data-mail-answered-back=""
          onClick={(event) => leave(event.currentTarget)}
        >
          <ArrowLeftIcon aria-hidden />
          <T context="mailbox">Mail</T>
        </Button>
        <span className="truncate text-xs font-medium text-sidebar-foreground">
          <T context="list of closed mails">Answered</T>
        </span>
      </div>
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
    </div>
  );
}
