import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import type { MachineIndicator } from "@t3tools/client-runtime/state/machineIndicator";
import {
  EnvironmentId,
  type GpuDeviceSample,
  type MachineStatusSnapshot,
  type MachineVerdictReason,
  ThreadId,
} from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const GIB = 1024 ** 3;

const state = vi.hoisted(() => ({
  identities: [] as Array<{ environmentId: string; label: string }>,
  capable: true,
  indicator: null as unknown as MachineIndicator,
  snapshot: null as unknown as MachineStatusSnapshot,
  config: null as unknown,
  scopes: [] as Array<string>,
  sessions: null as ReadonlyArray<{ state: { status: string } }> | null,
  /** Live machine streams mounted, by "machine:<intervalMs>:<historyMs>". */
  mounted: new Set<string>(),
  requested: new Set<string>(),
  /** A failure the machine stream returns instead of the snapshot. */
  machineError: null as Error | null,
  /** Every GPU flag and unavailable reason the lists were rendered with, in order. */
  lists: [] as Array<{ hasGpu: boolean | null; unavailable: string | null }>,
  /** The focused lineage each lists render got. */
  focuses: [] as Array<ReadonlyArray<string> | null>,
  /** The focused thread's resources answer; null leaves the query empty. */
  lineage: null as { readonly threadIds?: ReadonlyArray<string> } | null,
  threadResourceRequests: [] as Array<string>,
  /** Times the lists mounted; view state such as sort and columns lives across renders, not mounts. */
  listMounts: 0,
  /** Renders of the chart leaves, which re-render only when their graph or grid does. */
  canvases: 0,
  grids: 0,
  /** The machine stream atoms by key, so a test can push a new snapshot through them. */
  atoms: new Map<string, unknown>(),
  commands: [] as Array<{ label: unknown; input: unknown }>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => state.identities) as never,
  useEnvironmentMachines: (() => new Map()) as never,
}));
vi.mock(import("~/state/machineResources"), async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const indicator = Atom.make(() => state.indicator);
  const status = Atom.make(() => AsyncResult.success(state.snapshot));
  const mayControl = Atom.make(true);
  const capable = Atom.make(() => state.capable);
  const atoms = state.atoms as Map<string, Atom.Atom<unknown>>;
  return {
    machineIndicator: {
      machineIndicatorAtom: () => indicator,
      machineCapableAtom: () => capable,
    } as never,
    machineResources: {
      nodePower: { permissionAtom: () => mayControl },
      threadResources: (_id: string, threadId: string) => {
        state.threadResourceRequests.push(threadId);
        return Atom.make(() =>
          state.lineage === null
            ? AsyncResult.initial()
            : AsyncResult.success({ current: null, history: [], ...state.lineage }),
        );
      },
      machine: (_id: string, input?: { intervalMs: number; historyMs: number }) => {
        if (!input) return status;
        const key = `machine:${input.intervalMs}:${input.historyMs}`;
        state.requested.add(key);
        let atom = atoms.get(key);
        if (!atom) {
          atom = Atom.make((get) => {
            state.mounted.add(key);
            get.addFinalizer(() => state.mounted.delete(key));
            return state.machineError
              ? AsyncResult.failure(Cause.fail(state.machineError))
              : AsyncResult.success(state.snapshot);
          });
          atoms.set(key, atom);
        }
        return atom;
      },
    } as never,
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => state.config);
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: () => config } as never,
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.includes(scope)) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((_command: unknown, label: unknown) => (input: unknown) => {
    state.commands.push({ label, input });
    return Promise.resolve();
  }) as never,
}));
vi.mock(import("./charts/TimeSeriesCanvas"), () => ({
  TimeSeriesCanvas: (({ label, tripped }: { label: () => string; tripped?: boolean }) => {
    state.canvases += 1;
    return <i data-chart={label()} data-chart-tripped={tripped || undefined} />;
  }) as never,
}));
vi.mock(import("./charts/CellGrid"), () => ({
  CellGrid: (({ label }: { label: () => string }) => {
    state.grids += 1;
    return <i data-chart={label()} />;
  }) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({ title: "Fix login" })) as never,
}));
vi.mock(import("~/state/terminalSessions"), async (original) => ({
  ...(await original()),
  useKnownTerminalSessions: (() => state.sessions) as never,
}));
// The process and thread lists have their own tests; here only the GPU flag they get matters.
vi.mock(import("./taskManager/TaskManagerLists"), () => ({
  TaskManagerLists: (({
    hasGpu,
    processesUnavailable,
    focus,
  }: {
    hasGpu: boolean | null;
    processesUnavailable: string | null;
    focus: ReadonlySet<string> | null;
  }) => {
    // Render-time only: the component body runs after every import has resolved.
    useState(() => (state.listMounts += 1));
    state.lists.push({ hasGpu, unavailable: processesUnavailable });
    state.focuses.push(focus === null ? null : [...focus]);
    return null;
  }) as never,
}));
vi.mock(import("../ThreadTerminalDrawer"), () => ({
  TerminalViewport: ((props: {
    threadId: string;
    terminalId: string;
    cwd: string;
    autoFocus: boolean;
    onSessionExited: () => void;
  }) => (
    <div
      data-testid="terminal-viewport"
      data-autofocus={String(props.autoFocus)}
      data-thread={props.threadId}
      data-terminal={props.terminalId}
      data-cwd={props.cwd}
    >
      <button type="button" onClick={props.onSessionExited}>
        Exit shell
      </button>
    </div>
  )) as never,
}));

import { TaskManagerView } from "./TaskManagerView";

const environmentId = EnvironmentId.make("machine-a");
const PREFERENCES_KEY = "t3code:task-manager-preferences:v1";

const GPU: GpuDeviceSample = {
  id: "gpu-0",
  vendor: "nvidia",
  name: "RTX 4090",
  status: "active",
  utilPercent: 40,
  vramTotalBytes: 24 * GIB,
  vramUsedBytes: 6 * GIB,
  sharedMemory: false,
};

const snapshot = (gpus?: ReadonlyArray<GpuDeviceSample>): MachineStatusSnapshot => ({
  sequence: 1,
  verdict: "ok",
  verdictAgeMs: 0,
  reason: null,
  sampleAgeMs: 0,
  totals: {
    cpuUtilization: 0.25,
    cpuCount: 4,
    load: { one: 2, five: 2, fifteen: 2 },
    memoryTotalBytes: 32 * GIB,
    memoryAvailableBytes: 16 * GIB,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    memoryPressure: null,
  },
  sample: { perCore: [10, 20, 30, 40], ...(gpus ? { gpus } : {}) },
});

const unsampled = (): MachineStatusSnapshot => {
  const { sample: _sample, ...rest } = snapshot();
  return rest;
};

const config = ({ os, homeDirectory }: { os: string; homeDirectory: string | undefined }) => ({
  cwd: "/srv/t3",
  ...(homeDirectory === undefined ? {} : { homeDirectory }),
  keybindings: [],
  environment: { platform: { os } },
  settings: {
    machineResources: {
      thresholds: {
        loadPerCore: 12.5,
        memoryUsedPercent: 90,
        windowsCpuPercent: 90,
        gpuUtilPercent: 95,
      },
    },
  },
});

function setup({
  indicator = {},
  gpus,
  os = "linux",
  homeDirectory = "/home/studio",
  scopes = [],
  sessions = null,
  capable = true,
}: {
  indicator?: Partial<MachineIndicator>;
  gpus?: ReadonlyArray<GpuDeviceSample>;
  os?: string;
  homeDirectory?: string | null;
  scopes?: Array<string>;
  sessions?: ReadonlyArray<{ state: { status: string } }> | null;
  capable?: boolean;
} = {}): Disposable {
  state.identities = [{ environmentId, label: "Studio" }];
  state.capable = capable;
  state.indicator = {
    show: true,
    verdict: "ok",
    unreachable: false,
    lastSeen: null,
    reason: null,
    ...indicator,
  };
  state.snapshot = snapshot(gpus);
  state.config = config({ os, homeDirectory: homeDirectory ?? undefined });
  state.scopes = scopes;
  state.sessions = sessions;
  state.mounted.clear();
  state.requested.clear();
  state.machineError = null;
  state.lists.length = 0;
  state.listMounts = 0;
  state.canvases = 0;
  state.grids = 0;
  state.commands.length = 0;
  state.lineage = null;
  state.focuses.length = 0;
  state.threadResourceRequests.length = 0;
  localStorage.removeItem(PREFERENCES_KEY);
  return {
    [Symbol.dispose]: () => {
      localStorage.removeItem(PREFERENCES_KEY);
      Reflect.deleteProperty(document, "visibilityState");
    },
  };
}

/** Flips the real tab visibility the documentActivity listener reads. */
function setTabVisible(visible: boolean) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (visible ? "visible" : "hidden"),
  });
  return act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function renderView(focus: { focusThreadId?: ThreadId; onClearFocus?: () => void } = {}) {
  const registry = AtomRegistry.make();
  const screen = await render(
    <RegistryContext value={registry}>
      <TaskManagerView environmentId={environmentId} {...focus} />
    </RegistryContext>,
  );
  return Object.assign(screen, {
    /** Section titles, once the first snapshot has built the series. */
    sections: () =>
      [...screen.container.querySelectorAll("section h3")].map((title) => title.textContent),
    tripped: () =>
      [...screen.container.querySelectorAll("section[data-tripped] h3")].map(
        (title) => title.textContent,
      ),
    /** The graphs and grids drawn, by the name before their value. */
    charts: () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-chart]")].map(chartName),
    trippedCharts: () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-chart-tripped]")].map(chartName),
    viewport: () =>
      screen.container.querySelector<HTMLElement>('[data-testid="terminal-viewport"]'),
    /** The detail text of the first section titled `title`. */
    detail: (title: string) =>
      [...screen.container.querySelectorAll("section")]
        .find((section) => section.querySelector("h3")?.textContent === title)
        ?.querySelector("h3 ~ span")?.textContent ?? null,
    /** The next snapshot on every live machine stream. */
    push: (next: MachineStatusSnapshot) =>
      act(() => {
        state.snapshot = next;
        // Copied: a refresh removes and re-adds its key, which would loop a live Set.
        for (const key of Array.from(state.mounted)) {
          registry.refresh(state.atoms.get(key) as Atom.Atom<unknown>);
        }
      }),
  });
}

const chartName = (chart: HTMLElement) =>
  chart.dataset.chart?.replace(/ [\d.]+%?(?: used)?$/, "") ?? "";

const renders = () => ({ canvases: state.canvases, grids: state.grids, lists: state.lists.length });

const gpuFlags = () => state.lists.map((lists) => lists.hasGpu);
const live = () => [...state.mounted].toSorted();
const reason = (rule: MachineVerdictReason["rule"]): MachineVerdictReason => ({
  rule,
  value: 95,
  threshold: 90,
  heldForMs: 60_000,
  ...(rule.startsWith("gpu") ? { deviceId: "gpu-0" } : {}),
});

describe("TaskManagerView", () => {
  it("says so for a machine this app doesn't know", async () => {
    using _setup = setup();
    state.identities = [];
    await using screen = await renderView();
    await expect
      .element(screen.getByText("This machine isn't connected to this app."))
      .toBeVisible();
    expect(state.requested.size).toBe(0);
  });

  it("says so for a machine without resource telemetry", async () => {
    using _setup = setup({ capable: false });
    await using screen = await renderView();
    await expect.element(screen.getByText(/Studio doesn't report machine resources/)).toBeVisible();
    expect(state.requested.size).toBe(0);
  });

  it("shows no verdict text while ok, and every graph but the GPU", async () => {
    using _setup = setup();
    await using screen = await renderView();

    await vi.waitFor(() => expect(screen.sections()).toEqual(["CPU & load", "Memory"]));
    expect(screen.charts()).toEqual(["CPU", "Load per core", "4 cores", "Memory", "Memory"]);
    expect(screen.container.textContent).not.toMatch(/Stressed|No sample yet|Unreachable/);
    expect(screen.tripped()).toEqual([]);
  });

  it.each<[string, ReadonlyArray<GpuDeviceSample>, ReadonlyArray<string>]>([
    ["no devices", [], []],
    ["only unavailable devices", [{ ...GPU, status: "unavailable" }], []],
    ["a suspended device", [{ ...GPU, status: "suspended" }], ["GPU"]],
    ["an active device", [GPU], ["GPU", "VRAM"]],
  ])("draws GPU graphs for %s", async (_name, gpus, expected) => {
    using _setup = setup({ gpus });
    await using screen = await renderView();

    await vi.waitFor(() => expect(screen.charts()).toContain("4 cores"));
    expect(screen.sections().includes("GPU")).toBe(expected.length > 0);
    expect(screen.charts().filter((name) => name === "GPU" || name === "VRAM")).toEqual(expected);
  });

  it("draws no load graph on Windows", async () => {
    using _setup = setup({ os: "windows" });
    await using screen = await renderView();

    await vi.waitFor(() => expect(screen.charts()).toContain("4 cores"));
    expect(screen.charts()).not.toContain("Load per core");
    expect(screen.sections()).toContain("CPU");
  });

  it.each<[MachineVerdictReason["rule"], string, string]>([
    ["cpu", "CPU & load", "CPU"],
    ["load", "CPU & load", "Load per core"],
    ["memory", "Memory", "Memory"],
    ["memoryPressure", "Memory", "Memory"],
    ["gpuUtil", "GPU", "GPU"],
    ["gpuVram", "GPU", "GPU"],
  ])("marks the section and graph the %s rule tripped", async (rule, section, chart) => {
    using _setup = setup({ indicator: { verdict: "stressed", reason: reason(rule) }, gpus: [GPU] });
    await using screen = await renderView();

    await vi.waitFor(() => expect(screen.tripped()).toEqual([section]));
    expect(screen.trippedCharts()).toEqual([chart]);
  });

  it("streams the tick with the range as history, and re-keys on each toggle", async () => {
    using _setup = setup();
    await using screen = await renderView();
    await vi.waitFor(() => expect(live()).toEqual(["machine:1000:900000"]));

    await screen.getByRole("button", { name: "1 h" }).click();
    await vi.waitFor(() => expect(live()).toEqual(["machine:1000:3600000"]));

    await screen.getByRole("button", { name: "5 s" }).click();
    await vi.waitFor(() => expect(live()).toEqual(["machine:5000:3600000"]));
  });

  it("holds the GPU flag across tick and range re-keys whose fresh streams have no sample", async () => {
    using _setup = setup({ gpus: [GPU] });
    await using screen = await renderView();
    await vi.waitFor(() => expect(gpuFlags()).toContain(true));

    // A re-keyed stream starts without a sample; the flag must not fall back to unknown.
    state.snapshot = unsampled();
    await screen.getByRole("button", { name: "1 h" }).click();
    await vi.waitFor(() => expect(live()).toEqual(["machine:1000:3600000"]));
    await screen.getByRole("button", { name: "5 s" }).click();
    await vi.waitFor(() => expect(live()).toEqual(["machine:5000:3600000"]));

    // Unknown until the first sample, then known for good: the process stream opens once.
    const flags = gpuFlags();
    const first = flags.indexOf(true);
    expect(flags.slice(0, first).every((hasGpu) => hasGpu === null)).toBe(true);
    expect(flags.slice(first).every((hasGpu) => hasGpu === true)).toBe(true);
    expect(state.lists.every((lists) => lists.unavailable === null)).toBe(true);
    expect(screen.sections()).toContain("GPU");
  });

  it("renders the overview, graphs and grids only when a value they draw changes", async () => {
    using _setup = setup();
    await using screen = await renderView();
    await vi.waitFor(() => expect(screen.detail("CPU & load")).toBe("25% · 0.5/core"));
    const cpu = screen.detail("CPU & load");
    const memory = screen.detail("Memory");
    const before = renders();

    const next = snapshot();
    await screen.push({
      ...next,
      sequence: 2,
      totals: { ...next.totals!, cpuUtilization: 0.75, memoryAvailableBytes: 8 * GIB },
      sample: { perCore: [90, 80, 70, 60] },
    });

    await vi.waitFor(() => expect(screen.detail("CPU & load")).not.toBe(cpu));
    expect(screen.detail("CPU & load")).toBe("75% · 0.5/core");
    expect(screen.detail("Memory")).not.toBe(memory);
    expect(renders()).toEqual(before);
  });

  it("draws the GPU graph once a sample shows a readable GPU", async () => {
    using _setup = setup();
    await using screen = await renderView();
    await vi.waitFor(() => expect(screen.charts()).toContain("4 cores"));
    expect(screen.sections()).not.toContain("GPU");

    await screen.push(snapshot([GPU]));

    await vi.waitFor(() => expect(screen.sections()).toContain("GPU"));
    expect(screen.charts()).toContain("VRAM");
  });

  it("closes the machine and process streams while the tab is hidden, keeping the lists", async () => {
    using _setup = setup({ gpus: [GPU] });
    await using screen = await renderView();
    await vi.waitFor(() => expect(state.lists.at(-1)?.hasGpu).toBe(true));
    expect(live()).toEqual(["machine:1000:900000"]);

    await setTabVisible(false);

    await vi.waitFor(() => expect(live()).toEqual([]));
    // No GPU flag closes the process stream; the drawn graphs stay.
    expect(state.lists.at(-1)?.hasGpu).toBeNull();
    expect(screen.sections()).toContain("GPU");

    await setTabVisible(true);

    await vi.waitFor(() => expect(live()).toEqual(["machine:1000:900000"]));
    await vi.waitFor(() => expect(state.lists.at(-1)?.hasGpu).toBe(true));
    // Mounted once throughout, so the process list's sort and columns survive.
    expect(state.listMounts).toBe(1);
  });

  it.each<[string, () => void, { hasGpu: boolean | null; unavailable: string | null }]>([
    [
      "waits without a reason before the first sample",
      () => (state.snapshot = unsampled()),
      { hasGpu: null, unavailable: null },
    ],
    [
      "passes false for a sample without a readable GPU",
      () => (state.snapshot = snapshot([{ ...GPU, status: "unavailable" }])),
      { hasGpu: false, unavailable: null },
    ],
    [
      "passes the stream's error when it fails before any sample",
      () => (state.machineError = new Error("stream closed")),
      { hasGpu: null, unavailable: "stream closed" },
    ],
  ])("%s", async (_name, arrange, expected) => {
    using _setup = setup();
    arrange();
    await using screen = await renderView();
    await expect.element(screen.getByRole("heading", { name: "Studio" })).toBeVisible();
    await vi.waitFor(() => expect(state.lists.at(-1)).toEqual(expected));
    expect(gpuFlags()).not.toContain(true);
  });

  it("opens no stream for an unreachable machine", async () => {
    using _setup = setup({
      indicator: { verdict: "unknown", unreachable: true, lastSeen: { verdict: "ok", ageMs: 1 } },
    });
    await using screen = await renderView();

    await expect.element(screen.getByRole("heading", { name: "Studio" })).toBeVisible();
    expect(state.requested.size).toBe(0);
    expect(screen.sections()).toEqual([]);
    expect(state.lists.at(-1)).toEqual({ hasGpu: null, unavailable: "Machine unreachable" });
  });

  describe("terminal", () => {
    it("is hidden without terminal access, even with a running shell", async () => {
      using _setup = setup({ sessions: [{ state: { status: "running" } }] });
      await using screen = await renderView();

      await vi.waitFor(() => expect(screen.sections()).toContain("CPU & load"));
      expect(screen.getByRole("button", { name: "Open terminal" }).query()).toBeNull();
      expect(screen.viewport()).toBeNull();
    });

    it("opens the machine terminal in the home directory", async () => {
      using _setup = setup({ scopes: ["terminal:operate"] });
      await using screen = await renderView();
      expect(screen.viewport()).toBeNull();

      await screen.getByRole("button", { name: "Open terminal" }).click();

      await vi.waitFor(() => expect(screen.viewport()).not.toBeNull());
      expect(screen.viewport()?.dataset).toMatchObject({
        thread: "machine-terminal",
        terminal: "default",
        cwd: "/home/studio",
        autofocus: "true",
      });
      expect(screen.sections()).toContain("Terminal");
      expect(screen.getByRole("button", { name: "Open terminal" }).query()).toBeNull();
    });

    it("opens in the server's cwd when an older server sends no home directory", async () => {
      using _setup = setup({ scopes: ["terminal:operate"], homeDirectory: null });
      await using screen = await renderView();

      await screen.getByRole("button", { name: "Open terminal" }).click();

      await vi.waitFor(() => expect(screen.viewport()?.dataset.cwd).toBe("/srv/t3"));
    });

    it.each([
      ["reopens a shell still running", [{ state: { status: "running" } }], true],
      ["stays closed for an exited shell", [{ state: { status: "exited" } }], false],
      ["stays closed with no known shell", null, false],
    ] as const)("%s on mount", async (_name, sessions, open) => {
      using _setup = setup({ scopes: ["terminal:operate"], sessions });
      await using screen = await renderView();

      await vi.waitFor(() => expect(screen.sections()).toContain("CPU & load"));
      expect(screen.viewport() !== null).toBe(open);
      expect(screen.getByRole("button", { name: "Open terminal" }).query() === null).toBe(open);
      // A reattached shell leaves focus where the user had it.
      if (open) expect(screen.viewport()?.dataset.autofocus).toBe("false");
    });

    it.each([
      ["Hide terminal", false],
      ["Exit shell", false],
      ["End session", true],
    ] as const)("unmounts on %s and offers Open terminal again", async (button, closesSession) => {
      using _setup = setup({
        scopes: ["terminal:operate"],
        sessions: [{ state: { status: "running" } }],
      });
      await using screen = await renderView();
      await vi.waitFor(() => expect(screen.viewport()).not.toBeNull());

      await screen.getByRole("button", { name: button }).click();

      await vi.waitFor(() => expect(screen.viewport()).toBeNull());
      expect(screen.sections()).not.toContain("Terminal");
      // The shell may still be running, but the user's choice wins over reopening it.
      await expect.element(screen.getByRole("button", { name: "Open terminal" })).toBeVisible();
      // Only End session closes the PTY; hiding detaches and the next visit reattaches.
      expect(state.commands).toEqual(
        closesSession
          ? [
              {
                label: "terminal close",
                input: {
                  environmentId,
                  input: {
                    threadId: "machine-terminal",
                    terminalId: "default",
                    deleteHistory: true,
                  },
                },
              },
            ]
          : [],
      );
    });
  });

  describe("focused on a thread", () => {
    const thread = ThreadId.make("thread-1");
    const lastFocus = () => state.focuses.at(-1);

    it("passes the server's lineage, the thread first, to the lists, and clears on request", async () => {
      using _setup = setup();
      state.lineage = { threadIds: [thread, "child-1", "child-2"] };
      const onClearFocus = vi.fn();
      await using screen = await renderView({ focusThreadId: thread, onClearFocus });
      await expect.element(screen.getByRole("button", { name: "Clear focus" })).toBeVisible();
      expect(lastFocus()).toEqual([thread, "child-1", "child-2"]);
      expect(state.threadResourceRequests.every((id) => id === thread)).toBe(true);
      await screen.getByRole("button", { name: "Clear focus" }).click();
      expect(onClearFocus).toHaveBeenCalledOnce();
    });

    it.each([
      { label: "an older server's answer without threadIds", lineage: {} },
      { label: "no answer yet", lineage: null },
    ])("focuses just the thread with $label", async ({ lineage }) => {
      using _setup = setup();
      state.lineage = lineage;
      await using screen = await renderView({ focusThreadId: thread, onClearFocus: () => {} });
      await expect.element(screen.getByRole("button", { name: "Clear focus" })).toBeVisible();
      expect(lastFocus()).toEqual([thread]);
    });

    it("is unfocused without a focus thread, reading no thread resources", async () => {
      using _setup = setup();
      await using screen = await renderView();
      await expect.element(screen.getByRole("link", { name: "All machines" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Clear focus" }).elements()).toHaveLength(0);
      expect(state.focuses.length).toBeGreaterThan(0);
      expect(state.focuses.every((focus) => focus === null)).toBe(true);
      expect(state.threadResourceRequests).toEqual([]);
    });
  });
});
