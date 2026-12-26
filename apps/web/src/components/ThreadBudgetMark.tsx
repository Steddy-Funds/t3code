import { useAtomValue } from "@effect/atom-react";
import {
  budgetRowWords,
  budgetToWatch,
  nearWords,
  notCountedWords,
  threadBudgetStopped,
  whereItStopsWords,
} from "@t3tools/client-runtime/state/threadBudget";
import {
  stoppedWithLine,
  threadBudgetNoticeText,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import {
  type BudgetedThread,
  budgetStopCause,
} from "@t3tools/client-runtime/state/threadBudgetStop";
import type { ScopedThreadRef, ThreadBudget } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, MonitorOffIcon, PauseIcon, WalletIcon } from "lucide-react";
import { useState } from "react";

import { useQuietThreadShellSelector } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { threadBudgets, useBudgetMoment, useThreadBudgetView } from "../state/threadBudget";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export const threadBudgetMarkId = (
  { environmentId, threadId }: ScopedThreadRef,
  thread: BudgetedThread,
) =>
  thread.budget == null && budgetStopCause(thread) === null
    ? undefined
    : `thread-budget-mark-${environmentId}-${threadId}`;

export function ThreadBudgetRowMark({
  threadRef,
  thread,
  isSettled,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: BudgetedThread;
  readonly isSettled: boolean;
}) {
  const stop = budgetStopCause(thread);
  if (stop?.by === "above") return <StoppedAboveMark threadRef={threadRef} thread={thread} />;
  if (thread.budget == null || isSettled) return null;
  return (
    <LiveBudgetMark
      threadRef={threadRef}
      budget={thread.budget}
      isStopped={stop !== null}
      id={threadBudgetMarkId(threadRef, thread)}
    />
  );
}

export function ThreadBudgetTitleBadge({
  threadRef,
  onOpenDetails,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenDetails: () => void;
}) {
  const budget = useBudgetToWatch(threadRef);
  if (budget === null) return null;
  return (
    <LiveBudgetMark
      threadRef={threadRef}
      budget={budget}
      isStopped={false}
      onOpenDetails={onOpenDetails}
    />
  );
}

const useBudgetToWatch = (threadRef: ScopedThreadRef) =>
  useQuietThreadShellSelector(threadRef, (shell) => (shell === null ? null : budgetToWatch(shell)));

export function ThreadBudgetComposerRow({
  threadRef,
  onOpenDetails,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenDetails: () => void;
}) {
  const isShown = useAtomValue(threadBudgets.shownAtom(threadRef.environmentId));
  const budget = useBudgetToWatch(threadRef);
  if (!isShown || budget === null) return null;
  return (
    <LiveBudgetComposerRow threadRef={threadRef} budget={budget} onOpenDetails={onOpenDetails} />
  );
}

function LiveBudgetComposerRow({
  threadRef,
  budget,
  onOpenDetails,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly onOpenDetails: () => void;
}) {
  const m = useMessages();
  const { view, nowMs } = useThreadBudgetView(threadRef, budget);
  const momentOf = useBudgetMoment(nowMs);
  const words = budgetRowWords(view, momentOf, m);
  if (words === null || view.near === null) return null;
  return (
    <div className="flex rounded-(--control-radius) bg-background tabular-nums">
      <Button
        size="chip"
        variant="outline"
        className="w-full justify-start"
        aria-label={whereItStopsWords(view, view.near, momentOf, m)}
        onClick={onOpenDetails}
      >
        <WalletIcon aria-hidden className="text-warning-foreground" />
        <span className="text-warning-foreground">{words.left}</span>
        <span className="min-w-0 flex-1 truncate text-start text-muted-foreground">
          {words.about}
        </span>
        <ChevronRightIcon aria-hidden />
      </Button>
    </div>
  );
}

export function useStoppedAboveLine(threadRef: ScopedThreadRef, thread: BudgetedThread) {
  const m = useMessages();
  const owners = useAtomValue(threadBudgets.ownersAtom(threadRef.environmentId));
  const stopped = threadBudgetStopped(threadRef.environmentId, thread, owners);
  const above = stopped?.by === "above" ? stopped.thread : null;
  const title = useQuietThreadShellSelector(above, (shell) => shell?.title ?? null);
  return stoppedWithLine(title, above, m);
}

function StoppedAboveMark({
  threadRef,
  thread,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: BudgetedThread;
}) {
  const words = threadBudgetNoticeText(useStoppedAboveLine(threadRef, thread));
  return (
    <SharedTooltipTrigger
      render={
        <PauseIcon
          id={threadBudgetMarkId(threadRef, thread)}
          role="img"
          aria-label={words}
          className="size-3 shrink-0 text-warning-foreground"
        />
      }
      label={words}
    />
  );
}

function LiveBudgetMark({
  threadRef,
  budget,
  isStopped,
  id,
  onOpenDetails,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly isStopped: boolean;
  readonly id?: string | undefined;
  readonly onOpenDetails?: () => void;
}) {
  const m = useMessages();
  const isShown = useAtomValue(threadBudgets.shownAtom(threadRef.environmentId));
  const { view, nowMs } = useThreadBudgetView(threadRef, budget);
  const momentOf = useBudgetMoment(nowMs);
  const words = isStopped ? null : nearWords(view, m);
  if (!isShown || (words === null && !view.isPartial)) return null;
  return (
    <span id={id} className="inline-flex shrink-0 items-center gap-1.5 tabular-nums">
      {words === null || view.near === null ? null : (
        <SharedTooltipTrigger
          render={
            <Badge
              variant="warning"
              render={
                onOpenDetails === undefined ? undefined : (
                  <button type="button" onClick={onOpenDetails} />
                )
              }
            />
          }
          label={whereItStopsWords(view, view.near, momentOf, m)}
        >
          {words}
        </SharedTooltipTrigger>
      )}
      {view.isPartial ? <NotCountedMark threadRef={threadRef} /> : null}
    </span>
  );
}

function NotCountedMark({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const [isAsked, setIsAsked] = useState(false);
  const read = useEnvironmentQuery(
    isAsked ? threadBudgets.read({ environmentId, input: { threadId } }) : null,
  );
  const named = read.data === null ? [] : notCountedWords(read.data, m);
  const lines = named.length === 0 ? [gt`Part of its cost is not counted.`] : named;
  return (
    <SharedTooltipTrigger
      render={
        <MonitorOffIcon
          role="img"
          aria-label={lines.join(" ")}
          className="size-3.5 shrink-0 text-warning-foreground"
          onPointerEnter={() => setIsAsked(true)}
        />
      }
      label={
        <div className="flex max-w-64 flex-col gap-0.5">
          {lines.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </div>
      }
    />
  );
}
