import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatBudgetUsd,
  moneyLeftWords,
  readTypedUsd,
  spentAlreadyWords,
  stoppedWithWords,
  threadBudgetChange,
  type ThreadBudgetEdit,
  threadBudgetErrorWords,
  threadBudgetStopped,
  threadBudgetView,
  timeLeftWords,
  usedWords,
} from "@t3tools/client-runtime/state/threadBudget";
import {
  isTopThread,
  stopsWithoutAmount,
} from "@t3tools/client-runtime/state/threadBudgetAmountOff";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadBudgets, useThreadBudgetView } from "../../state/threadBudgets.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { alert, chooseOption, confirm, pickDate, prompt } from "../../ui/uikit.ts";
import { openThreadLink } from "./MessageMarkdown.tsx";

const HOUR_MS = 3_600_000;
const NO_SHELL = Atom.make<EnvironmentThreadShell | null>(null);

export function useThreadBudgetMenu(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
) {
  const m = useMessages();
  const isSettled = shell?.settledOverride === "settled";
  const thread = shell === null ? null : { environmentId, threadId: shell.id };
  const view = useThreadBudgetView(thread, shell?.source.budget, { isSettled });
  const mayChange = useAtomValue(threadBudgets.set.permissionAtom(environmentId));
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  const owners = useAtomValue(threadBudgets.ownersAtom(environmentId));
  const stopped = shell === null ? null : threadBudgetStopped(environmentId, shell.source, owners);
  const above = stopped?.by === "above" ? stopped.thread : null;
  const titleAbove = useAtomValue(
    above === null ? NO_SHELL : environmentThreadShells.threadShellAtom(above),
    (owner) => owner?.title ?? null,
  );
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  if (view === null || thread === null) return null;
  const { due, money } = view;
  const dueLeft =
    due === null || (isSettled && due.leftMs <= 0) ? null : timeLeftWords(due.leftMs, m);
  const line = (id: string, words: ReadonlyArray<string | null>) => ({
    id,
    title: words.filter((word) => word !== null).join(", "),
    group: "thread",
    on: false,
  });
  const refusal = !connected
    ? m(msg("The environment is not connected."))
    : mayChange
      ? null
      : m(msg("You can't change this budget."));
  return {
    items: [
      ...(stopped?.by === "above"
        ? [line("budget-stopped", [stoppedWithWords(titleAbove, m)])]
        : []),
      ...(due === null
        ? []
        : [
            line("budget-due", [
              m(msg`Due ${{ time: formatMessageTimestamp(DateTime.formatIso(due.at)) }}`),
              dueLeft,
            ]),
          ]),
      ...(money === null
        ? []
        : [
            line("budget-usd", [
              m(
                msg({
                  context: "money used of a thread's budget",
                })`${{ used: usedWords(money) }} of ${{ limit: formatBudgetUsd(money.limitUsd) }}`,
              ),
              moneyLeftWords(money, m),
            ]),
          ]),
    ],
    onSelect: (id: string): boolean => {
      if (id === "budget-stopped") {
        if (above !== null) openThreadLink(navigation, thread, above);
        return true;
      }
      const change = id === "budget-due" ? changeDue : id === "budget-usd" ? changeUsd : null;
      if (change === null) return false;
      if (refusal === null) void change(thread, m);
      else alert(m(msg("Could not change the budget")), refusal);
      return true;
    },
  };
}

const readShell = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(environmentThreadShells.threadShellAtom(thread));

const readServerNowMs = (thread: ScopedThreadRef) =>
  toServerClock(thread.environmentId, Date.now());

const readOverPercent = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId)?.settings.budgets
    .overPercent ?? 0;

function readView(thread: ScopedThreadRef) {
  const budget = readShell(thread)?.source.budget;
  return budget == null
    ? null
    : threadBudgetView(
        budget,
        appAtomRegistry.get(threadBudgets.amountsAtom(thread)),
        readServerNowMs(thread),
      );
}

function isSetAgain(thread: ScopedThreadRef, usd: number): boolean {
  const budget = readShell(thread)?.source.budget;
  return budget?.usd === usd && budget.wentOnTo.usd !== undefined;
}

async function changeUsd(thread: ScopedThreadRef, m: MessageResolver): Promise<void> {
  const saveText = m(msg({ context: "verb, confirm button" })`Save`);
  const opened = readView(thread);
  if (opened === null) return;
  const openedWith = opened.money === null ? "" : String(opened.money.limitUsd);
  let typed: string | null = null;
  for (;;) {
    const view = readView(thread);
    if (view === null) return;
    const isUnreadable = typed !== null && readTypedUsd(typed).type === "unreadable";
    const text = await prompt({
      title: m(msg({ context: "title, how much a thread may spend" })`Amount in dollars`),
      message: isUnreadable
        ? m(msg("That isn't an amount. Leave it empty to take the amount off."))
        : m(msg`${{ used: usedWords(view) }} spent. Leave it empty to take the amount off.`),
      initialValue: typed ?? openedWith,
      confirmText: saveText,
    });
    if (text === undefined) return;
    const read = readTypedUsd(text);
    if (text === openedWith && !(read.type === "usd" && isSetAgain(thread, read.usd))) return;
    typed = text;
    if (read.type === "unreadable") continue;
    if (read.type === "empty") return takeUsdOff(thread, m);
    const latest = readView(thread);
    const spent =
      latest === null || (latest.money?.limitUsd === read.usd && !isSetAgain(thread, read.usd))
        ? null
        : spentAlreadyWords(latest, read.usd, { overPercent: readOverPercent(thread) }, m);
    const isSure =
      spent === null ||
      (await confirm({
        title: formatBudgetUsd(read.usd),
        message: spent,
        confirmText: saveText,
      }));
    if (isSure) return save(thread, { usd: read.usd }, m);
  }
}

async function takeUsdOff(thread: ScopedThreadRef, m: MessageResolver): Promise<void> {
  const shell = readShell(thread);
  const budget = shell?.source.budget;
  const stops =
    shell !== null &&
    budget != null &&
    stopsWithoutAmount(budget, {
      overPercent: readOverPercent(thread),
      isTopThread: isTopThread(shell.source),
      nowMs: readServerNowMs(thread),
    });
  const isSure =
    !stops ||
    (await confirm({
      title: m(msg("Take the amount off?")),
      message: m(msg("It is past due. Without an amount the thread stops.")),
      confirmText: m(msg({ context: "verb, confirm button" })`Take off`),
    }));
  if (isSure) await save(thread, { usd: null }, m);
}

async function changeDue(thread: ScopedThreadRef, m: MessageResolver): Promise<void> {
  const title = m(msg({ context: "title, when a thread is due" })`Due date`);
  const choice = await chooseOption(title, [
    { title: m(msg("Date and time")), selected: false },
    {
      title: m(msg({ context: "button, takes the due date off a thread" })`No due date`),
      selected: false,
    },
  ]);
  if (choice === 1) return save(thread, { dueAt: null }, m);
  if (choice !== 0) return;
  const now = new Date();
  const due = readView(thread)?.due?.at;
  const dueMs = due === undefined ? 0 : DateTime.toEpochMillis(due);
  const picked = await pickDate({
    title,
    confirmText: m(msg({ context: "verb, confirm button" })`Save`),
    initial: new Date(dueMs > now.getTime() ? dueMs : now.getTime() + HOUR_MS),
    minimum: now,
  });
  if (picked === undefined) return;
  const dueAt = DateTime.makeUnsafe(picked);
  if (due !== undefined && minuteOf(due) === minuteOf(dueAt)) return;
  if (DateTime.toEpochMillis(dueAt) <= Math.max(Date.now(), readServerNowMs(thread))) {
    alert(title, m(msg("Choose a date and time in the future.")));
    return;
  }
  await save(thread, { dueAt }, m);
}

const minuteOf = (at: DateTime.Utc) => Math.floor(DateTime.toEpochMillis(at) / 60_000);

const changesInFlight = new Map<string, string>();

async function save(
  thread: ScopedThreadRef,
  edit: ThreadBudgetEdit,
  m: MessageResolver,
): Promise<void> {
  const { environmentId, threadId } = thread;
  const budget = readShell(thread)?.source.budget ?? { usd: null, dueAt: null };
  const change = threadBudgetChange(threadId, budget, edit);
  if (change.type === "none") return;
  const threadKey = scopedThreadKey(thread);
  const sending = JSON.stringify(change);
  if (changesInFlight.get(threadKey) === sending) return;
  changesInFlight.set(threadKey, sending);
  const options = { reportFailure: false };
  const result =
    change.type === "clear"
      ? await runAtomCommand(
          appAtomRegistry,
          threadBudgets.clear,
          { environmentId, input: change.input },
          options,
        )
      : await runAtomCommand(
          appAtomRegistry,
          threadBudgets.set,
          { environmentId, input: change.input },
          options,
        );
  if (changesInFlight.get(threadKey) === sending) changesInFlight.delete(threadKey);
  if (result._tag !== "Failure") return;
  const words = isAtomCommandInterrupted(result)
    ? null
    : threadBudgetErrorWords(squashAtomCommandFailure(result), m);
  alert(m(msg("Could not change the budget")), words ?? commandError(result, m) ?? "");
}
