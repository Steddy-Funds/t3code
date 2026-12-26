import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatBudgetUsd,
  isAgentLate,
  isThreadBudgetError,
  moneyLeftWords,
  notCountedWords,
  readTypedUsd,
  spentAlreadyWords,
  stopReason,
  stopReasonWords,
  threadBudgetBreakdown,
  threadBudgetChange,
  type ThreadBudgetDue,
  type ThreadBudgetEdit,
  threadBudgetErrorWords,
  type ThreadBudgetMoney,
  type ThreadBudgetView,
  timeLeftWords,
  usedWords,
} from "@t3tools/client-runtime/state/threadBudget";
import {
  isTopThread,
  stopsWithoutAmount,
} from "@t3tools/client-runtime/state/threadBudgetAmountOff";
import {
  type BudgetedThread,
  budgetStopCause,
} from "@t3tools/client-runtime/state/threadBudgetStop";
import {
  dueAfterAboveLine,
  type ThreadBudgetNoticeLine,
} from "@t3tools/client-runtime/state/threadBudgetNotice";
import { dueAsTyped, readTypedDue } from "@t3tools/client-runtime/state/threadBudgetDue";
import type { ScopedThreadRef, ThreadBudget, ThreadBudgetRead } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { ChevronDownIcon, PauseIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useQuietThreadShellSelector } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadBudgets, useBudgetMoment, useThreadBudgetView } from "../../state/threadBudget";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { formatShortTimestamp } from "../../timestampFormat";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useStoppedAboveLine } from "../ThreadBudgetMark";
import { InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const NO_THREAD: BudgetedThread = {};
const NOT_SHOWN = Atom.make(false);

export function ThreadDetailsBudget({
  threadRef,
  showAgents,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly showAgents: boolean;
}) {
  const gt = useGT();
  const isShown = useAtomValue(threadBudgets.shownAtom(threadRef.environmentId));
  const budget = useQuietThreadShellSelector(threadRef, (shell) => shell?.source.budget ?? null);
  const isStoppedAbove = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell !== null && budgetStopCause(shell.source)?.by === "above",
  );
  if (!isShown || (budget === null && !isStoppedAbove)) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-budget-heading"
      title={gt({ context: "a thread's due date and money" })`Budget`}
      showHeading={false}
    >
      {budget === null ? (
        <div className="px-2.5 text-xs">
          <StoppedAboveLine threadRef={threadRef} />
        </div>
      ) : (
        <BudgetLines
          key={threadKey(threadRef)}
          threadRef={threadRef}
          budget={budget}
          showAgents={showAgents}
        />
      )}
    </ThreadDetailsSection>
  );
}

function BudgetLines({
  threadRef,
  budget,
  showAgents,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly showAgents: boolean;
}) {
  const m = useMessages();
  const { environmentId } = threadRef;
  const isSettled = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell?.settledOverride === "settled",
  );
  const { view, nowMs } = useThreadBudgetView(threadRef, budget, { isSettled });
  const stoppedBy = useQuietThreadShellSelector(
    threadRef,
    (shell) => (shell === null ? null : budgetStopCause(shell.source))?.by ?? null,
  );
  const [isOpen, setIsOpen] = useState(false);
  const hasOthers = useAtomValue(showAgents ? threadBudgets.hasOthersAtom(threadRef) : NOT_SHOWN);
  const read = useEnvironmentQuery(
    (showAgents && (isOpen || !hasOthers)) || view.isPartial
      ? threadBudgets.read({ environmentId, input: { threadId: threadRef.threadId } })
      : null,
  );
  const couldNotRead = read.data === null && read.error !== null;
  const reason = stoppedBy === "own" ? stopReason(budget) : null;
  const stopped =
    reason === null ? null : (
      <span className="inline-flex items-center gap-1 text-warning-foreground">
        <PauseIcon aria-hidden className="size-3" />
        {stopReasonWords(reason, m)}
      </span>
    );
  const notCounted = read.data === null ? [] : notCountedWords(read.data, m);
  const used = <UsedAmount words={usedWords(view.money ?? view)} notCounted={notCounted} />;
  return (
    <div className="flex flex-col gap-1 px-2.5 text-xs text-muted-foreground tabular-nums">
      {stoppedBy === "above" ? <StoppedAboveLine threadRef={threadRef} /> : null}
      {view.due === null ? null : (
        <DueRow
          threadRef={threadRef}
          budget={budget}
          due={view.due}
          nowMs={nowMs}
          end={
            reason === "pastDue" ? (
              stopped
            ) : isSettled && view.due.leftMs <= 0 ? null : (
              <span className={cn(view.due.isNear && "text-warning-foreground")}>
                {timeLeftWords(view.due.leftMs, m)}
              </span>
            )
          }
        />
      )}
      {view.money === null ? (
        <div className="flex min-h-6 items-center">
          <T context="money a thread has spent">
            <span>
              <Var>{used}</Var> spent
            </span>
          </T>
        </div>
      ) : (
        <MoneyRow
          threadRef={threadRef}
          budget={budget}
          view={view}
          money={view.money}
          nowMs={nowMs}
          used={used}
          end={
            reason === "outOfBudget" ? (
              stopped
            ) : (
              <span className={cn(view.money.isNear && "text-warning-foreground")}>
                {moneyLeftWords(view.money, m)}
              </span>
            )
          }
        />
      )}
      {hasOthers || (showAgents && couldNotRead) ? (
        <Collapsible open={isOpen} onOpenChange={setIsOpen}>
          <CollapsibleTrigger className="group/by-agent flex min-h-6 items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <T context="what each agent under a thread cost">By agent</T>
            <ChevronDownIcon
              aria-hidden
              className="size-3.5 -rotate-90 transition-transform group-aria-expanded/by-agent:rotate-0 motion-reduce:transition-none"
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            {read.data !== null ? (
              <ByAgent read={read.data} notCounted={notCounted} nowMs={nowMs} />
            ) : read.error !== null ? (
              <p className="py-1">{read.error}</p>
            ) : (
              <div className="flex flex-col gap-2.5 py-1.5" aria-busy>
                <Skeleton className="h-3 w-4/5" />
                <Skeleton className="h-3 w-3/5" />
              </div>
            )}
          </CollapsiblePanel>
        </Collapsible>
      ) : showAgents ? (
        <NotCountedLines lines={notCounted} />
      ) : null}
    </div>
  );
}

function StoppedAboveLine({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const thread = useQuietThreadShellSelector(threadRef, (shell) => shell?.source ?? NO_THREAD);
  const line = useStoppedAboveLine(threadRef, thread);
  return (
    <p className="flex min-h-6 items-start gap-1.5 py-1 text-pretty text-warning-foreground">
      <PauseIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      <span className="min-w-0 wrap-anywhere">
        <LineWithThread line={line} />
      </span>
    </p>
  );
}

function LineWithThread({
  line: { before, link, after },
}: {
  readonly line: ThreadBudgetNoticeLine;
}) {
  return (
    <>
      {before}
      {link === null ? null : (
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(link.thread)}
          dir={textDirection(link.title)}
          className="rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {link.title}
        </Link>
      )}
      {after}
    </>
  );
}

function UsedAmount({
  words,
  notCounted,
}: {
  readonly words: string;
  readonly notCounted: ReadonlyArray<string>;
}) {
  if (notCounted.length === 0) return <span className="text-foreground">{words}</span>;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="rounded-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        {words}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex max-w-64 flex-col gap-0.5">
          {notCounted.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

interface TypedEdit {
  readonly edit: ThreadBudgetEdit | null;
  readonly note: string;
  readonly tone?: "warning" | "error";
}

function useBudgetEdit({
  threadRef,
  budget,
  typed,
  read,
  isChangeWhenRetyped = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly typed: string;
  readonly isChangeWhenRetyped?: boolean;
  readonly read: (text: string, now: Date) => TypedEdit;
}) {
  const gt = useGT();
  const m = useMessages();
  const set = useAtomCommand(threadBudgets.set, { reportFailure: false });
  const clear = useAtomCommand(threadBudgets.clear, { reportFailure: false });
  const canEdit = useAtomValue(threadBudgets.set.permissionAtom(threadRef.environmentId));
  const [text, setText] = useState<string | null>(null);
  const [openedWith, setOpenedWith] = useState("");
  const [hasTyped, setHasTyped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDueAfterAbove, setIsDueAfterAbove] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [returnsFocus, setReturnsFocus] = useState(false);

  const isUnchanged = text === openedWith && !(hasTyped && isChangeWhenRetyped);

  const close = ({ focusValue }: { readonly focusValue: boolean }) => {
    setReturnsFocus(focusValue);
    setText(null);
    setError(null);
  };
  const save = async () => {
    if (text === null || isSaving) return;
    if (isUnchanged) return close({ focusValue: true });
    const { edit } = read(text, new Date());
    if (edit === null) return;
    const change = threadBudgetChange(threadRef.threadId, budget, edit);
    if (change.type === "none") return close({ focusValue: true });
    setIsSaving(true);
    setError(null);
    const { environmentId } = threadRef;
    const result =
      change.type === "clear"
        ? await clear({ environmentId, input: change.input })
        : await set({ environmentId, input: change.input });
    setIsSaving(false);
    if (result._tag === "Success") return close({ focusValue: true });
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setIsDueAfterAbove(isThreadBudgetError(failure) && failure.reason === "dueAfterManager");
    setError(
      threadBudgetErrorWords(failure, m) ??
        (failure instanceof Error ? failure.message : gt`Not saved. Try again.`),
    );
  };
  return {
    canEdit,
    text,
    error,
    isDueAfterAbove: error !== null && isDueAfterAbove,
    isSaving,
    returnsFocus,
    open: () => {
      setOpenedWith(typed);
      setText(typed);
      setHasTyped(false);
    },
    type: (next: string) => {
      setText(next);
      setHasTyped(true);
      setError(null);
    },
    leave: () => {
      if (isUnchanged) close({ focusValue: false });
    },
    cancel: () => close({ focusValue: true }),
    save,
    isUnchanged,
  };
}

type BudgetEdit = ReturnType<typeof useBudgetEdit>;

function EditableValue({
  edit,
  label,
  noteId,
  isInvalid,
  isWide = false,
  inputMode,
  children,
}: {
  readonly edit: BudgetEdit;
  readonly label: string;
  readonly noteId: string;
  readonly isInvalid: boolean;
  readonly isWide?: boolean;
  readonly inputMode?: "decimal";
  readonly children: string;
}) {
  const gt = useGT();
  if (edit.text === null) {
    return edit.canEdit ? (
      <InlineButton
        tone="editable"
        autoFocus={edit.returnsFocus}
        aria-label={gt`${{ label }} ${{ value: children }}. Change it.`}
        onClick={edit.open}
      >
        {children}
      </InlineButton>
    ) : (
      <span className="text-foreground">{children}</span>
    );
  }
  return (
    <span
      className={cn("inline-flex", isWide ? "w-26 max-w-36 grow" : "shrink-0")}
      style={isWide ? undefined : { width: `calc(${Math.max(3, edit.text.length)}ch + 1.5rem)` }}
    >
      <Input
        autoFocus
        size="compact"
        aria-label={label}
        aria-describedby={noteId}
        aria-invalid={isInvalid || undefined}
        aria-busy={edit.isSaving || undefined}
        readOnly={edit.isSaving}
        inputMode={inputMode}
        autoComplete="off"
        enterKeyHint="done"
        value={edit.text}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => edit.type(event.currentTarget.value)}
        onBlur={edit.leave}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Enter") void edit.save();
          else edit.cancel();
        }}
      />
    </span>
  );
}

function EditNote({
  id,
  edit,
  typed,
  refusal = null,
}: {
  readonly id: string;
  readonly edit: BudgetEdit;
  readonly typed: TypedEdit | null;
  readonly refusal?: ReactNode;
}) {
  if (edit.text === null) return null;
  const tone = edit.error === null ? typed?.tone : "error";
  return (
    <p
      id={id}
      role="status"
      className={cn(
        "min-h-4 text-pretty",
        tone === "warning" && "text-warning-foreground",
        tone === "error" && "text-destructive-foreground",
      )}
    >
      {edit.error === null ? typed?.note : (refusal ?? edit.error)}
    </p>
  );
}

interface EditableRowProps {
  readonly threadRef: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly nowMs: number;
  readonly end: ReactNode;
}

function DueRow({
  threadRef,
  budget,
  due,
  nowMs,
  end,
}: EditableRowProps & { readonly due: ThreadBudgetDue }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const noteId = useId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const momentOf = useBudgetMoment(nowMs);
  const read = (text: string, now: Date): TypedEdit => {
    const typed = readTypedDue(text, now, locale);
    switch (typed.type) {
      case "empty":
        return {
          edit: { dueAt: null },
          note:
            budget.usd === null
              ? gt`Enter takes the budget off.`
              : gt`Enter takes the due date off.`,
        };
      case "unreadable":
        return {
          edit: null,
          note: gt`Type a time, such as 8pm, tomorrow 9:00 or 3 hours.`,
          tone: "error",
        };
      case "past":
        return { edit: null, note: gt`That time has passed.`, tone: "error" };
      case "at": {
        const at = DateTime.fromDateUnsafe(typed.at);
        return {
          edit: { dueAt: at },
          note: gt`Due ${{ time: momentOf(DateTime.formatIso(at)) }}. Enter saves.`,
        };
      }
    }
  };
  const edit = useBudgetEdit({
    threadRef,
    budget,
    typed: dueAsTyped(DateTime.toDateUtc(due.at), new Date(nowMs), {
      shownTime: formatShortTimestamp(DateTime.formatIso(due.at), timestampFormat),
      locale,
    }),
    read,
  });
  const typed = edit.text === null || edit.isUnchanged ? null : read(edit.text, new Date(nowMs));
  const { environmentId, threadId } = threadRef;
  const above =
    useEnvironmentQuery(
      edit.isDueAfterAbove ? threadBudgets.read({ environmentId, input: { threadId } }) : null,
    ).data?.nearestAbove ?? null;
  const aboveRef = above === null ? null : scopeThreadRef(above.environmentId, above.threadId);
  const canOpenAbove = useQuietThreadShellSelector(aboveRef, (shell) => shell !== null);
  const typedDueAt = typed?.edit && "dueAt" in typed.edit ? typed.edit.dueAt : null;
  const refusal =
    above === null ||
    above.dueAt === null ||
    typedDueAt === null ||
    DateTime.toEpochMillis(typedDueAt) <= DateTime.toEpochMillis(above.dueAt)
      ? null
      : dueAfterAboveLine(
          above.title,
          canOpenAbove ? aboveRef : null,
          momentOf(DateTime.formatIso(above.dueAt)),
          m,
        );
  const label = gt({ context: "label before a thread's due date" })`Due`;
  return (
    <div className="flex flex-col">
      <div className="flex min-h-6 flex-wrap items-center gap-x-2">
        <span className="flex min-h-6 flex-auto items-center gap-1 whitespace-nowrap">
          <T context="a thread's due date, then the date itself">
            Due{" "}
            <Var>
              <EditableValue
                edit={edit}
                label={label}
                noteId={noteId}
                isInvalid={edit.error !== null || typed?.tone === "error"}
                isWide
              >
                {momentOf(DateTime.formatIso(due.at))}
              </EditableValue>
            </Var>
          </T>
        </span>
        <span className="ms-auto shrink-0">{end}</span>
      </div>
      <EditNote
        id={noteId}
        edit={edit}
        typed={typed}
        refusal={refusal === null ? null : <LineWithThread line={refusal} />}
      />
    </div>
  );
}

function MoneyRow({
  threadRef,
  budget,
  view,
  money,
  used,
  nowMs,
  end,
}: EditableRowProps & {
  readonly view: ThreadBudgetView;
  readonly money: ThreadBudgetMoney;
  readonly used: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const noteId = useId();
  const overPercent = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
    (config) => config?.settings.budgets.overPercent ?? 0,
  );
  const isTop = useQuietThreadShellSelector(
    threadRef,
    (shell) => shell !== null && isTopThread(shell.source),
  );
  const read = (text: string): TypedEdit => {
    const typed = readTypedUsd(text);
    switch (typed.type) {
      case "empty":
        return budget.dueAt === null
          ? { edit: { usd: null }, note: gt`Enter takes the budget off.` }
          : stopsWithoutAmount(budget, { overPercent, isTopThread: isTop, nowMs })
            ? {
                edit: { usd: null },
                note: gt`It is past due. Enter takes the amount off and stops the thread.`,
                tone: "warning",
              }
            : { edit: { usd: null }, note: gt`Enter takes the amount off.` };
      case "unreadable":
        return { edit: null, note: gt`Type an amount, such as 900.`, tone: "error" };
      case "usd": {
        const spent = spentAlreadyWords(view, typed.usd, { overPercent }, m);
        return spent === null
          ? {
              edit: { usd: typed.usd },
              note: gt`${{ amount: formatBudgetUsd(typed.usd) }}. Enter saves.`,
            }
          : {
              edit: { usd: typed.usd },
              note: gt`${{ warning: spent }} Enter saves.`,
              tone: "warning",
            };
      }
    }
  };
  const limit = formatBudgetUsd(money.limitUsd);
  const edit = useBudgetEdit({
    threadRef,
    budget,
    typed: limit,
    read,
    isChangeWhenRetyped: budget.wentOnTo.usd !== undefined,
  });
  const typed = edit.text === null || edit.isUnchanged ? null : read(edit.text);
  return (
    <div className="flex flex-col">
      <div className="flex min-h-6 flex-wrap items-center gap-x-2">
        <span className="flex min-h-6 shrink-0 items-center gap-1 whitespace-nowrap">
          <T context="money spent, of the amount a thread may spend">
            <Var>{used}</Var> of{" "}
            <Var>
              <EditableValue
                edit={edit}
                label={gt({ context: "the amount a thread may spend" })`Budget`}
                noteId={noteId}
                isInvalid={edit.error !== null || typed?.tone === "error"}
                inputMode="decimal"
              >
                {limit}
              </EditableValue>
            </Var>
          </T>
        </span>
        <BudgetBar money={money} />
        <span className="ms-auto shrink-0">{end}</span>
      </div>
      <EditNote id={noteId} edit={edit} typed={typed} />
    </div>
  );
}

function BudgetBar({ money }: { readonly money: ThreadBudgetMoney }) {
  const end = Math.max(money.limitUsd, money.stopUsd ?? 0);
  const limitPercent = (money.limitUsd / end) * 100;
  const usedPercent = Math.min(100, (money.usedUsd / end) * 100);
  return (
    <span
      aria-hidden
      className="relative h-1.5 min-w-6 flex-1 overflow-hidden rounded-xs bg-muted-foreground/20 forced-colors:outline"
    >
      {usedPercent > 0 ? (
        <span
          className={cn(
            "absolute inset-y-0 start-0 forced-colors:bg-[Highlight]",
            money.isNear ? "bg-warning" : "bg-muted-foreground",
          )}
          style={{ width: `max(${usedPercent}%, 2px)` }}
        />
      ) : null}
      {limitPercent < 100 ? (
        <span
          data-budget-over
          className="absolute inset-y-0 end-0 border-s-2 border-popover"
          style={{
            width: `${100 - limitPercent}%`,
            backgroundImage:
              "repeating-linear-gradient(135deg, var(--popover) 0 2px, transparent 2px 4px)",
          }}
        />
      ) : null}
    </span>
  );
}

function ByAgent({
  read,
  notCounted,
  nowMs,
}: {
  readonly read: ThreadBudgetRead;
  readonly notCounted: ReadonlyArray<string>;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const momentOf = useBudgetMoment(nowMs, { isShort: true });
  const [showAll, setShowAll] = useState(false);
  const { ownUsd, agents, more, apps } = threadBudgetBreakdown(read, { nowMs, showAll });
  const moreWords =
    more === null
      ? ""
      : gt({
          context: "agents folded away",
        })`${plural({ count: more.count }, { one: part`${{ count: more.count }} more`, other: part`${{ count: more.count }} more` })}`;
  return (
    <>
      <ul className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 pt-0.5 text-foreground">
        <AgentRow title={gt`This thread`} usedUsd={ownUsd} />
        {agents.map((agent) => (
          <AgentRow
            key={`${agent.environmentId}:${agent.threadId}`}
            title={agent.title}
            usedUsd={agent.usedUsd}
            detail={
              agent.dueAt === null || agent.isSettled ? null : isAgentLate(agent, nowMs) ? (
                <span className="text-warning-foreground">
                  {timeLeftWords(DateTime.toEpochMillis(agent.dueAt) - nowMs, m)}
                </span>
              ) : (
                gt({
                  context: "when an agent's work is due",
                })`due ${{ time: momentOf(DateTime.formatIso(agent.dueAt)) }}`
              )
            }
          />
        ))}
        {more === null ? null : (
          <AgentRow
            title={
              more.canOpen ? (
                <InlineButton onClick={() => setShowAll(true)}>
                  {moreWords}
                  <ChevronDownIcon aria-hidden className="size-3.5 text-muted-foreground" />
                </InlineButton>
              ) : (
                moreWords
              )
            }
            usedUsd={more.usedUsd}
          />
        )}
        {apps === null ? null : (
          <AgentRow
            title={gt({ context: "model calls made by the user's own apps" })`App calls`}
            usedUsd={apps.usedUsd}
          />
        )}
      </ul>
      <NotCountedLines lines={notCounted} />
    </>
  );
}

const NotCountedLines = ({ lines }: { readonly lines: ReadonlyArray<string> }) =>
  lines.map((line) => (
    <p key={line} className="py-0.5 text-pretty">
      {line}
    </p>
  ));

function AgentRow({
  title,
  usedUsd,
  detail = null,
}: {
  readonly title: ReactNode;
  readonly usedUsd: number;
  readonly detail?: ReactNode;
}) {
  return (
    <li className="col-span-3 grid min-h-6 grid-cols-subgrid items-center">
      <span className="truncate">{title}</span>
      <span className="text-end whitespace-nowrap text-muted-foreground">{detail}</span>
      <span className="text-end">{formatBudgetUsd(usedUsd, "down")}</span>
    </li>
  );
}
