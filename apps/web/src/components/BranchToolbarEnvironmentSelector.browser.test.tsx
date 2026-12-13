import { RegistryContext } from "@effect/atom-react";
import type { MachineIndicator } from "@t3tools/client-runtime/state/machineIndicator";
import { type Atom, AtomRegistry } from "effect/reactivity";
const state = vi.hoisted(() => ({ stressed: new Set<string>() }));

vi.mock(import("~/state/machineResources"), async () => {
  const { Atom } = await import("effect/reactivity");
  const atoms = new Map<string, Atom.Atom<MachineIndicator>>();
  return {
    machineIndicator: {
      machineIndicatorAtom: (environmentId: string) => {
        let atom = atoms.get(environmentId);
        if (!atom) {
          atom = Atom.make((): MachineIndicator => ({
            show: true,
            verdict: state.stressed.has(environmentId) ? "stressed" : "ok",
            unreachable: false,
            lastSeen: null,
            reason: null,
          }));
          atoms.set(environmentId, atom);
        }
        return atom;
      },
    } as never,
    machineResources: {} as never,
  };
});
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setPinnedSpy: vi.fn<(input: { environmentId: EnvironmentId; pinned: boolean }) => void>(),
}));

vi.mock(import("~/state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "thread.pin",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ]),
  } as never;
});

vi.mock(
  import("~/connection/catalog"),
  () =>
    ({
      environmentCatalog: { setPinned: {} },
    }) as never,
);

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async (input: { environmentId: EnvironmentId; pinned: boolean }) => {
    mocks.setPinnedSpy(input);
    return { _tag: "Success" as const };
  }) as never,
}));

import "~/index.css";
import { render } from "../../test/render";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";

const PRIMARY = EnvironmentId.make("env-primary");
const STUDIO = EnvironmentId.make("env-studio");
const VPS = EnvironmentId.make("env-vps");

function SelectorHarness({
  onEnvironmentChange,
}: {
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set([VPS]));
  mocks.setPinnedSpy.mockImplementation(({ environmentId, pinned }) => {
    setPinnedIds((current) => {
      const next = new Set(current);
      if (pinned) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  });
  const base: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];
  const availableEnvironments = base
    .map((env) => ({ ...env, pinned: pinnedIds.has(env.environmentId) }))
    .toSorted((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.environmentId === PRIMARY) return -1;
      if (right.environmentId === PRIMARY) return 1;
      return left.label.localeCompare(right.label);
    });

  return (
    <BranchToolbarEnvironmentSelector
      envLocked={false}
      environmentId={PRIMARY}
      availableEnvironments={availableEnvironments}
      onEnvironmentChange={onEnvironmentChange}
    />
  );
}

it("pins from an open selector without selecting or jumping rows, then reorders on reopen", async () => {
  mocks.setPinnedSpy.mockReset();
  const onEnvironmentChange = vi.fn();

  await using screen = await render(
    <SelectorHarness onEnvironmentChange={onEnvironmentChange} />,
    // Router is not used by the standalone selector control.
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: "Run on" });
  await trigger.click();

  const optionLabels = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim());

  await expect.poll(optionLabels).toEqual(["VPS", "This machine", "Studio"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  const pinStudio = document.querySelector<HTMLButtonElement>('button[title^="Pin Studio"]');
  expect(pinStudio).not.toBeNull();
  await userEvent.click(pinStudio!);

  // Pinning must not select the row, close the popup, or jump rows while the menu stays open.
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  expect(optionLabels()).toEqual(["VPS", "This machine", "Studio"]);

  await userEvent.keyboard("{Escape}");
  await trigger.click();

  await expect.poll(optionLabels).toEqual(["Studio", "VPS", "This machine"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  // Keyboard users can toggle pin on the highlighted row using the thread.pin shortcut.
  // Base UI focuses the highlighted row a moment after opening; keys sent before that only move focus.
  await expect.element(page.getByRole("option", { name: "This machine" })).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: "This machine" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(page.getByRole("option", { name: "VPS" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Alt>}{Shift>}p{/Shift}{/Alt}");
  expect(mocks.setPinnedSpy).toHaveBeenLastCalledWith({ environmentId: VPS, pinned: false });
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await trigger.click();
  await expect.poll(optionLabels).toEqual(["Studio", "This machine", "VPS"]);
});

const option = (id: string, label: string): EnvironmentOption => ({
  environmentId: EnvironmentId.make(id),
  projectId: null,
  label,
  isPrimary: id === "alpha",
  machine: "server",
});
const ENVIRONMENTS = [option("alpha", "Alpha"), option("beta", "Beta"), option("gamma", "Gamma")];

it("keeps machines in name order with one stressed, and the stressed one stays selectable", async () => {
  state.stressed = new Set(["beta"]);
  const onEnvironmentChange = vi.fn();
  await using screen = await render(
    <RegistryContext value={AtomRegistry.make()}>
      <BranchToolbarEnvironmentSelector
        envLocked={false}
        environmentId={EnvironmentId.make("alpha")}
        availableEnvironments={ENVIRONMENTS}
        onEnvironmentChange={onEnvironmentChange}
      />
    </RegistryContext>,
  );

  await userEvent.click(screen.getByRole("combobox", { name: "Run on" }));
  const options = page.getByRole("option");
  await expect.element(options.first()).toBeVisible();
  expect(options.all().map((item) => item.element().textContent)).toEqual([
    "Alpha",
    "Beta",
    "Gamma",
  ]);
  const beta = page.getByRole("option", { name: "Beta" });
  expect(beta.element().querySelector('svg[data-machine-icon="stressed"]')).not.toBeNull();
  await expect.element(beta).not.toHaveAttribute("aria-disabled", "true");

  await userEvent.click(beta);

  expect(onEnvironmentChange).toHaveBeenCalledExactlyOnceWith("beta");
});
