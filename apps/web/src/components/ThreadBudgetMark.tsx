import { useAtomValue } from "@effect/atom-react";
import {
  nearWords,
  notCountedWords,
  stopReason,
  stopReasonWords,
  stoppedWithWords,
  threadBudgetStopped,
  whereItStopsWords,
} from "@t3tools/client-runtime/state/threadBudget";
import {
  type BudgetedThread,
  budgetStopCause,
} from "@t3tools/client-runtime/state/threadBudgetStop";
import type { ScopedThreadRef, ThreadBudget } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { MonitorOffIcon, PauseIcon } from "lucide-react";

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
  const m = useMessages();
  const budget = useQuietThreadShellSelector(threadRef, (shell) =>
    shell === null || shell.settledOverride === "settled" ? null : (shell.source.budget ?? null),
  );
  const stoppedBy = useQuietThreadShellSelector(
    threadRef,
    (shell) => (shell === null ? null : budgetStopCause(shell.source))?.by ?? null,
  );
  if (budget === null || stoppedBy === "above") return null;
  if (stoppedBy === null) {
    return (
      <LiveBudgetMark
        threadRef={threadRef}
        budget={budget}
        isStopped={false}
        onOpenDetails={onOpenDetails}
      />
    );
  }
  return (
    <Badge variant="warning" render={<button type="button" onClick={onOpenDetails} />}>
      <PauseIcon aria-hidden />
      {stopReasonWords(stopReason(budget), m)}
    </Badge>
  );
}

export function useStoppedAboveWords(threadRef: ScopedThreadRef, thread: BudgetedThread) {
  const m = useMessages();
  const owners = useAtomValue(threadBudgets.ownersAtom(threadRef.environmentId));
  const stopped = threadBudgetStopped(threadRef.environmentId, thread, owners);
  const title = useQuietThreadShellSelector(
    stopped?.by === "above" ? stopped.thread : null,
    (shell) => shell?.title ?? null,
  );
  return stoppedWithWords(title, m);
}

function StoppedAboveMark({
  threadRef,
  thread,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly thread: BudgetedThread;
}) {
  const words = useStoppedAboveWords(threadRef, thread);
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
  const { view, nowMs } = useThreadBudgetView(threadRef, budget);
  const momentOf = useBudgetMoment(nowMs);
  const words = isStopped ? null : nearWords(view, m);
  if (words === null && !view.isPartial) return null;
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
  const read = useEnvironmentQuery(threadBudgets.read({ environmentId, input: { threadId } }));
  const named = read.data === null ? [] : notCountedWords(read.data, m);
  const lines = named.length === 0 ? [gt`Part of its cost is not counted.`] : named;
  return (
    <SharedTooltipTrigger
      render={
        <MonitorOffIcon
          role="img"
          aria-label={lines.join(" ")}
          className="size-3.5 shrink-0 text-warning-foreground"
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
