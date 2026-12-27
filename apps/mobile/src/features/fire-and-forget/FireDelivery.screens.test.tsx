import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  FireDeliveryId,
  ThreadId,
  type FireDelivery,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Alert, type AlertButton } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import * as remoteEnvRegistry from "../../state/use-remote-environment-registry";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { FireAndForgetHost } from "./FireAndForgetHost";
import { FireResultToast } from "./FireDelivery";
import {
  dismissFireResult,
  dismissFireToast,
  pendingFireResultsAtom,
  showFireToast,
} from "./fireAndForgetRuntime";
import { fireTargetsAtom, moveFire } from "./fireEnvironment";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-build-box");
const ORIGIN_1 = { environmentId: ENV, threadId: ThreadId.make("thread-fire-origin-1") };
const ORIGIN_2 = { environmentId: ENV, threadId: ThreadId.make("thread-fire-origin-2") };
const TARGET_1 = {
  environmentId: ENV,
  threadId: ThreadId.make("thread-target-1"),
  title: "Mobile builds to iPhone",
};
const TARGET_2 = {
  environmentId: ENV,
  threadId: ThreadId.make("thread-target-2"),
  title: "Desktop polish",
};

function makeDelivery(
  id: string,
  to: typeof TARGET_1,
  candidates?: ReadonlyArray<typeof TARGET_1>,
): FireDelivery {
  return {
    id: FireDeliveryId.make(id),
    kind: "continue",
    state: "sent",
    to,
    ...(candidates ? { candidates } : {}),
  } as unknown as FireDelivery;
}

function makeFiredThread(deliveries: ReadonlyArray<FireDelivery>): OrchestrationV2ThreadShell {
  return {
    id: ORIGIN_1.threadId,
    fired: {
      deliveries,
    },
  } as unknown as OrchestrationV2ThreadShell;
}

const roots: Array<{ unmount: () => void; container: HTMLDivElement }> = [];
const cleanups: Array<() => void> = [];

function setDerivedAtom<Value>(atom: Atom.Atom<Value>, value: Value) {
  const node = appAtomRegistry.ensureNode(atom);
  node.setInitialValue(value);
  cleanups.push(appAtomRegistry.mount(atom));
  return node;
}

async function renderWithRegistry(
  element: React.ReactNode,
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push({ unmount: () => root.unmount(), container });
  await act(async () => {
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{element}</AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => entry.unmount());
    entry.container.remove();
  }
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
  appAtomRegistry.set(pendingFireResultsAtom, []);
  appAtomRegistry
    .ensureNode(fireTargetsAtom)
    .setInitialValue({ targets: [], ready: true, preferred: null });
  dismissFireToast();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("FireResultToast and FireAndForgetHost top toasts", () => {
  it("renders single-destination Move to and Open inline without ToastExpansion and pauses the 4.5s timer while moving", async () => {
    vi.useFakeTimers();
    const alerts: Array<{
      readonly title: string | null | undefined;
      readonly buttons?: ReadonlyArray<AlertButton>;
    }> = [];
    vi.spyOn(Alert, "alert").mockImplementation((title, _message, buttons) => {
      alerts.push({ title, buttons });
    });
    vi.spyOn(remoteEnvRegistry, "useSavedEnvironmentLabels").mockReturnValue(
      new Map([[ENV, "build-box"]]),
    );
    setDerivedAtom(fireTargetsAtom, {
      targets: [{ environmentId: ENV, method: "fire.send" }],
      ready: true,
      preferred: ENV,
    });
    vi.spyOn(moveFire, "permissionAtom").mockReturnValue(Atom.make(true));
    vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(
      Atom.make({
        source: makeFiredThread([makeDelivery("del-1", TARGET_1, [TARGET_2])]),
      }) as never,
    );
    appAtomRegistry.set(pendingFireResultsAtom, [ORIGIN_1]);

    const onOpen = vi.fn();
    const dom = await renderWithRegistry(<FireResultToast onOpen={onOpen} />);

    const headerRow = dom.querySelector<HTMLElement>('[data-testid="toast-header-row"]');
    const actionsCluster = dom.querySelector<HTMLElement>('[data-testid="toast-actions"]');
    const moveButton = dom.querySelector<HTMLElement>('[role="button"][aria-label="Move to"]');
    const openButton = dom.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(headerRow).not.toBeNull();
    expect(actionsCluster).not.toBeNull();
    expect(moveButton).not.toBeNull();
    expect(openButton).not.toBeNull();
    expect(headerRow!.contains(actionsCluster!)).toBe(true);
    expect(actionsCluster!.contains(moveButton!)).toBe(true);
    expect(actionsCluster!.contains(openButton!)).toBe(true);
    expect(headerRow!.textContent).toContain("Mobile builds to iPhone");
    expect(headerRow!.textContent).toContain("build-box");
    expect(dom.querySelector('[data-testid="toast-stacked-actions"]')).toBeNull();
    expect(dom.querySelector('[data-testid="toast-expansion"]')).toBeNull();

    await act(async () => {
      moveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.title).toBe("Move to");

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(appAtomRegistry.get(pendingFireResultsAtom)).toEqual([ORIGIN_1]);

    const cancelButton = alerts[0]?.buttons?.find((btn) => btn.style === "cancel");
    await act(async () => {
      cancelButton?.onPress?.();
    });

    await act(async () => {
      vi.advanceTimersByTime(4_499);
    });
    expect(appAtomRegistry.get(pendingFireResultsAtom)).toEqual([ORIGIN_1]);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(appAtomRegistry.get(pendingFireResultsAtom)).toEqual([]);
  });

  it("advances cleanly to the next pending result when the first is dismissed and opens its destination", async () => {
    vi.spyOn(remoteEnvRegistry, "useSavedEnvironmentLabels").mockReturnValue(
      new Map([[ENV, "build-box"]]),
    );
    vi.spyOn(moveFire, "permissionAtom").mockReturnValue(Atom.make(false));
    vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockImplementation(((
      ref: typeof ORIGIN_1,
    ) =>
      Atom.make({
        source:
          ref === ORIGIN_1
            ? makeFiredThread([makeDelivery("del-1", TARGET_1)])
            : makeFiredThread([makeDelivery("del-2", TARGET_2)]),
      })) as never);
    appAtomRegistry.set(pendingFireResultsAtom, [ORIGIN_1, ORIGIN_2]);

    const onOpen = vi.fn();
    const dom = await renderWithRegistry(<FireResultToast onOpen={onOpen} />);
    expect(dom.textContent).toContain("Mobile builds to iPhone");

    await act(async () => {
      dismissFireResult(ORIGIN_1);
    });

    expect(dom.textContent).toContain("Desktop polish");
    const openSecond = dom.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(openSecond).not.toBeNull();
    await act(async () => {
      openSecond!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledWith(
      `/threads/${encodeURIComponent(ENV)}/${encodeURIComponent(TARGET_2.threadId)}`,
    );
    expect(appAtomRegistry.get(pendingFireResultsAtom)).toEqual([]);
  });

  it("renders FireAndForgetHost fire toasts with inline Open beside description", async () => {
    showFireToast({
      message: "Note queued on build-box",
      description: "Check mobile toast layout",
      deepLink: "/threads/env-1/t-1",
    });

    const onOpen = vi.fn();
    const dom = await renderWithRegistry(<FireAndForgetHost onOpen={onOpen} />);

    const headerRow = dom.querySelector<HTMLElement>('[data-testid="toast-header-row"]');
    const openButton = dom.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(headerRow).not.toBeNull();
    expect(openButton).not.toBeNull();
    expect(headerRow!.contains(openButton!)).toBe(true);
    expect(headerRow!.textContent).toContain("Note queued on build-box");
    expect(headerRow!.textContent).toContain("Check mobile toast layout");
    expect(dom.querySelector('[data-testid="toast-stacked-actions"]')).toBeNull();

    await act(async () => {
      openButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledWith("/threads/env-1/t-1");
    expect(dom.querySelector('[role="button"][aria-label="Open"]')).toBeNull();
  });

  it("keeps multi-destination FireResultToast compact with per-row Open and Move to actions", async () => {
    vi.spyOn(remoteEnvRegistry, "useSavedEnvironmentLabels").mockReturnValue(
      new Map([[ENV, "build-box"]]),
    );
    setDerivedAtom(fireTargetsAtom, {
      targets: [{ environmentId: ENV, method: "fire.send" }],
      ready: true,
      preferred: ENV,
    });
    vi.spyOn(moveFire, "permissionAtom").mockReturnValue(Atom.make(true));
    vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(
      Atom.make({
        source: makeFiredThread([
          makeDelivery("del-1", TARGET_1, [TARGET_2]),
          makeDelivery("del-2", TARGET_2),
        ]),
      }) as never,
    );
    appAtomRegistry.set(pendingFireResultsAtom, [ORIGIN_1]);

    const onOpen = vi.fn();
    const dom = await renderWithRegistry(<FireResultToast onOpen={onOpen} />);

    expect(dom.textContent).toContain("Fire and forget");
    expect(dom.querySelector('[data-testid="toast-expansion"]')).not.toBeNull();
    const openFirst = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label="Open Mobile builds to iPhone"]',
    );
    const moveFirst = dom.querySelector<HTMLElement>('[role="button"][aria-label="Move to"]');
    expect(openFirst).not.toBeNull();
    expect(moveFirst).not.toBeNull();

    await act(async () => {
      openFirst!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledWith(
      `/threads/${encodeURIComponent(ENV)}/${encodeURIComponent(TARGET_1.threadId)}`,
    );
  });
});
