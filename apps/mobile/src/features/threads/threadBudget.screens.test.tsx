import { RegistryContext } from "@effect/atom-react";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { budgetStopCause } from "@t3tools/client-runtime/state/threadBudgetStop";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "@t3tools/client-runtime/thread-row-layout";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadBudget,
  type ThreadBudgetAgent,
  ThreadBudgetId,
  type ThreadBudgetNotice,
  type ThreadBudgetRead,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { threadBudgets } from "../../state/threadBudgets";
import { environmentThreadShells } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { ThreadListRow } from "./thread-list-items";
import { ThreadBudgetLines } from "./ThreadBudgetLines";
import { ThreadBudgetNoticeRow } from "./ThreadBudgetNoticeRow";
import { ThreadBudgetRow } from "./ThreadBudgetRow";

const environmentId = EnvironmentId.make("studio");
const threadId = ThreadId.make("thread");
const thread = { environmentId, threadId };
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-01-05T18:00:00Z");
const ELSEWHERE = EnvironmentId.make("elsewhere");
const START = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const ABOVE = ThreadBudgetId.make("budget-above");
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

const serverClockRuns = (aheadMs: number) =>
  recordServerClock(environmentId, {
    serverTimeMs: NOW + aheadMs,
    requestedAtMs: NOW,
    receivedAtMs: NOW,
  });

type Phone = {
  readonly budget: Partial<ThreadBudget>;
  readonly usedUsd?: number;
  readonly read?: Partial<ThreadBudgetRead> | null;
  readonly stoppedBy?: string;
  readonly above?: { readonly thread: ScopedThreadRef; readonly title: string | null };
  readonly linkedMachine?: string;
  readonly connected?: boolean;
  readonly mayChange?: boolean;
  readonly serverHasBudgets?: boolean;
};

async function open(phone: Phone, screen: (shell: OrchestrationV2ThreadShell) => ReactNode) {
  const { connected = true, mayChange = true, serverHasBudgets = true, usedUsd = 552 } = phone;
  const budget = budgetOf(phone.budget);
  const shell: OrchestrationV2ThreadShell = {
    ...makeRawThreadShell({ id: threadId }),
    budget,
    ...(phone.stoppedBy === undefined
      ? {}
      : {
          pause: {
            cutRunId: null,
            causes: [
              { type: "budget" as const, id: phone.stoppedBy, at: DateTime.formatIso(START) },
            ],
          },
        }),
    ...(phone.above && phone.above.thread.environmentId !== environmentId
      ? {
          budgetsAbove: [
            {
              id: ABOVE,
              from: phone.above.thread,
              title: phone.above.title,
              startedAt: START,
              stopUsd: 750,
              dueAt: null,
              revision: 1,
              linkSessionId: AuthSessionId.make("session:link"),
            },
          ],
        }
      : {}),
  };
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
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
  holds(mobilePreferencesAtom, AsyncResult.success({}));
  holds(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map([[environmentId, entry]]),
  });
  holds(
    environmentCatalog.stateAtom(environmentId),
    AsyncResult.success({
      ...AVAILABLE_CONNECTION_STATE,
      phase: connected ? "connected" : "offline",
    }),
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
  holds(environmentThreadShells.threadShellAtom(thread), presentThreadShell(environmentId, shell));
  holds(
    peerLinkEnvironment.names({ environmentId, input: {} }),
    AsyncResult.success({
      links:
        phone.linkedMachine === undefined
          ? []
          : [{ environmentId: ELSEWHERE, label: phone.linkedMachine }],
    }),
  );
  if (phone.above) {
    const { thread: above, title } = phone.above;
    const isHere = above.environmentId === environmentId;
    holds(
      threadBudgets.ownersAtom(environmentId),
      new Map(isHere ? [[ABOVE, above.threadId]] : []),
    );
    holds(
      environmentThreadShells.threadShellAtom(above),
      title === null
        ? null
        : presentThreadShell(above.environmentId, {
            ...makeRawThreadShell({ id: above.threadId }),
            title,
          }),
    );
  }
  holds(threadBudgets.amountsAtom(thread), {
    threadId,
    budgetId: budget.id,
    usedUsd,
    usedIsPartial: false,
    stopUsd: budget.usd === null ? null : budget.usd * 1.25,
    stopAt: null,
  });
  holds(
    threadBudgets.read({ environmentId, input: { threadId } }),
    phone.read === null
      ? AsyncResult.initial(true)
      : AsyncResult.success({
          threadId,
          budget: null,
          nearestAbove: null,
          ownUsd: usedUsd,
          agents: [],
          rest: { agents: 0, usedUsd: 0 },
          apps: [],
          unpricedModels: [],
          uncounted: [],
          ...phone.read,
        }),
  );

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
  const prompt = vi.spyOn(Alert, "prompt");
  const alert = vi.spyOn(Alert, "alert");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{screen(shell)}</AppearancePreferencesProvider>
      </RegistryContext>,
    ),
  );
  const confirmPrompt = (text: string) => {
    const buttons = prompt.mock.lastCall![2] as ReadonlyArray<{
      readonly onPress?: (value?: string) => void;
    }>;
    buttons[1]!.onPress!(text);
  };
  const control = (name: string) => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
  return {
    sent,
    budgetChanges: (fields: Partial<ThreadBudget>) =>
      act(async () =>
        registry
          .ensureNode(environmentThreadShells.threadShellAtom(thread))
          .setInitialValue(
            presentThreadShell(environmentId, { ...shell, budget: budgetOf(fields) }),
          ),
      ),
    prompt,
    alert,
    control,
    text: () => container.textContent,
    press: (name: string) => act(async () => control(name).click()),
    confirmPrompt,
    type: (text: string) => act(async () => confirmPrompt(text)),
    openDue: () =>
      act(async () =>
        container.querySelector<HTMLElement>('[role="button"][aria-label^="Due "]')!.click(),
      ),
    pick: (at: DateTime.Utc) =>
      act(async () => {
        const picker = control("Due at") as HTMLInputElement;
        picker.value = DateTime.formatIso(at);
        picker.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    labels: () =>
      [...container.querySelectorAll("[aria-label]")].map((each) =>
        each.getAttribute("aria-label")!,
      ),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      registry.dispose();
      serverClockRuns(0);
      container.remove();
      for (const spy of [set, clear, prompt, alert]) spy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

const lines = (shell: OrchestrationV2ThreadShell, fold: "folded" | "open" = "folded") => (
  <ThreadBudgetLines
    thread={thread}
    budget={shell.budget!}
    isSettled={false}
    isStoppedAbove={budgetStopCause(shell)?.by === "above"}
    fold={fold}
    onFold={vi.fn()}
    agentsMaxHeight={200}
  />
);
const row = (shell: OrchestrationV2ThreadShell) => (
  <ThreadListRow
    {...({
      thread: presentThreadShell(environmentId, shell),
      variant: "card",
      timeLabel: "1h",
      rowLayout: DEFAULT_SIDEBAR_ROW_LAYOUT,
      wokeAt: null,
      project: null,
      providerInstance: null,
      environmentLabel: null,
    } as unknown as ComponentProps<typeof ThreadListRow>)}
  />
);

it("sends the amount typed for this thread, and asks again before one that is spent", async () => {
  await using screen = await open({ budget: {} }, lines);
  expect(screen.text()).toContain("$552 of $600$48 left");

  await screen.press("$552 of $600");
  await screen.type("800");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: 800 } }]);

  await screen.press("$552 of $600");
  await screen.type("400");
  expect(screen.sent).toHaveLength(1);
  expect(screen.alert.mock.lastCall![1]).toBe("$552 is spent, so this stops the thread.");
  await act(async () => screen.alert.mock.lastCall![2]![1]!.onPress!());
  expect(screen.sent.at(-1)).toEqual({ environmentId, input: { threadId, usd: 400 } });
});

it("sends one change for a double tap, and none for an amount left as it was", async () => {
  await using screen = await open({ budget: {} }, lines);
  await screen.press("$552 of $600");
  await screen.budgetChanges({ usd: 900 });
  await screen.type("600");
  expect(screen.sent).toEqual([]);

  await screen.press("$552 of $600");
  await act(async () => {
    screen.confirmPrompt("800");
    screen.confirmPrompt("800");
  });
  expect(screen.sent).toHaveLength(1);
});

it("sets the first amount again after the thread was let go on, and warns that it stops", async () => {
  await using screen = await open({ budget: { usd: 500, wentOnTo: { usd: 700 } } }, lines);
  await screen.press("$552 of $500");
  await screen.type("500");
  expect(screen.sent).toEqual([]);
  expect(screen.alert.mock.lastCall![1]).toContain("$552 is spent.");
  await act(async () => screen.alert.mock.lastCall![2]![1]!.onPress!());
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: 500 } }]);
});

it("takes off only the amount when it is left empty, or the budget when that was all", async () => {
  {
    await using screen = await open({ budget: { dueAt: inHours(2) } }, lines);
    await screen.press("$552 of $600");
    await screen.type("");
    expect(screen.sent).toEqual([{ environmentId, input: { threadId, usd: null } }]);
  }
  await using screen = await open({ budget: {} }, lines);
  await screen.press("$552 of $600");
  await screen.type("");
  expect(screen.sent).toEqual([{ clear: { environmentId, input: { threadId } } }]);
});

it("sends the due date picked for this thread, and takes only that off", async () => {
  await using screen = await open({ budget: { dueAt: inHours(2) } }, lines);
  await screen.openDue();
  expect((screen.control("Due at") as HTMLInputElement).value).toBe(DateTime.formatIso(inHours(2)));
  await screen.press("Save");
  expect(screen.sent).toEqual([]);

  await screen.openDue();
  await screen.pick(inHours(5));
  await screen.press("Save");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, dueAt: inHours(5) } }]);
  expect(screen.control("Due at")).toBeNull();

  await screen.openDue();
  await screen.press("No due date");
  expect(screen.sent.at(-1)).toEqual({ environmentId, input: { threadId, dueAt: null } });
});

it("refuses a due date that has passed, by the phone's clock or the server's", async () => {
  await using screen = await open({ budget: { dueAt: inHours(2) } }, lines);
  await screen.openDue();
  await screen.pick(inHours(-1));
  await screen.press("Save");
  expect(screen.sent).toEqual([]);
  expect(screen.text()).toContain("Choose a date and time in the future.");

  serverClockRuns(3 * HOUR_MS);
  await screen.pick(inHours(1));
  await screen.press("Save");
  expect(screen.sent).toEqual([]);
  expect(screen.alert.mock.lastCall![1]).toBe("Choose a date and time in the future.");
});

it("sets the first due date again after the thread was let go on", async () => {
  const budget = { dueAt: inHours(2), wentOnTo: { at: inHours(5) } };
  await using screen = await open({ budget }, lines);
  await screen.openDue();
  await screen.pick(inHours(2));
  await screen.press("Save");
  expect(screen.sent).toEqual([{ environmentId, input: { threadId, dueAt: inHours(2) } }]);
});

it("lists what each agent and the app calls cost, which adds up to the amount used", async () => {
  const agent = (title: string, fields: Partial<ThreadBudgetAgent>): ThreadBudgetAgent => ({
    environmentId,
    threadId: ThreadId.make(title),
    title,
    usedUsd: 0,
    usd: null,
    dueAt: null,
    isStopped: false,
    isSettled: false,
    ...fields,
  });
  const read = {
    ownUsd: 300,
    agents: [
      agent("Tests", { usedUsd: 150 }),
      agent("Docs", { usedUsd: 40, dueAt: inHours(-0.5) }),
    ],
    rest: { agents: 2, usedUsd: 20 },
    apps: [
      { label: "one", usedUsd: 30, calls: 4 },
      { label: "two", usedUsd: 12, calls: 3 },
    ],
  };
  await using screen = await open({ budget: {}, read }, (shell) => lines(shell, "open"));
  const rows = screen.labels().filter((label) => /, \$\d+$/.test(label));
  expect(rows).toEqual([
    "This thread, $300",
    "Docs, 30m late, $40",
    "Tests, $150",
    "2 more, $20",
    "App calls, 7, $42",
  ]);
  expect(rows.reduce((sum, row) => sum + Number(row.split("$")[1]), 0)).toBe(552);
});

it("folds costs by agent only where there are some, and says what isn't counted", async () => {
  const shown = async (read: Partial<ThreadBudgetRead> | null, connected = true) => {
    await using screen = await open({ budget: {}, read, connected }, lines);
    return ["By agent", "example-model"].filter((words) => screen.text()?.includes(words));
  };
  const unpricedModels = ["example-model"];
  expect(await shown({})).toEqual([]);
  expect(await shown({ unpricedModels })).toEqual(["example-model"]);
  expect(await shown(null)).toEqual([]);
  expect(await shown(null, false)).toEqual(["By agent"]);
  expect(await shown({ unpricedModels, rest: { agents: 1, usedUsd: 0 } })).toEqual(["By agent"]);
  expect(await shown({ apps: [{ label: "one", usedUsd: 1, calls: 1 }] })).toEqual(["By agent"]);
});

it.each([{ connected: false }, { mayChange: false }])(
  "shows the amount but no way to change it: %o",
  async (phone) => {
    await using screen = await open({ budget: {}, ...phone }, lines);
    await screen.press("$552 of $600");
    expect(screen.prompt).not.toHaveBeenCalled();
  },
);

const stoppedElsewhere = (title: string): ThreadBudgetNotice => ({
  kind: "stopped",
  budgetId: ThreadBudgetId.make("budget-above"),
  money: null,
  due: null,
  above: { environmentId: ELSEWHERE, threadId: ThreadId.make("above"), title },
});

it("names the machine whose budget stopped a thread, and links only a thread it can open", async () => {
  const shown = async (title: string, linkedMachine?: string) => {
    await using screen = await open({ budget: {}, ...(linkedMachine && { linkedMachine }) }, () => (
      <ThreadBudgetNoticeRow
        environmentId={environmentId}
        notice={stoppedElsewhere(title)}
        at={START}
        copied={false}
        onCopy={vi.fn()}
      />
    ));
    const [label] = screen.labels();
    return [label, screen.control(label!).getAttribute("role")];
  };
  expect(await shown("Checkout", "build-box")).toEqual([
    "Stopped by the budget of Checkout",
    "link",
  ]);
  expect(await shown("", "build-box")).toEqual(["Stopped by a budget on build-box", "link"]);
  expect(await shown("Checkout")).toEqual(["Stopped by the budget of Checkout", "text"]);
  expect(await shown("")).toEqual(["Stopped by a budget on another machine", "text"]);
});

it("says in the details which thread it stopped with, and links one it can open", async () => {
  const shown = async (phone: Partial<Phone>) => {
    await using screen = await open({ budget: {}, stoppedBy: ABOVE, ...phone }, lines);
    expect(screen.text()).toContain("$48 left");
    return screen
      .labels()
      .filter((label) => label.startsWith("Stopped"))
      .map((label) => [label, screen.control(label).textContent, screen.control(label).role]);
  };
  const here = { environmentId, threadId: ThreadId.make("above") };
  const elsewhere = { ...here, environmentId: ELSEWHERE };
  const named = "Stopped with Checkout.";
  const unnamed = "Stopped with the thread above.";
  expect(await shown({ above: { thread: here, title: "Checkout" } })).toEqual([
    [named, named, "link"],
  ]);
  expect(
    await shown({ above: { thread: elsewhere, title: null }, linkedMachine: "build-box" }),
  ).toEqual([[unnamed, unnamed, "link"]]);
  expect(await shown({ above: { thread: elsewhere, title: null } })).toEqual([
    [unnamed, unnamed, "text"],
  ]);
  expect(await shown({ stoppedBy: "budget" })).toEqual([]);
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
  const onPress = vi.fn();
  const shown = async (phone: Phone) => {
    await using screen = await open(phone, (shell) => (
      <ThreadBudgetRow thread={presentThreadShell(environmentId, shell)} onPress={onPress} />
    ));
    const [label] = screen.labels();
    if (label !== undefined) await screen.press(label);
    return screen.text();
  };
  expect(await shown({ budget: {} })).toBe("$48 left$600");
  expect(await shown({ budget: {}, usedUsd: 684 })).toBe("$84 over$600");
  expect(await shown({ budget: { usd: null, dueAt: inHours(-1) } })).toBe("1h 0m late5:00 PM");
  expect(onPress).toHaveBeenCalledTimes(3);
  expect(await shown({ budget: {}, usedUsd: 500 })).toBe("");
  expect(await shown({ budget: {}, usedUsd: 760, stoppedBy: "budget" })).toBe("");
  expect(await shown({ budget: {}, stoppedBy: ABOVE })).toBe("");
});
