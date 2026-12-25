import { useAtomValue } from "@effect/atom-react";
import {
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
import { MonitorOffIcon, PauseIcon } from "lucide-react";
import { useState } from "react";

import { useQuietThreadShellSelector } from "../state/entities";
import { useEnvironmentQuery } from "../state/query";
import { threadBudgets, useBudgetMoment, useThreadBudgetView } from "../state/threadBudget";
import { Badge } from "./ui/badge";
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
  const budget = useQuietThreadShellSelector(threadRef, (shell) =>
    shell === null || shell.settledOverride === "settled" || budgetStopCause(shell.source) !== null
      ? null
      : (shell.source.budget ?? null),
  );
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
