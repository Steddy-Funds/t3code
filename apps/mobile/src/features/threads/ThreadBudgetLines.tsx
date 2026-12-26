import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatBudgetUsd,
  isAgentLate,
  moneyLeftWords,
  notCountedWords,
  readTypedUsd,
  spentAlreadyWords,
  stoppedWithWords,
  threadBudgetBreakdown,
  threadBudgetChange,
  type ThreadBudgetEdit,
  threadBudgetErrorWords,
  threadBudgetStopped,
  type ThreadBudgetView,
  threadBudgetView,
  timeLeftWords,
  usedWords,
} from "@t3tools/client-runtime/state/threadBudget";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isTopThread,
  stopsWithoutAmount,
} from "@t3tools/client-runtime/state/threadBudgetAmountOff";
import {
  type ScopedThreadRef,
  type ThreadBudget,
  type ThreadBudgetAgent,
  type ThreadBudgetRead,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { type ReactNode, use, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { ENVIRONMENT_REQUEST_INTERRUPTED, useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadBudgets, useServerNowMs, useThreadBudgetView } from "../../state/threadBudgets";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { ThreadBudgetPauseIcon } from "./ThreadBudgetMark";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { useThreadAbove } from "./useThreadAbove";

const VALUE_PLACE = "\uFFFC";
const HOUR_MS = 3_600_000;
const NO_SHELL = Atom.make<EnvironmentThreadShell | null>(null);

export type ThreadBudgetFold = "folded" | "open" | "all";

export function ThreadBudgetLines(props: {
  readonly thread: ScopedThreadRef;
  readonly budget: ThreadBudget;
  readonly isSettled: boolean;
  readonly isStoppedAbove: boolean;
  readonly fold: ThreadBudgetFold;
  readonly onFold: (fold: ThreadBudgetFold) => void;
  readonly agentsMaxHeight: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { thread, isSettled } = props;
  const view = useThreadBudgetView(thread, props.budget, { isSettled });
  const format = useMessageTimeFormatter();
  const mayChange = useAtomValue(threadBudgets.set.permissionAtom(thread.environmentId));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(thread.environmentId)?.connection.phase === "connected",
  );
  const { saving, editUsd, editDue, dueEdit } = useThreadBudgetEditing(thread);
  if (view === null) return null;

  const canChange = mayChange && connected && saving === null;
  const { money, due } = view;
  const dueTime = due === null ? "" : format(DateTime.formatIso(due.at));
  const [beforeLimit = "", afterLimit = ""] =
    money === null
      ? []
      : gt({
          context: "money used of a thread's budget",
        })`${{ used: usedWords(money) }} of ${{ limit: VALUE_PLACE }}`.split(VALUE_PLACE);
  const limit = money === null ? "" : formatBudgetUsd(money.limitUsd);
  return (
    <View className="px-1.5 pt-3">
      {props.isStoppedAbove ? <StoppedAboveLine thread={thread} /> : null}
      {due === null ? null : (
        <BudgetLine
          left={isSettled && due.leftMs <= 0 ? null : timeLeftWords(due.leftMs, m)}
          tone={!due.isNear ? "calm" : due.leftMs <= 0 ? "over" : "near"}
        >
          <Text className="text-sm text-foreground-secondary">
            {`${gt({ context: "label before a thread's due date" })`Due`} `}
          </Text>
          <BudgetValue
            text={dueTime}
            accessibilityLabel={gt`Due ${{ time: dueTime }}`}
            accessibilityHint={gt`Changes the due date.`}
            busy={saving === "due"}
            onPress={canChange ? editDue : null}
          />
        </BudgetLine>
      )}
      {money === null ? null : (
        <>
          <BudgetLine
            left={moneyLeftWords(money, m)}
            tone={!money.isNear ? "calm" : money.leftUsd < 0 ? "over" : "near"}
          >
            {beforeLimit === "" ? null : (
              <Text className="text-sm text-foreground-secondary tabular-nums">{beforeLimit}</Text>
            )}
            <BudgetValue
              text={limit}
              accessibilityLabel={`${beforeLimit}${limit}${afterLimit}`}
              accessibilityHint={gt`Changes the amount.`}
              busy={saving === "usd"}
              onPress={canChange ? () => editUsd() : null}
            />
            {afterLimit === "" ? null : (
              <Text className="text-sm text-foreground-secondary tabular-nums">{afterLimit}</Text>
            )}
          </BudgetLine>
          <BudgetBar view={view} />
        </>
      )}
      <ByAgent
        thread={thread}
        connected={connected}
        fold={props.fold}
        onFold={props.onFold}
        maxHeight={props.agentsMaxHeight}
      />
      {dueEdit}
    </View>
  );
}

function StoppedAboveLine({ thread }: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const navigation = useNavigation();
  const openRead = useOpenLinkedThreadRead();
  const { environmentId } = thread;
  const source = useAtomValue(
    environmentThreadShells.threadShellAtom(thread),
    (shell) => shell?.source ?? null,
  );
  const owners = useAtomValue(threadBudgets.ownersAtom(environmentId));
  const stopped = source === null ? null : threadBudgetStopped(environmentId, source, owners);
  const above = stopped?.by === "above" ? stopped.thread : null;
  const title = useAtomValue(
    above === null ? NO_SHELL : environmentThreadShells.threadShellAtom(above),
    (shell) => shell?.title ?? null,
  );
  const { machine, linked } = useThreadAbove(environmentId, above);
  const words = stoppedWithWords(title, m);
  const [before = "", after = ""] =
    title === null ? [] : stoppedWithWords(VALUE_PLACE, m).split(VALUE_PLACE);
  const open =
    above === null || machine === null
      ? null
      : () => {
          if (linked === null) navigation.dispatch(StackActions.replace("Thread", { ...above }));
          else openRead(above, linked, title, { replace: true });
        };
  return (
    <Pressable
      accessibilityRole={open === null ? "text" : "link"}
      accessibilityLabel={words}
      className="min-h-7 flex-row items-center gap-1.5 active:opacity-70"
      disabled={open === null}
      hitSlop={{ top: 8, bottom: 4 }}
      onPress={open ?? undefined}
    >
      <ThreadBudgetPauseIcon selected={false} />
      <Text className="shrink text-sm text-warning-foreground">
        {before}
        <Text className={cn("text-sm text-warning-foreground", open !== null && "underline")}>
          {title ?? words}
        </Text>
        {after}
      </Text>
    </Pressable>
  );
}

function BudgetLine(props: {
  readonly left: string | null;
  readonly tone: "calm" | "near" | "over";
  readonly children: ReactNode;
}) {
  return (
    <View className="flex-row flex-wrap items-center gap-x-3">
      <View className="shrink flex-row flex-wrap items-center">{props.children}</View>
      {props.left === null ? null : (
        <Text
          className={cn(
            "ml-auto text-sm tabular-nums",
            props.tone === "calm" ? "text-foreground-muted" : "text-warning-foreground",
            props.tone === "over" && "font-t3-semibold",
          )}
        >
          {props.left}
        </Text>
      )}
    </View>
  );
}

function BudgetValue(props: {
  readonly text: string;
  readonly accessibilityLabel: string;
  readonly accessibilityHint: string;
  readonly busy: boolean;
  readonly onPress: (() => void) | null;
}) {
  const { onPress } = props;
  return (
    <Pressable
      accessibilityRole={onPress === null && !props.busy ? "text" : "button"}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={onPress === null ? undefined : props.accessibilityHint}
      accessibilityState={{ busy: props.busy }}
      className={cn(
        "min-h-[44px] min-w-[44px] justify-center android:min-h-[48px]",
        onPress !== null && "active:opacity-60",
        props.busy && "opacity-50",
      )}
      disabled={onPress === null}
      hitSlop={{ left: 8, right: 8 }}
      onPress={onPress ?? undefined}
    >
      <Text
        className={cn(
          "text-sm font-t3-medium text-foreground tabular-nums",
          onPress !== null && "underline decoration-dotted",
        )}
      >
        {props.text}
      </Text>
    </Pressable>
  );
}

function BudgetBar({ view }: { readonly view: ThreadBudgetView }) {
  const { money } = view;
  if (money === null) return null;
  const end = Math.max(money.limitUsd, money.stopUsd ?? 0);
  const limitPercent = (money.limitUsd / end) * 100;
  const usedPercent = Math.min(100, (money.usedUsd / end) * 100);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="mb-1 h-1.5 overflow-hidden rounded-full bg-foreground/10"
    >
      <View
        className={cn(
          "absolute inset-y-0 left-0 rounded-full",
          money.isNear ? "bg-warning-foreground" : "bg-primary",
        )}
        style={{ width: `${usedPercent}%` }}
      />
      {limitPercent < 100 ? (
        <View
          className="absolute inset-y-0 right-0 border-l-2 border-screen bg-warning-foreground/20"
          style={{ left: `${limitPercent}%` }}
        />
      ) : null}
    </View>
  );
}

function ByAgent(props: {
  readonly thread: ScopedThreadRef;
  readonly connected: boolean;
  readonly fold: ThreadBudgetFold;
  readonly onFold: (fold: ThreadBudgetFold) => void;
  readonly maxHeight: number;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.thread;
  const hasOthers = useAtomValue(threadBudgets.hasOthersAtom(props.thread));
  const { data, error } = useEnvironmentQuery(
    hasOthers ? null : threadBudgets.read({ environmentId, input: { threadId } }),
  );
  const couldNotRead = data === null && (error !== null || !props.connected);
  if (!hasOthers && !couldNotRead) return data === null ? null : <NotCounted read={data} />;
  const isOpen = props.fold !== "folded";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        className="min-h-[44px] flex-row items-center gap-1.5 active:opacity-60 android:min-h-[48px]"
        onPress={() => props.onFold(isOpen ? "folded" : "open")}
      >
        <Text className="text-sm text-foreground-muted">
          {gt({ context: "what each agent under a thread cost" })`By agent`}
        </Text>
        <SymbolView
          name={isOpen ? "chevron.up" : "chevron.down"}
          size={11}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      </Pressable>
      {isOpen ? (
        <ScrollView
          contentInsetAdjustmentBehavior="never"
          nestedScrollEnabled
          style={{ maxHeight: props.maxHeight }}
        >
          <ByAgentRows
            thread={props.thread}
            connected={props.connected}
            showAll={props.fold === "all"}
            onShowAll={() => props.onFold("all")}
          />
        </ScrollView>
      ) : null}
    </>
  );
}

function NotCounted({ read }: { readonly read: ThreadBudgetRead }) {
  const m = useMessages();
  return notCountedWords(read, m).map((words) => (
    <Text key={words} className="py-1.5 text-xs text-foreground-muted">
      {words}
    </Text>
  ));
}

function ByAgentRows(props: {
  readonly thread: ScopedThreadRef;
  readonly connected: boolean;
  readonly showAll: boolean;
  readonly onShowAll: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, threadId } = props.thread;
  const query = useEnvironmentQuery(threadBudgets.read({ environmentId, input: { threadId } }));
  const nowMs = useServerNowMs(environmentId, { live: true, turnsAt: null });
  if (query.data === null) {
    return (
      <Text className="pb-2 text-sm text-foreground-muted">
        {query.error ?? (props.connected ? gt`Loading…` : m(ENVIRONMENT_REQUEST_INTERRUPTED))}
      </Text>
    );
  }
  const { ownUsd, agents, more, apps } = threadBudgetBreakdown(query.data, {
    nowMs,
    showAll: props.showAll,
  });
  return (
    <View className="pb-2">
      <CostRow
        label={gt({ context: "row for the thread's own cost, beside its agents" })`This thread`}
        cost={formatBudgetUsd(ownUsd, "down")}
      />
      {agents.map((agent) => (
        <AgentRow
          key={`${agent.environmentId}:${agent.threadId}`}
          agent={agent}
          isLate={isAgentLate(agent, nowMs)}
          nowMs={nowMs}
        />
      ))}
      {more === null ? null : (
        <CostRow
          label={gt({
            context: "agents folded away",
          })`${plural({ count: more.count }, { one: part`${{ count: more.count }} more`, other: part`${{ count: more.count }} more` })}`}
          cost={formatBudgetUsd(more.usedUsd, "down")}
          onPress={more.canOpen ? props.onShowAll : undefined}
        />
      )}
      {apps === null ? null : (
        <CostRow
          label={gt({
            context: "model calls made by the user's own apps",
          })`App calls`}
          detail={{ text: String(apps.calls), isLate: false }}
          cost={formatBudgetUsd(apps.usedUsd, "down")}
        />
      )}
      <NotCounted read={query.data} />
    </View>
  );
}

function AgentRow(props: {
  readonly agent: ThreadBudgetAgent;
  readonly isLate: boolean;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useMessageTimeFormatter();
  const { agent, isLate } = props;
  const detail =
    agent.dueAt === null || agent.isSettled
      ? undefined
      : {
          isLate,
          text: isLate
            ? timeLeftWords(DateTime.toEpochMillis(agent.dueAt) - props.nowMs, m)
            : gt({
                context: "when an agent's work is due",
              })`due ${{ time: format(DateTime.formatIso(agent.dueAt)) }}`,
        };
  return (
    <CostRow label={agent.title} detail={detail} cost={formatBudgetUsd(agent.usedUsd, "down")} />
  );
}

function CostRow(props: {
  readonly label: string;
  readonly detail?: { readonly text: string; readonly isLate: boolean } | undefined;
  readonly cost: string;
  readonly onPress?: (() => void) | undefined;
}) {
  const { detail } = props;
  const label = [props.label, detail?.text, props.cost].filter(Boolean).join(", ");
  const row = (
    <>
      <Text className="min-w-16 flex-1 text-sm text-foreground-secondary" numberOfLines={1}>
        {props.label}
      </Text>
      {detail === undefined ? null : (
        <Text
          className={cn(
            "shrink text-right text-sm tabular-nums",
            detail.isLate ? "text-warning-foreground" : "text-foreground-muted",
          )}
        >
          {detail.text}
        </Text>
      )}
      <Text
        className="min-w-14 shrink-0 text-right text-sm text-foreground-secondary tabular-nums"
        numberOfLines={1}
      >
        {props.cost}
      </Text>
    </>
  );
  return props.onPress === undefined ? (
    <View
      accessible
      accessibilityLabel={label}
      className="min-h-[30px] flex-row items-center gap-2 py-1"
    >
      {row}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      className="min-h-[44px] flex-row items-center gap-2 active:opacity-60 android:min-h-[48px]"
      onPress={props.onPress}
    >
      {row}
    </Pressable>
  );
}

const changesInFlight = new Map<string, string>();

function useThreadBudgetEditing(thread: ScopedThreadRef) {
  const gt = useGT();
  const m = useMessages();
  const registry = use(RegistryContext);
  const setBudget = useAtomCommand(threadBudgets.set, { reportFailure: false });
  const clearBudget = useAtomCommand(threadBudgets.clear, { reportFailure: false });
  const [saving, setSaving] = useState<"usd" | "due" | null>(null);
  const [dueEditing, setDueEditing] = useState<{
    readonly from: Date;
    readonly openedWith: DateTime.Utc | undefined;
  } | null>(null);
  const { environmentId, threadId } = thread;

  const readBudget = () =>
    registry.get(environmentThreadShells.threadShellAtom(thread))?.source.budget ?? null;

  const readView = () => {
    const budget = readBudget();
    return budget === null
      ? null
      : threadBudgetView(
          budget,
          registry.get(threadBudgets.amountsAtom(thread)),
          toServerClock(environmentId, Date.now()),
        );
  };

  const isSetAgain = (usd: number) => {
    const budget = readBudget();
    return budget?.usd === usd && budget.wentOnTo.usd !== undefined;
  };

  const readOverPercent = () =>
    registry.get(environmentServerConfigsAtom).get(environmentId)?.settings.budgets.overPercent ??
    0;

  const save = async (edit: ThreadBudgetEdit) => {
    const change = threadBudgetChange(threadId, readBudget() ?? { usd: null, dueAt: null }, edit);
    if (change.type === "none") return;
    const threadKey = scopedThreadKey(thread);
    const sending = JSON.stringify(change);
    if (changesInFlight.get(threadKey) === sending) return;
    changesInFlight.set(threadKey, sending);
    setSaving("usd" in edit ? "usd" : "due");
    const result =
      change.type === "clear"
        ? await clearBudget({ environmentId, input: change.input })
        : await setBudget({ environmentId, input: change.input });
    if (changesInFlight.get(threadKey) === sending) changesInFlight.delete(threadKey);
    setSaving(null);
    if (result._tag !== "Failure") return;
    Dialog.alert(
      gt`Could not change the budget`,
      isAtomCommandInterrupted(result)
        ? m(ENVIRONMENT_REQUEST_INTERRUPTED)
        : (threadBudgetErrorWords(squashAtomCommandFailure(result), m) ??
            atomCommandFailureMessage(result, m)),
    );
  };

  const saveUsd = (usd: number, typed: string, openedWith: string) => {
    const view = readView();
    const spent =
      view === null || (view.money?.limitUsd === usd && !isSetAgain(usd))
        ? null
        : spentAlreadyWords(view, usd, { overPercent: readOverPercent() }, m);
    if (spent === null) {
      void save({ usd });
      return;
    }
    Dialog.confirm({
      title: formatBudgetUsd(usd),
      message: spent,
      confirmText: gt({ context: "verb, confirm button" })`Save`,
      onConfirm: () => void save({ usd }),
      onCancel: () => editUsd({ typed, openedWith }),
    });
  };

  const takeUsdOff = () => {
    const shell = registry.get(environmentThreadShells.threadShellAtom(thread));
    const budget = shell?.source.budget;
    const stops =
      shell != null &&
      budget != null &&
      stopsWithoutAmount(budget, {
        overPercent: readOverPercent(),
        isTopThread: isTopThread(shell.source),
        nowMs: toServerClock(environmentId, Date.now()),
      });
    if (!stops) {
      void save({ usd: null });
      return;
    }
    Dialog.confirm({
      title: gt`Take the amount off?`,
      message: gt`It is past due. Without an amount the thread stops.`,
      confirmText: gt({ context: "verb, confirm button" })`Take off`,
      onConfirm: () => void save({ usd: null }),
    });
  };

  const editUsd = (again?: { readonly typed: string; readonly openedWith: string }) => {
    const view = readView();
    if (view === null) return;
    const openedWith =
      again?.openedWith ?? (view.money === null ? "" : String(view.money.limitUsd));
    const isAgain = again !== undefined && readTypedUsd(again.typed).type === "unreadable";
    Dialog.prompt({
      title: gt({ context: "title, how much a thread may spend" })`Amount in dollars`,
      message: isAgain
        ? gt`That isn't an amount. Leave it empty to take the amount off.`
        : gt`${{ used: usedWords(view) }} spent. Leave it empty to take the amount off.`,
      initialValue: again?.typed ?? openedWith,
      keyboardType: "decimal-pad",
      confirmText: gt({ context: "verb, confirm button" })`Save`,
      onConfirm: (text) => {
        const read = readTypedUsd(text);
        if (text === openedWith && !(read.type === "usd" && isSetAgain(read.usd))) return;
        if (read.type === "unreadable") editUsd({ typed: text, openedWith });
        else if (read.type === "empty") takeUsdOff();
        else saveUsd(read.usd, text, openedWith);
      },
    });
  };

  const editDue = () => {
    const nowMs = Date.now();
    const openedWith = readView()?.due?.at;
    const fromMs = openedWith === undefined ? 0 : DateTime.toEpochMillis(openedWith);
    setDueEditing({ from: new Date(fromMs > nowMs ? fromMs : nowMs + HOUR_MS), openedWith });
  };

  const saveDue = (iso: string) => {
    const picked = DateTime.makeUnsafe(iso);
    const openedWith = dueEditing?.openedWith;
    if (openedWith !== undefined && minuteOf(openedWith) === minuteOf(picked)) return;
    if (DateTime.toEpochMillis(picked) <= toServerClock(environmentId, Date.now())) {
      Dialog.alert(
        gt({ context: "title, when a thread is due" })`Due date`,
        gt`Choose a date and time in the future.`,
      );
      return;
    }
    void save({ dueAt: picked });
  };

  const dueEdit =
    dueEditing === null ? null : (
      <CustomSnoozeSheet
        purpose="due"
        initialDate={dueEditing.from}
        onClose={() => setDueEditing(null)}
        onSnooze={saveDue}
        onClear={() => void save({ dueAt: null })}
      />
    );
  return { saving, editUsd, editDue, dueEdit };
}

const minuteOf = (at: DateTime.Utc) => Math.floor(DateTime.toEpochMillis(at) / 60_000);
