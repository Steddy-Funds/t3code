import { RegistryContext, useAtomMount } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "@t3tools/client-runtime/thread-row-layout";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  type ServerConfig,
  type ThreadBudget,
  ThreadBudgetId,
  type ThreadBudgetNotice,
  ThreadId,
} from "@t3tools/contracts";
import { T3UIKit } from "app-t3uikit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { preferencesLoadedAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { threadBudgets } from "../../state/threadBudgets.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { threadVisitTracker } from "../../state/threadVisits.ts";
import { ThreadListRow } from "../home/ThreadListRow.tsx";
import { buildIntentCatalog } from "../intents/intentCatalog.ts";
import { ThreadBudgetNoticeRow } from "./ThreadBudgetNoticeRow.tsx";
import { ThreadBudgetRow } from "./ThreadBudgetRow.tsx";
import { useThreadBudgetMenu } from "./useThreadBudgetMenu.ts";

const environmentId = EnvironmentId.make("studio");
const threadId = ThreadId.make("thread");
const thread = { environmentId, threadId };
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-01-05T18:00:00Z");
const ELSEWHERE = EnvironmentId.make("elsewhere");
const START = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const inHours = (hours: number) => DateTime.makeUnsafe(NOW + hours * HOUR_MS);

const budgetOf = (fields: Partial<ThreadBudget>): ThreadBudget => ({
  id: ThreadBudgetId.make("budget"),
  startedAt: START,
  changedAt: START,
  offsetUsd: 0,
  usd: 600,
  dueAt: null,
  hard: false,
  wentOnTo: {},
  usedUsd: 500,
  warnedPercent: { usd: 0, due: 0 },
  linked: [],
  ...fields,
});

type Phone = {
  readonly budget: Partial<ThreadBudget>;
  readonly updatedAt?: DateTime.Utc;
  readonly usedUsd?: number;
  readonly stoppedBy?: string;
  readonly linkedMachine?: string;
  readonly mayChange?: boolean;
  readonly serverHasBudgets?: boolean;
};

const shellOf = ({ budget, stoppedBy, updatedAt = START }: Phone): EnvironmentThreadShell => {
  const instanceId = ProviderInstanceId.make("codex");
  const raw: OrchestrationV2ThreadShell = {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Thread",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: START,
    updatedAt,
    lastVisitedAt: START,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    budget: budgetOf(budget),
    ...(stoppedBy === undefined
      ? {}
      : {
          pause: {
            cutRunId: null,
            causes: [{ type: "budget" as const, id: stoppedBy, at: DateTime.formatIso(START) }],
          },
        }),
  };
  return presentThreadShell(environmentId, raw);
};

async function open(phone: Phone, screen: (shell: EnvironmentThreadShell) => ReactNode) {
  const { mayChange = true, serverHasBudgets = true, usedUsd = 552 } = phone;
  const shell = shellOf(phone);
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    appAtomRegistry.ensureNode(atom).setInitialValue(value);
    appAtomRegistry.mount(atom);
  };
  const entry: ConnectionCatalogEntry = {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "studio",
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(preferencesLoadedAtom, true);
  holds(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map([[environmentId, entry]]),
  });
  holds(
    environmentCatalog.stateAtom(environmentId),
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
  );
  holds(serverEnvironment.configValueAtom(environmentId), {
    environment: {
      environmentId,
      label: "studio",
      capabilities: serverHasBudgets ? { threadBudgets: true, peerLinks: true } : {},
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
    },
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [],
  } as unknown as ServerConfig);
  holds(
    environmentSession.sessionStateAtom(environmentId),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "session",
      },
      scopes: mayChange ? [AuthOrchestrationOperateScope] : [],
    }),
  );
  holds(environmentThreadShells.threadShellAtom(thread), shell);
  holds(
    peerLinkEnvironment.names({ environmentId, input: {} }),
    AsyncResult.success({
      links:
        phone.linkedMachine === undefined
          ? []
          : [{ environmentId: ELSEWHERE, label: phone.linkedMachine }],
    }),
  );
  holds(threadBudgets.amountsAtom(thread), {
    threadId,
    budgetId: ThreadBudgetId.make("budget"),
    usedUsd,
    usedIsPartial: false,
    stopUsd: 750,
    stopAt: null,
  });

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.setSystemTime(NOW);
  const sent: unknown[] = [];
  const set = vi
    .spyOn(threadBudgets.set, "run")
    .mockImplementation((_, change) => Effect.sync(() => void sent.push(change)) as never);
  const clear = vi
    .spyOn(threadBudgets.clear, "run")
    .mockImplementation(
      (_, change) => Effect.sync(() => void sent.push({ clear: change })) as never,
    );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(<RegistryContext value={appAtomRegistry}>{screen(shell)}</RegistryContext>),
  );
  return {
    sent,
    shellChanges: (next: Phone) =>
      act(async () =>
        appAtomRegistry
          .ensureNode(environmentThreadShells.threadShellAtom(thread))
          .setInitialValue(shellOf(next)),
      ),
    text: () => container.textContent,
    press: (id: string) => act(async () => container.querySelector<HTMLElement>(`#${id}`)!.click()),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      appAtomRegistry.reset();
      container.remove();
      for (const spy of [set, clear]) spy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

function Menu({ shell }: { readonly shell: EnvironmentThreadShell }) {
  const menu = useThreadBudgetMenu(environmentId, shell);
  return menu?.items.map(({ id, title }) => (
    <button key={id} id={id} onClick={() => menu.onSelect(id)}>
      {title}
    </button>
  ));
}
const menu = (shell: EnvironmentThreadShell) => <Menu shell={shell} />;
const row = (shell: EnvironmentThreadShell) => (
  <ThreadListRow
    {...({
      item: { type: "thread", item: { thread: shell, variant: "card", snoozed: false } },
      context: {
        project: null,
        canOperate: true,
        operateDenied: false,
        environmentLabel: null,
        providerInstance: null,
        searchQuery: "",
        titleQuery: "",
        rowLayout: DEFAULT_SIDEBAR_ROW_LAYOUT,
        threadSwipes: {},
      },
    } as unknown as ComponentProps<typeof ThreadListRow>)}
  />
);

const answers = (typed: ReadonlyArray<string>, isSure = true) => {
  const left = [...typed];
  const dialogs = {
    prompt: vi.fn(async (..._: ReadonlyArray<unknown>) => left.shift()),
    confirm: vi.fn(async (..._: ReadonlyArray<unknown>) => isSure),
    alert: vi.fn(async (..._: ReadonlyArray<unknown>) => 0),
  };
  Object.assign(T3UIKit.prototype, dialogs);
  return dialogs;
};

it("sends the amount typed for this thread, and asks again before one that is spent", async () => {
  await using screen = await open({ budget: {} }, menu);
  expect(screen.text()).toBe("$552 of $600, $48 left");

  answers(["800"]);
  await screen.press("budget-usd");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: 800 } }]);

  const { confirm } = answers(["400"]);
  await screen.press("budget-usd");
  expect(confirm.mock.lastCall![1]).toBe("$552 is spent, so this stops the thread.");
  expect(screen.sent.at(-1)).toEqual({ environmentId, input: { threadId, usd: 400 } });

  answers(["300"], false);
  await screen.press("budget-usd");
  expect(screen.sent).toHaveLength(2);
});

it("sets the first amount again after the thread was let go on, and warns that it stops", async () => {
  await using screen = await open({ budget: { usd: 500, wentOnTo: { usd: 700 } } }, menu);
  const { confirm } = answers(["500"]);
  await screen.press("budget-usd");
  expect(confirm.mock.lastCall![1]).toContain("$552 is spent.");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: 500 } }]);
});

it("takes off only the amount when it is left empty, or the budget when that was all", async () => {
  answers(["", ""]);
  {
    await using screen = await open({ budget: { dueAt: inHours(2) } }, menu);
    await screen.press("budget-usd");
    expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: null } }]);
  }
  await using screen = await open({ budget: {} }, menu);
  await screen.press("budget-usd");
  expect(screen.sent).toEqual([{ clear: { environmentId, input: { threadId } } }]);
});

it("refuses a due date that has passed, as Android's picker hands one back", async () => {
  const { alert } = answers([]);
  const pickDate = vi.fn(async (..._: ReadonlyArray<unknown>) => new Date(NOW).toISOString());
  Object.assign(T3UIKit.prototype, { chooseOption: vi.fn(async () => 0), pickDate });
  await using screen = await open({ budget: { usd: null, dueAt: inHours(2) } }, menu);
  await screen.press("budget-due");
  expect(screen.sent).toEqual([]);
  expect(alert.mock.lastCall![1]).toBe("Choose a date and time in the future.");

  pickDate.mockResolvedValueOnce(new Date(NOW + 5 * HOUR_MS).toISOString());
  await screen.press("budget-due");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, dueAt: inHours(5) } }]);
});

it("says first that it stopped with the thread above", async () => {
  await using screen = await open({ budget: {}, stoppedBy: "budget-above" }, menu);
  expect(screen.text()).toBe("Stopped with the thread above.$552 of $600, $48 left");
});

it("sends a change once while the same one is on its way", async () => {
  await using screen = await open({ budget: {} }, menu);
  const arrived = Promise.withResolvers<void>();
  const set = vi
    .spyOn(threadBudgets.set, "run")
    .mockImplementation(() => Effect.promise(() => arrived.promise) as never);
  answers(["800", "800", "900", "800"]);
  await screen.press("budget-usd");
  await screen.press("budget-usd");
  expect(set).toHaveBeenCalledTimes(1);
  await screen.press("budget-usd");
  expect(set).toHaveBeenCalledTimes(2);
  await act(async () => arrived.resolve());
  await screen.press("budget-usd");
  expect(set).toHaveBeenCalledTimes(3);
});

it("shows the amount to someone who may not change it, and says so on a tap", async () => {
  const { prompt, alert } = answers(["800"]);
  await using screen = await open({ budget: {}, mayChange: false }, menu);
  await screen.press("budget-usd");
  expect(screen.text()).toBe("$552 of $600, $48 left");
  expect(prompt).not.toHaveBeenCalled();
  expect(alert.mock.lastCall![1]).toBe("You can't change this budget.");
});

it("reads an open thread's budget alert at once, and only once", async () => {
  const visits: unknown[] = [];
  using _visit = vi
    .spyOn(threadEnvironment.visit, "run")
    .mockImplementation((_, { input }) => Effect.sync(() => void visits.push(input)) as never);
  function Reader() {
    useAtomMount(threadVisitTracker(thread));
    return null;
  }
  await using screen = await open({ budget: {} }, () => <Reader />);
  expect(visits).toEqual([expect.objectContaining({ threadId, opened: true })]);

  const at = DateTime.makeUnsafe(NOW + 1000);
  const alerted = { budget: { alerts: { over: { key: "over", at } } }, updatedAt: at };
  await screen.shellChanges(alerted);
  await screen.shellChanges(alerted);
  expect(visits.slice(1)).toEqual([{ threadId, visitedAt: DateTime.formatIso(at) }]);
});

const stoppedElsewhere = (title: string): ThreadBudgetNotice => ({
  kind: "stopped",
  budgetId: ThreadBudgetId.make("budget-above"),
  money: null,
  due: null,
  above: { environmentId: ELSEWHERE, threadId: ThreadId.make("above"), title },
});

it("names the machine whose budget stopped a thread, as far as this phone knows it", async () => {
  const shown = async (title: string, linkedMachine?: string) => {
    await using screen = await open({ budget: {}, ...(linkedMachine && { linkedMachine }) }, () => (
      <ThreadBudgetNoticeRow
        threadRef={thread}
        notice={stoppedElsewhere(title)}
        at={START}
        onCopy={vi.fn()}
      />
    ));
    return screen.text();
  };
  expect(await shown("Checkout")).toBe("Stopped by the budget of Checkout");
  expect(await shown("", "build-box")).toBe("Stopped by a budget on build-box");
  expect(await shown("")).toBe("Stopped by a budget on another machine");
});

it("marks the thread in the list by what is left, or by the budget that stopped it", async () => {
  const marks = ["$48 left", "Out of budget", "Past due"];
  const shown = async (phone: Phone) => {
    await using screen = await open(phone, row);
    expect(screen.text()).toContain("Thread");
    return marks.filter((mark) => screen.text()?.includes(mark));
  };
  expect(await shown({ budget: {} })).toEqual(["$48 left"]);
  expect(await shown({ budget: { usedUsd: 760 }, usedUsd: 760, stoppedBy: "budget" })).toEqual([
    "Out of budget",
  ]);
  expect(await shown({ budget: { usd: null, dueAt: inHours(-1) }, stoppedBy: "budget" })).toEqual([
    "Past due",
  ]);
  expect(await shown({ budget: {}, stoppedBy: "budget-above" })).toEqual([]);
  expect(await shown({ budget: {}, serverHasBudgets: false })).toEqual([]);
});

it("says above the composer what is left of which budget, until that stops the thread", async () => {
  const shown = async (phone: Phone) => {
    await using screen = await open(phone, () => <ThreadBudgetRow threadRef={thread} />);
    return screen.text();
  };
  expect(await shown({ budget: {} })).toBe("$48 left$600");
  expect(await shown({ budget: {}, usedUsd: 684 })).toBe("$84 over$600");
  expect(await shown({ budget: { usd: null, dueAt: inHours(-1) } })).toBe("1h 0m late5:00 PM");
  expect(await shown({ budget: {}, usedUsd: 500 })).toBe("");
  expect(await shown({ budget: {}, usedUsd: 760, stoppedBy: "budget" })).toBe("");
  expect(await shown({ budget: {}, stoppedBy: "budget-above" })).toBe("");
});

it("tells Siri and Shortcuts that a thread its own budget stopped, or a new alert, needs the user", () => {
  const needYou = (phone: Phone) =>
    buildIntentCatalog(
      {
        labels: new Map([[environmentId, "studio"]]),
        threads: [shellOf(phone)],
        projects: [],
        scheduledTasks: [],
      },
      new Date(NOW),
    ).agents.needYou.length;
  const over = { key: "over", at: inHours(-1) };
  expect(needYou({ budget: {}, stoppedBy: "budget" })).toBe(1);
  expect(needYou({ budget: { alerts: { over } } })).toBe(1);
  expect(needYou({ budget: {}, stoppedBy: "budget-above" })).toBe(0);
  expect(needYou({ budget: {} })).toBe(0);
});
