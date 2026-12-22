import { RegistryContext } from "@effect/atom-react";
import type { MachineIndicator } from "@t3tools/client-runtime/state/machineIndicator";
import type { MachineProcessTable } from "@t3tools/client-runtime/state/machineProcessFrames";
import {
  type Claim,
  ClaimId,
  EnvironmentId,
  type GpuDeviceSample,
  type MachineStatusSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { type Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  indicator: null as unknown as MachineIndicator,
  processes: null as unknown as MachineProcessTable,
  snapshot: null as unknown as MachineStatusSnapshot,
  canReadDiagnostics: true,
  config: null as unknown,
  threads: [] as unknown[],
  dispatch: vi.fn(),
  release: vi.fn(),
  /** Live atoms currently mounted, by "machine:<intervalMs|verdict>" or "processes:<intervalMs>:<top>". */
  mounted: new Set<string>(),
  /** Every subscription key ever requested, mounted or not. */
  requested: new Set<string>(),
}));

vi.mock("react-native", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View: Box,
    ScrollView: Box,
    Platform: { OS: "ios" },
    Pressable: (props: {
      accessibilityLabel?: string;
      onPress: () => void;
      children?: ReactNode;
    }) => (
      <button type="button" aria-label={props.accessibilityLabel} onClick={props.onPress}>
        {props.children}
      </button>
    ),
  };
});
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Path: (props: { d: string }) => <path d={props.d} />,
}));
vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));
vi.mock("../ui/Sheet", () => ({
  Sheet: (props: {
    title: string;
    subtitle?: string;
    onClose: () => void;
    children?: ReactNode;
  }) => (
    <section aria-label={props.title}>
      <button type="button" onClick={props.onClose}>
        Close
      </button>
      <small>{props.subtitle}</small>
      {props.children}
    </section>
  ),
}));
vi.mock("../ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/SegmentedControl", () => ({
  SegmentedControl: (props: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) =>
    props.options.map((option) => (
      <button key={option.value} type="button" onClick={() => props.onSelect(option.value)}>
        {option.label}
      </button>
    )),
}));
vi.mock("../ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock(import("../EnvironmentMachineSymbol"), async (original) => ({
  ...(await original()),
  EnvironmentMachineSymbol: () => <i data-symbol="machine" />,
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ dispatch: harness.dispatch }),
}));
vi.mock("../../lib/appState", () => ({
  useAppActive: () => true,
  useReduceMotionEnabled: () => false,
}));
vi.mock("./stressColor", () => ({ useMachineStressColor: () => "#f00" }));
vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const presentation = Atom.make({ entry: { target: { label: "Studio" } } });
  return {
    environmentPresentations: { presentationAtom: () => presentation },
    environmentIdentitiesAtom: Atom.make([
      { environmentId: "machine-a", label: "Studio" },
      { environmentId: "machine-b", label: "Builder" },
    ]),
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const config = Atom.make(() => harness.config);
  return { serverEnvironment: { configValueAtom: () => config } };
});
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) =>
    scope === "diagnostics:read" && harness.canReadDiagnostics,
}));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const threads = Atom.make(() => harness.threads);
  return { environmentThreadShells: { environmentThreadsAtom: () => threads } };
});
vi.mock("../../state/compute", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const none = Atom.make(AsyncResult.initial());
  return { allSandboxesAtom: () => none, computeEnvironment: {} };
});
vi.mock("../../state/entities", () => ({ useQuietThreadShellSelector: () => null }));
vi.mock("../../state/tokenBurnRates", () => ({ useEnvironmentBurnRate: () => 0 }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.release }));
vi.mock("../../state/machineResources", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const indicator = Atom.make(() => harness.indicator);
  const permitted = Atom.make(true);
  const atoms = new Map<string, Atom.Atom<unknown>>();
  const tracked = (key: string, value: () => unknown) => {
    harness.requested.add(key);
    let atom = atoms.get(key);
    if (!atom) {
      atom = Atom.make((get) => {
        harness.mounted.add(key);
        get.addFinalizer(() => harness.mounted.delete(key));
        return AsyncResult.success(value());
      });
      atoms.set(key, atom);
    }
    return atom;
  };
  return {
    machineIndicator: {
      machineIndicatorAtom: () => indicator,
      machineCapableAtom: () => permitted,
    },
    machineResources: {
      machine: (_id: string, input?: { intervalMs: number }) =>
        tracked(`machine:${input?.intervalMs ?? "verdict"}`, () => harness.snapshot),
      machineProcesses: (_id: string, input: { intervalMs: number; top?: number }) =>
        tracked(`processes:${input.intervalMs}:${input.top}`, () => harness.processes),
      releaseClaim: { permissionAtom: () => permitted },
      nodePower: { permissionAtom: () => permitted },
    },
  };
});

import { selectWorkspaceDetail } from "../../features/layout/workspace/workspace-detail-selection";
import { makeRawThreadShell } from "../../test-fixtures";
import { MachineSymbolButton } from "./MachineSymbolButton";
import { useMachineHeaderAction } from "./useMachineHeaderAction";

const SNAPSHOT: MachineStatusSnapshot = {
  sequence: 1,
  verdict: "ok",
  verdictAgeMs: 0,
  reason: null,
  sampleAgeMs: 0,
  totals: null,
};
const TOTALS: NonNullable<MachineStatusSnapshot["totals"]> = {
  cpuUtilization: 0.2,
  cpuCount: 8,
  load: { one: 1, five: 1, fifteen: 1 },
  memoryTotalBytes: 16 * 1024 ** 3,
  memoryAvailableBytes: 8 * 1024 ** 3,
  swapTotalBytes: 0,
  swapUsedBytes: 0,
  memoryPressure: null,
};
const GPU: GpuDeviceSample = {
  id: "gpu-0",
  name: "RTX 4090",
  vendor: "nvidia",
  status: "active",
  sharedMemory: false,
  utilPercent: 37,
  vramTotalBytes: 24 * 1024 ** 3,
  vramUsedBytes: 6 * 1024 ** 3,
};
const environmentId = EnvironmentId.make("machine-a");
const LIVE_KEYS = ["machine:1000", "machine:verdict", "processes:2000:5"];

const table = (rows: MachineProcessTable["rows"]): MachineProcessTable => ({
  generation: 1,
  sequence: 1,
  sampleAgeMs: 0,
  source: "t3",
  rows,
  truncated: 0,
});
const T3_SERVER = table([
  {
    key: 1,
    pid: 100,
    ppid: 1,
    startTimeMs: 0,
    name: "t3-server",
    user: "",
    command: "node t3",
    cpu: 12,
    rss: 1024 ** 3,
  },
]);

function setup(
  indicator: Partial<MachineIndicator> = {},
  processes = T3_SERVER,
  { snapshot = SNAPSHOT, canReadDiagnostics = true } = {},
) {
  harness.snapshot = snapshot;
  harness.canReadDiagnostics = canReadDiagnostics;
  harness.indicator = {
    show: true,
    verdict: "ok",
    unreachable: false,
    lastSeen: null,
    reason: null,
    ...indicator,
  };
  harness.processes = processes;
  harness.config = null;
  harness.threads = [];
  harness.mounted.clear();
  harness.requested.clear();
  harness.dispatch.mockClear();
  harness.release.mockClear();
}

function HeaderHarness() {
  const { action, sheet } = useMachineHeaderAction(environmentId);
  return (
    <>
      {action ? (
        <button
          type="button"
          aria-label={action.accessibilityLabel}
          data-tint={action.tintColor ?? ""}
          onClick={action.onPress}
        />
      ) : null}
      {sheet}
    </>
  );
}

const SURFACES = {
  "the machine symbol button": () => (
    <MachineSymbolButton
      environmentId={environmentId}
      label="Studio"
      kind="server"
      size={16}
      tintColorClassName="text-foreground"
    />
  ),
  "the thread header action": () => <HeaderHarness />,
} as const;
type Surface = keyof typeof SURFACES;

async function renderSurface(surface: Surface) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={AtomRegistry.make()}>
        {SURFACES[surface]()}
      </RegistryContext.Provider>,
    ),
  );
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => (element.getAttribute("aria-label") ?? element.textContent) === label,
    ) ?? null;
  return {
    container,
    button,
    tap: (label: string) =>
      act(async () => {
        const element = button(label);
        if (!element) throw new Error(`no ${label} button`);
        element.click();
      }),
    sheet: () => container.querySelector('section[aria-label="Studio"]'),
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

const OPEN = "Studio machine resources";
const liveKeys = () => [...harness.mounted].toSorted();

describe.each(Object.keys(SURFACES) as Surface[])("%s", (surface) => {
  it("subscribes to the live streams only while its sheet is open", async () => {
    setup();
    await using screen = await renderSurface(surface);
    expect(screen.sheet()).toBeNull();
    expect(harness.requested.size).toBe(0);

    await screen.tap(OPEN);
    expect(screen.sheet()).not.toBeNull();
    expect(liveKeys()).toEqual(LIVE_KEYS);

    await screen.tap("Close");
    expect(screen.sheet()).toBeNull();
    await vi.waitFor(() => expect(liveKeys()).toEqual([]));
  });

  it("offers nothing to tap for a machine that doesn't serve the verdict", async () => {
    setup({ show: false });
    await using screen = await renderSurface(surface);

    expect(screen.button(OPEN)).toBeNull();
    expect(screen.sheet()).toBeNull();
    expect(harness.requested.size).toBe(0);
  });

  it("asks for the resource monitor when the process table is empty", async () => {
    setup({}, table([]));
    await using screen = await renderSurface(surface);

    await screen.tap(OPEN);

    expect(screen.sheet()?.textContent).toContain("Process list needs the resource monitor");
  });

  it("opens no process stream without diagnostics access", async () => {
    setup({}, T3_SERVER, { canReadDiagnostics: false });
    await using screen = await renderSurface(surface);

    await screen.tap(OPEN);

    expect(screen.sheet()).not.toBeNull();
    expect([...harness.requested].filter((key) => key.startsWith("processes:"))).toEqual([]);
    expect(liveKeys()).toEqual(["machine:1000", "machine:verdict"]);
    expect(screen.sheet()?.textContent).not.toContain("t3-server");
    expect(screen.sheet()?.textContent).not.toContain("resource monitor");
  });

  it("lists the top processes with diagnostics access", async () => {
    setup();
    await using screen = await renderSurface(surface);

    await screen.tap(OPEN);

    expect(screen.sheet()?.textContent).toContain("t3-server");
  });

  it("opens no live stream for an unreachable machine", async () => {
    setup({ verdict: "unknown", unreachable: true, lastSeen: { verdict: "ok", ageMs: 60_000 } });
    await using screen = await renderSurface(surface);

    await screen.tap(OPEN);

    expect(screen.sheet()).not.toBeNull();
    expect(harness.requested.size).toBe(0);
  });
});

describe("the thread header action", () => {
  it.each([
    ["stressed", "#f00"],
    ["ok", ""],
  ] as const)("takes the stress tint only while %s", async (verdict, tint) => {
    setup({ verdict });
    await using screen = await renderSurface("the thread header action");

    expect(screen.button(OPEN)?.getAttribute("data-tint")).toBe(tint);
  });
});

describe("the machine sheet GPU section", () => {
  const withTotals = (sample?: MachineStatusSnapshot["sample"]): MachineStatusSnapshot => ({
    ...SNAPSHOT,
    totals: TOTALS,
    ...(sample ? { sample } : {}),
  });

  it.each<[string, ReadonlyArray<GpuDeviceSample>, string]>([
    ["one device", [GPU], "GPU"],
    ["two devices", [GPU, { ...GPU, id: "gpu-1", name: "RTX 3060" }], "GPUs"],
  ])("renders with %s", async (_name, gpus, title) => {
    setup({}, T3_SERVER, { snapshot: withTotals({ perCore: [10], gpus }) });
    await using screen = await renderSurface("the machine symbol button");

    await screen.tap(OPEN);

    const text = screen.sheet()?.textContent ?? "";
    expect(text).toContain(title);
    for (const gpu of gpus) expect(text).toContain(gpu.name);
    expect(text).toContain("6.0 / 24.0 GiB");
    expect(text).toContain("37%");
  });

  it.each([
    ["an empty device list", withTotals({ perCore: [10], gpus: [] })],
    ["no gpus field", withTotals({ perCore: [10] })],
    ["no sample", withTotals()],
  ])("is absent with %s", async (_name, snapshot) => {
    setup({}, T3_SERVER, { snapshot });
    await using screen = await renderSurface("the machine symbol button");

    await screen.tap(OPEN);

    expect(screen.sheet()?.textContent).not.toMatch(/GPU|RTX/);
  });
});

describe("the machine sheet's switcher", () => {
  it("swaps one machine's streams for the list's, and back through a machine's card", async () => {
    setup({ verdict: "stressed" }, T3_SERVER, { snapshot: { ...SNAPSHOT, totals: TOTALS } });
    await using screen = await renderSurface("the machine symbol button");
    await screen.tap(OPEN);

    await screen.tap("All machines");
    const list = screen.container.querySelector('section[aria-label="Machines"]');
    expect(list?.textContent).toContain("2 stressed");
    expect(list?.textContent).toContain("Stressed · 2");
    await vi.waitFor(() =>
      expect(liveKeys()).toEqual(["machine:5000", "machine:verdict", "processes:5000:10"]),
    );

    const card = [...screen.container.querySelectorAll("button")].find((element) =>
      element.textContent?.startsWith("Builder"),
    );
    await act(async () => card?.click());
    expect(screen.container.querySelector('section[aria-label="Builder"]')).not.toBeNull();
    await vi.waitFor(() => expect(liveKeys()).toEqual(LIVE_KEYS));
  });
});

describe("all machines", () => {
  const openAll = async () => {
    const screen = await renderSurface("the machine symbol button");
    await screen.tap(OPEN);
    await screen.tap("All machines");
    const button = (text: string) =>
      [...screen.container.querySelectorAll("button")].find((element) =>
        (element.getAttribute("aria-label") ?? element.textContent)?.includes(text),
      ) ?? null;
    return { ...screen, press: (text: string) => act(async () => button(text)!.click()), button };
  };

  it("adds the machines up, with the cores of those it read", async () => {
    setup({}, T3_SERVER, {
      snapshot: { ...SNAPSHOT, totals: TOTALS, sample: { perCore: [10, 20, 30] } },
    });
    await using screen = await openAll();

    const text = screen.container.textContent;
    expect(text).toContain("2 of 2 reporting");
    expect(text).toContain("3.2 / 16 cores");
    expect(text).toContain("16.0 / 32.0 GiB");
    // No sandbox: neither its divider nor the note about one.
    expect(text).not.toMatch(/Sandboxes|Docker/);
  });

  it("counts a hub with two servers once, and lists the threads again under a kept confirm", async () => {
    const nodePower = {
      nodes: [
        { slot: "worker-1", state: "awake", held: false },
        { slot: "worker-2", state: "draining", held: false, note: "drain failed: no answer" },
      ],
      capUsd: 250,
      spentUsd: 84,
      capped: false,
    } as const;
    setup({}, T3_SERVER, { snapshot: { ...SNAPSHOT, nodePower } });
    harness.release.mockResolvedValue({
      _tag: "Success",
      value: { threads: ["Rebuild index"] },
    });
    await using screen = await openAll();
    const workers = () => screen.container.querySelector('section[aria-label="AWS workers"]');
    expect(workers()).toBeNull();

    // Both machines are servers of one hub, so both report its workers and its budget.
    await screen.press("AWS · 1 awake · 1 failed · $84.00");
    expect(workers()?.textContent).toContain("$84.00 of $250.00 this month");
    await screen.press("Sleep");
    expect(workers()?.textContent).toContain("Rebuild index");
    const close = () => act(async () => workers()!.querySelector("button")!.click());
    await close();
    expect(workers()).toBeNull();
    harness.release.mockResolvedValue({ _tag: "Success", value: { threads: ["Nightly sync"] } });
    await screen.press("AWS · 1 awake · 1 failed · $84.00");
    expect(workers()?.textContent).toContain("Nightly sync");
    expect(workers()?.textContent).not.toContain("Rebuild index");
  });
});

describe("the machine sheet's threads, buckets and claims", () => {
  const shell = makeRawThreadShell({
    id: ThreadId.make("thread-build"),
    title: "Rebuild index",
    status: "running",
  });
  const claim: Claim = {
    id: ClaimId.make("claim-1"),
    threadId: shell.id,
    target: { type: "process", pid: 48210, startTimeMs: 0 },
    createdAt: DateTime.makeUnsafe(0),
    createdBy: { type: "user" },
  };

  it("opens a running thread and closes the sheet", async () => {
    setup();
    harness.threads = [shell];
    await using screen = await renderSurface("the machine symbol button");
    await screen.tap(OPEN);

    await screen.tap("Rebuild indexWorking");

    expect(screen.sheet()).toBeNull();
    expect(harness.dispatch).toHaveBeenCalledWith(
      selectWorkspaceDetail({
        name: "Thread",
        params: { environmentId, threadId: shell.id },
      }),
    );
  });

  it("measures claims from the whole table and releases one", async () => {
    setup(
      {},
      {
        ...table([
          {
            ...T3_SERVER.rows[0]!,
            owner: { type: "claimed", claimId: claim.id, threadId: shell.id },
          },
        ]),
        source: "host",
        claims: [claim, { ...claim, id: ClaimId.make("claim-2"), measurable: false }],
      },
    );
    harness.threads = [shell];
    harness.config = {
      settings: { machineResources: { buckets: {} } },
      environment: { capabilities: { machineOwnership: true } },
    };
    await using screen = await renderSurface("the machine symbol button");
    await screen.tap(OPEN);

    expect(liveKeys()).toEqual([...LIVE_KEYS, "processes:5000:undefined"].toSorted());
    expect(screen.sheet()?.textContent).toContain("CPU 12% · Mem 1.0 G");
    expect(screen.sheet()?.textContent).toContain("CPU - · Mem -");

    await screen.tap("Remove claim PID 48210 + descendants");
    expect(harness.release).toHaveBeenCalledWith({ environmentId, input: { claimId: claim.id } });
  });
});
