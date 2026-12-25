import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "@t3tools/client-runtime/thread-row-layout";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ServerConfig,
  type ThreadBudget,
  ThreadBudgetId,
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
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { threadBudgets } from "../../state/threadBudgets";
import { environmentThreadShells } from "../../state/threads";
import { makeRawThreadShell } from "../../test-fixtures";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { ThreadListRow } from "./thread-list-items";
import { ThreadBudgetLines } from "./ThreadBudgetLines";

const environmentId = EnvironmentId.make("studio");
const threadId = ThreadId.make("thread");
const thread = { environmentId, threadId };
const HOUR_MS = 3_600_000;
const NOW = Date.parse("2026-01-05T18:00:00Z");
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
  readonly usedUsd?: number;
  readonly stoppedBy?: string;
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
      capabilities: serverHasBudgets ? { threadBudgets: true } : {},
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
  holds(threadBudgets.amountsAtom(thread), {
    threadId,
    budgetId: budget.id,
    usedUsd,
    usedIsPartial: false,
    stopUsd: budget.usd === null ? null : budget.usd * 1.25,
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
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      for (const spy of [set, clear, prompt, alert]) spy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

const lines = (shell: OrchestrationV2ThreadShell) => (
  <ThreadBudgetLines
    thread={thread}
    budget={shell.budget!}
    isSettled={false}
    fold="folded"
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

it.each([{ connected: false }, { mayChange: false }])(
  "shows the amount but no way to change it: %o",
  async (phone) => {
    await using screen = await open({ budget: {}, ...phone }, lines);
    await screen.press("$552 of $600");
    expect(screen.prompt).not.toHaveBeenCalled();
  },
);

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
