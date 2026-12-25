import { RegistryContext } from "@effect/atom-react";
import type { OutageMachine } from "@t3tools/client-runtime/provider-outages";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentId,
  type GatewayLogin,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { environmentPresentations } from "../../state/presentation";
import { useSettledOutageDismissals } from "../../state/providerOutages";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

const signIn: ProviderOutage = {
  kind: "sign_in",
  since: "2026-07-24T12:00:00.000Z",
  message: "401 Unauthorized",
};

const machine = (
  label: string,
  outages: ReadonlyArray<ProviderOutage>,
  {
    driver = "codex",
    endpoint,
    auth = "unknown",
  }: { driver?: string; endpoint?: string; auth?: ServerProvider["auth"]["status"] } = {},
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
      auth: { status: auth, ...(endpoint ? { endpoint } : {}) },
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
  return (
    <div className="w-64">
      <SidebarChromeFooter isElectron={false} />
    </div>
  );
}

function reloadedWith(
  machines: ReadonlyArray<OutageMachine>,
  { mayCheck = true }: { mayCheck?: boolean } = {},
) {
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentPresentations.outageMachinesAtom, machines],
      ...machines.map(
        ({ environmentId, providers }) =>
          [serverEnvironment.providersValueAtom(environmentId), providers] as const,
      ),
      ...machines.map(
        ({ environmentId }) =>
          [
            environmentSession.sessionStateAtom(environmentId),
            AsyncResult.success({
              authenticated: true,
              scopes: [
                AuthProvidersManageScope,
                mayCheck ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
              ],
            }),
          ] as const,
      ),
    ],
  });
  for (const { environmentId } of machines)
    registry.mount(serverEnvironment.providersValueAtom(environmentId));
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

  it.each([
    {
      login: "missing",
      auth: "unauthenticated" as const,
      opened: (label: string) => `/welcome?setup=codex#agents:${label}`,
    },
    {
      login: "refused",
      auth: "authenticated" as const,
      opened: (label: string) => `/settings/providers?environmentId=${label}&instanceId=codex`,
    },
  ])(
    "signs in on the machine it names first when the login is $login, then names those still out",
    async ({ auth, opened }) => {
      localStorage.clear();
      const machines = (studio: ReadonlyArray<ProviderOutage>) =>
        reloadedWith([
          machine("studio", studio, { auth: studio.length > 0 ? auth : "authenticated" }),
          machine("laptop", [signIn], { auth }),
          machine("attic", [signIn], { auth }),
        ]);
      await using screen = await render(machines([signIn]), {
        router: "/settings/providers?environmentId=attic",
      });
      const card = screen.getByRole("region", { name: "Codex is signed out" });
      await expect.element(card.getByText("All models on studio, laptop, attic")).toBeVisible();
      await card.getByRole("button", { name: "Sign in" }).click();
      expect(screen.router?.latestLocation.href).toBe(opened("studio"));

      await screen.rerender(machines([]));
      await expect.element(card.getByText("All models on laptop, attic")).toBeVisible();
      await card.getByRole("button", { name: "Sign in" }).click();
      expect(screen.router?.latestLocation.href).toBe(opened("laptop"));
    },
  );

  const atGateway = machine(
    "studio",
    [
      {
        ...signIn,
        kind: "no_usable_login",
        message: "503 auth_unavailable",
        model: "gpt-6.1",
        vendors: ["codex"],
      },
    ],
    { endpoint: "https://gateway.example" },
  );

  it("looks again once at a time and says when the model is still out", async () => {
    localStorage.clear();
    const answer = Promise.withResolvers<{ outages: ReadonlyArray<ProviderOutage> }>();
    using check = vi
      .spyOn(serverEnvironment.checkProviderOutages, "run")
      .mockReturnValue(Effect.promise(() => answer.promise));
    await using screen = await render(reloadedWith([atGateway]));
    const card = screen.getByRole("region", { name: "No Codex login works at gateway.example" });
    await card.getByText("gpt-6.1 on studio").hover();
    await expect
      .element(
        screen.getByText(
          "The endpoint doesn't say why. It can be out of usage, signed out, or pausing after errors.",
        ),
      )
      .toBeVisible();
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

describe("a login at the gateway that needs the user", () => {
  const dashboardUrl = "https://dashboard.gateway.example/management.html#/oauth";
  const signedOut = (index: string, maskedLogin: string): GatewayLogin => ({
    vendor: "claude",
    maskedLogin,
    index,
    signInNeededSince: "2026-07-24T12:00:00.000Z",
  });
  const first = signedOut("1", "a…@example.com");
  const second = signedOut("2", "b…@example.com");
  const studio = (needingUser: ReadonlyArray<GatewayLogin> | null): OutageMachine => ({
    ...machine("studio", []),
    ...(needingUser === null
      ? {}
      : { gatewayLogins: { host: "gateway.example", dashboardUrl, needingUser } }),
  });

  it("names the login and opens the dashboard, and stays dismissed until it is signed in", async () => {
    localStorage.clear();
    await using screen = await render(reloadedWith([studio([first])]));
    const card = screen.getByRole("region", {
      name: "A Claude login needs a sign-in at gateway.example",
    });
    await expect.element(card.getByText("a…@example.com")).toBeVisible();
    await expect.element(card.getByText(/^Since /)).toBeVisible();
    const link = card.getByRole("link", { name: "Sign in" });
    await expect.element(link).toHaveAttribute("href", dashboardUrl);
    await expect.element(link).toHaveAttribute("target", "_blank");

    await card.getByRole("button", { name: "Dismiss notice" }).click();
    await expect.element(card).not.toBeInTheDocument();
    await screen.rerender(reloadedWith([studio(null)]));
    await screen.rerender(reloadedWith([studio([first])]));
    await expect.element(card).not.toBeInTheDocument();
    await screen.rerender(reloadedWith([studio([first, second])]));
    await expect.element(card.getByText("b…@example.com")).toBeVisible();

    await screen.rerender(reloadedWith([studio([])]));
    await expect.element(card).not.toBeInTheDocument();
    await screen.rerender(reloadedWith([studio([first])]));
    await expect.element(card.getByText("a…@example.com")).toBeVisible();
  });

  it("names several logins on hover, and offers no sign-in for a blocked one", async () => {
    localStorage.clear();
    const blocked: GatewayLogin = {
      vendor: "antigravity",
      maskedLogin: "c…@example.com",
      index: "3",
      hold: { reason: "terms", since: "2026-07-24T12:00:00.000Z" },
    };
    await using screen = await render(reloadedWith([studio([first, second, blocked])]));
    const card = screen.getByRole("region", { name: "2 need attention" });
    const several = card.getByText("2 Claude logins need a sign-in at gateway.example");
    await expect.element(several).toBeVisible();
    expect(page.getByText("b…@example.com").elements()).toHaveLength(0);
    await several.hover();
    await expect.element(page.getByText("a…@example.com")).toBeVisible();
    await expect.element(page.getByText("b…@example.com")).toBeVisible();

    await expect
      .element(card.getByText("Antigravity blocked a login over its terms"))
      .toBeVisible();
    await expect.element(card.getByText("c…@example.com")).toBeVisible();
    expect(card.getByRole("link", { name: "Sign in" }).elements()).toHaveLength(1);
  });
});
