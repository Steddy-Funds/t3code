import { RegistryContext } from "@effect/atom-react";
import type { OutageMachine } from "@t3tools/client-runtime/provider-outages";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { environmentPresentations } from "../../state/presentation";
import { useSettledOutageDismissals } from "../../state/providerOutages";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarOutageNotice } from "./SidebarOutageNotice";

const signIn: ProviderOutage = {
  kind: "sign_in",
  since: "2026-07-24T12:00:00.000Z",
  message: "401 Unauthorized",
};

const machine = (
  label: string,
  outages: ReadonlyArray<ProviderOutage>,
  { driver = "codex", endpoint }: { driver?: string; endpoint?: string } = {},
): OutageMachine => ({
  environmentId: EnvironmentId.make(label),
  label,
  connected: true,
  providers: [
    {
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      displayName: driver === "codex" ? "Codex" : driver,
      setup: { canAuthenticate: true, canInstall: true },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "unknown", ...(endpoint ? { endpoint } : {}) },
      checkedAt: "2026-07-24T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      outages,
    },
  ],
});

function Sidebar() {
  useSettledOutageDismissals();
  return <SidebarOutageNotice />;
}

function reloadedWith(
  machines: ReadonlyArray<OutageMachine>,
  { mayCheck = true }: { mayCheck?: boolean } = {},
) {
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentPresentations.outageMachinesAtom, machines],
      ...machines.map(
        ({ environmentId }) =>
          [
            environmentSession.sessionStateAtom(environmentId),
            AsyncResult.success({
              authenticated: true,
              scopes: [mayCheck ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope],
            }),
          ] as const,
      ),
    ],
  });
  return (
    <RegistryContext value={registry} key={JSON.stringify(machines)}>
      <SidebarProvider>
        <Sidebar />
      </SidebarProvider>
    </RegistryContext>
  );
}

describe("SidebarOutageNotice", () => {
  it("stays dismissed for the outage, also on a machine that joins it, and shows the next one", async () => {
    localStorage.clear();
    await using screen = await render(reloadedWith([machine("studio", [signIn])]));
    const card = screen.getByRole("region", { name: "Codex is signed out" });
    await expect.element(card.getByText("All models on studio")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Sign in" })).toBeVisible();

    await card.getByRole("button", { name: "Dismiss notice" }).click();
    await expect.element(card).not.toBeInTheDocument();
    await screen.rerender(reloadedWith([machine("studio", [signIn]), machine("laptop", [signIn])]));
    await expect.element(card).not.toBeInTheDocument();

    await screen.rerender(reloadedWith([machine("studio", []), machine("laptop", [])]));
    const next = { ...signIn, since: "2026-07-25T12:00:00.000Z" };
    await screen.rerender(reloadedWith([machine("studio", [next])]));
    await expect.element(card).toBeVisible();
  });

  it("puts several outages in one card, folds what is past three and leaves out what isn't news", async () => {
    localStorage.clear();
    await using screen = await render(
      reloadedWith([
        machine("studio", [signIn]),
        ...["laptop", "attic", "den", "porch"].map((label) =>
          machine(label, [{ ...signIn, kind: "not_starting" }], { driver: `agent-${label}` }),
        ),
        machine("cellar", [{ ...signIn, kind: "key_budget" }], { driver: "metered" }),
        machine("loft", [{ ...signIn, kind: "switched_off" }], { driver: "paused" }),
      ]),
    );
    const card = screen.getByRole("region", { name: "5 can't run" });
    await expect.element(card).toBeVisible();
    const titles = card.getByText(/doesn't start$|is signed out$/);
    expect(titles.elements()).toHaveLength(3);
    await card.getByRole("button", { name: "Show 2 more" }).click();
    expect(titles.elements()).toHaveLength(5);
  });

  const atGateway = machine("studio", [{ ...signIn, model: "gpt-6.1", vendor: "codex" }], {
    endpoint: "https://gateway.example",
  });

  it("looks again once at a time and says when the model is still out", async () => {
    localStorage.clear();
    const answer = Promise.withResolvers<{ outages: ReadonlyArray<ProviderOutage> }>();
    using check = vi
      .spyOn(serverEnvironment.checkProviderOutages, "run")
      .mockReturnValue(Effect.promise(() => answer.promise));
    await using screen = await render(reloadedWith([atGateway]));
    const card = screen.getByRole("region", { name: "Codex needs a sign-in at gateway.example" });
    await card.getByRole("button", { name: "Check again" }).click();
    const checking = card.getByRole("button", { name: "Checking" });
    await expect.element(checking).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(checking, { force: true });
    expect(check.mock.calls.map(([, input]) => input)).toEqual([
      { environmentId: "studio", input: { instanceId: "codex", model: "gpt-6.1" } },
    ]);
    await act(() => answer.resolve({ outages: [signIn] }));
    await expect.element(card.getByText("Checked just now")).toBeVisible();
  });

  it("starts no check on a connection that may not", async () => {
    localStorage.clear();
    using check = vi.spyOn(serverEnvironment.checkProviderOutages, "run");
    await using screen = await render(reloadedWith([atGateway], { mayCheck: false }));
    const button = screen.getByRole("button", { name: "Check again" });
    await expect.element(button).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button, { force: true });
    expect(check).not.toHaveBeenCalled();
  });
});
