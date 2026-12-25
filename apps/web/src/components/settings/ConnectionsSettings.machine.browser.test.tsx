import { type AuthClientSession, AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { resetConfirmDialogForTests } from "~/confirmDialog";
import { authEnvironment } from "~/state/auth";
import { render, stubGlobal } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

interface FakeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string;
  readonly entry: { readonly enabled: boolean; readonly target: unknown };
  readonly connection: { readonly phase: string };
  readonly serverConfig: unknown;
}

const state = vi.hoisted(() => ({
  environments: [] as FakeEnvironment[],
  primaryId: null as string | null,
  scopes: new Set<string>(),
  clientSessions: null as AuthClientSession[] | null,
  revoked: [] as unknown[],
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: state.environments })) as never,
  useEnvironment: ((id: string | null) =>
    state.environments.find((environment) => environment.environmentId === id) ?? null) as never,
  usePrimaryEnvironment: (() =>
    state.environments.find((environment) => environment.environmentId === state.primaryId) ??
    null) as never,
  usePrimaryEnvironmentId: (() => state.primaryId) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
  readEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
  useEnvironmentSessionState: (() => ({ data: null, error: null, isPending: false })) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => ({
    data:
      state.clientSessions !== null &&
      atom ===
        authEnvironment.accessChanges({
          environmentId: state.primaryId as EnvironmentId,
          input: null,
        })
        ? {
            type: "snapshot",
            payload: { pairingLinks: [], clientSessions: state.clientSessions },
          }
        : null,
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => async (call: { input: unknown }) => {
    if (command === authEnvironment.revokeClient) state.revoked.push(call.input);
    if (command === authEnvironment.revokeOtherClients) state.revoked.push("others");
    return AsyncResult.success(1);
  }) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const idle = { status: "idle" };
  const updateStates = Atom.make(Array.from({ length: 16 }, () => idle));
  const updateState = Atom.make(idle);
  return {
    ...actual,
    environmentUpdateStatesAtom: (() => updateStates) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateStateAtom: (() => updateState) as never,
    } as never,
  };
});
vi.mock(import("~/state/desktopUpdate"), async (original) => ({
  ...(await original()),
  useDesktopUpdateState: (() => null) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  )) as never,
  SettingsSection: (({
    title,
    headerAction,
    children,
  }: {
    title: string;
    headerAction?: ReactNode;
    children: ReactNode;
  }) => (
    <section aria-label={title}>
      <header data-testid="section-header">{headerAction}</header>
      {children}
    </section>
  )) as never,
  SettingsRow: (({
    title,
    control,
    children,
  }: {
    title: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div data-testid="row">
      <h4>{title}</h4>
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./MachineResourcesSection"), async (original) => ({
  ...(await original()),
  MachineResourcesSection: (({ environmentId }: { environmentId: string }) => (
    <div data-testid="machine-editor" data-environment-id={environmentId} />
  )) as never,
}));
vi.mock(import("../EnvironmentMachineIcon"), () => ({
  EnvironmentMachineIcon: () => <svg />,
}));
vi.mock(import("./EnvironmentIconPicker"), () => ({ EnvironmentIconMenu: (() => null) as never }));
vi.mock(import("./SessionPermissions"), () => ({ SessionPermissions: (() => null) as never }));
vi.mock(import("./SavedEnvironmentRows"), async (original) => ({
  ...(await original()),
  CloudLinkRow: (() => null) as never,
  CloudRemoteEnvironmentRows: (() => null) as never,
  SavedBackendListRow: (() => null) as never,
}));

import { ConnectionsSettings } from "./ConnectionsSettings";

const PRIMARY = EnvironmentId.make("primary");
const REMOTE = EnvironmentId.make("remote");
const WSL = EnvironmentId.make("wsl");

function environment(
  environmentId: EnvironmentId,
  label: string,
  target: unknown,
  capable: boolean,
  config: { readonly capabilities?: object; readonly settings?: object } = {},
): FakeEnvironment {
  return {
    environmentId,
    label,
    displayUrl: `http://${environmentId}.test`,
    entry: { enabled: true, target },
    connection: { phase: "connected" },
    serverConfig: {
      settings: config.settings ?? {},
      environment: {
        capabilities: { machineResources: capable, ...config.capabilities },
        platform: { os: "linux", machine: "server" },
      },
    },
  };
}

const primaryTarget = { _tag: "PrimaryConnectionTarget" };
const remoteTarget = { _tag: "BearerConnectionTarget", connectionId: "saved:remote" };
const localTarget = (backendId: string) => ({
  _tag: "BearerConnectionTarget",
  connectionId: `local:${backendId}`,
});

function setup({
  environments,
  scopes = [],
  clientSessions = null,
}: {
  environments: FakeEnvironment[];
  scopes?: string[];
  clientSessions?: AuthClientSession[] | null;
}) {
  state.environments = environments;
  state.primaryId = PRIMARY;
  state.scopes = new Set(scopes);
  state.clientSessions = clientSessions;
  state.revoked = [];
}

const gear = (label: string) => page.getByRole("button", { name: `Machine settings for ${label}` });
const editors = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-testid="machine-editor"]')].map((element) =>
    element.getAttribute("data-environment-id"),
  );

describe("ConnectionsSettings machine thresholds on the access view", () => {
  it("opens one editor from the gear of a capable primary", async () => {
    setup({ environments: [environment(PRIMARY, "Desk", primaryTarget, true)] });
    await using screen = await render(<ConnectionsSettings view="access" />);

    await expect.element(gear("Desk")).toHaveAttribute("aria-expanded", "false");
    expect(editors(screen.container)).toEqual([]);
    await userEvent.click(gear("Desk"));

    await expect.element(gear("Desk")).toHaveAttribute("aria-expanded", "true");
    expect(editors(screen.container)).toEqual([PRIMARY]);
  });

  it("shows no gear for a primary without the capability", async () => {
    setup({ environments: [environment(PRIMARY, "Desk", primaryTarget, false)] });
    await using screen = await render(<ConnectionsSettings view="access" />);

    await expect
      .element(screen.getByRole("button", { name: "More actions for this machine" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: /^Machine settings for/ }).query()).toBeNull();
  });

  it("shows no header gear after picking a remote saved machine", async () => {
    setup({
      environments: [
        environment(PRIMARY, "Desk", primaryTarget, true),
        environment(REMOTE, "Box", remoteTarget, true),
      ],
    });
    await using screen = await render(<ConnectionsSettings view="access" />);
    await expect.element(gear("Desk")).toBeVisible();

    await userEvent.click(screen.getByRole("combobox", { name: "Environment" }));
    await userEvent.click(page.getByRole("option", { name: "Box" }));

    await expect.element(screen.getByRole("region", { name: "Box" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Machine settings for/ }).query()).toBeNull();
  });

  it("gives a desktop-local backend with its own id one row and its own gear", async () => {
    using _bridge = stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
    setup({
      environments: [
        environment(PRIMARY, "Desk", primaryTarget, true),
        environment(WSL, "Ubuntu (WSL)", localTarget("wsl"), true),
      ],
      scopes: ["environment:maintain"],
    });
    await using screen = await render(<ConnectionsSettings view="access" />);

    await expect.element(gear("Ubuntu (WSL)")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Ubuntu (WSL)" }).all()).toHaveLength(1);
    await userEvent.click(gear("Ubuntu (WSL)"));

    expect(editors(screen.container)).toEqual([WSL]);
    await expect.element(gear("Desk")).toHaveAttribute("aria-expanded", "false");
  });

  it("adds no extra row for a desktop-local backend sharing the primary id", async () => {
    using _bridge = stubGlobal("desktopBridge", { getLocalEnvironmentEnabled: () => true });
    setup({
      environments: [
        environment(PRIMARY, "Desk", primaryTarget, true),
        environment(PRIMARY, "Desk (local)", localTarget("default"), true),
      ],
      scopes: ["environment:maintain"],
    });
    await using screen = await render(<ConnectionsSettings view="access" />);

    await expect.element(gear("Desk")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Machine settings for/ }).all()).toHaveLength(1);
  });
});

describe("ConnectionsSettings clients whose budgets stop threads here", () => {
  const client = (
    label: string,
    fields: Partial<
      Pick<AuthClientSession, "connected" | "expiresAt" | "stoppedThreads" | "subject">
    >,
  ): AuthClientSession => ({
    sessionId: AuthSessionId.make(label),
    subject: label,
    scopes: [],
    method: "bearer-access-token",
    client: { label, deviceType: "unknown" },
    issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00Z"),
    lastConnectedAt: null,
    connected: false,
    current: false,
    ...fields,
  });
  const ranOut = { expiresAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z") };
  const setupClients = (
    clientSessions: AuthClientSession[] | null,
    config?: Parameters<typeof environment>[4],
  ) => {
    resetConfirmDialogForTests();
    setup({
      environments: [environment(PRIMARY, "Desk", primaryTarget, false, config)],
      scopes: ["access:read", "access:write"],
      clientSessions,
    });
  };
  const access = (
    <>
      <ConnectionsSettings view="access" />
      <ConfirmDialogHost />
    </>
  );
  const answer = (name: "Cancel" | "Confirm") =>
    userEvent.click(page.getByRole("alertdialog").getByRole("button", { name }));

  it("shows a link that ran out and still stops threads above the fold, and revokes it only once confirmed", async () => {
    setupClients([client("Studio", { ...ranOut, stoppedThreads: 3 })]);
    await using screen = await render(access);

    await expect
      .element(screen.getByText("This link ran out but still stops 3 threads."))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Revoke", exact: true }));
    await expect
      .element(
        page
          .getByRole("alertdialog", { name: "Revoke Studio?" })
          .getByText(
            "3 threads that a budget there stopped go on in 2 minutes, with their agents.",
          ),
      )
      .toBeVisible();
    await answer("Cancel");
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.revoked).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Revoke", exact: true }));
    await answer("Confirm");
    await vi.waitFor(() => expect(state.revoked).toEqual([{ sessionId: "Studio" }]));
  });

  it("says how many threads revoking everyone else may free, live links included", async () => {
    setupClients([
      client("Studio", { ...ranOut, stoppedThreads: 1 }),
      client("Laptop", { ...ranOut, connected: true, stoppedThreads: 2 }),
    ]);
    await using screen = await render(access);
    expect(screen.getByText(/still stops/).all()).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Revoke others" }));
    await expect
      .element(
        page
          .getByRole("alertdialog", { name: "Revoke all other clients?" })
          .getByText(
            "Up to 3 threads that budgets on other machines stopped go on in 2 minutes, with their agents.",
          ),
      )
      .toBeVisible();
    expect(state.revoked).toEqual([]);
    await answer("Confirm");
    await vi.waitFor(() => expect(state.revoked).toEqual(["others"]));
  });

  it("asks nothing where no thread goes on or the server is older", async () => {
    setupClients([client("Phone", { ...ranOut, stoppedThreads: 0 }), client("Tablet", ranOut)]);
    await using screen = await render(access);

    await userEvent.click(screen.getByRole("button", { name: /^Authorized clients/ }));
    await userEvent.click(screen.getByRole("button", { name: "Revoke", exact: true }).first());
    await vi.waitFor(() => expect(state.revoked).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Revoke others" }));
    await vi.waitFor(() => expect(state.revoked).toHaveLength(2));
    expect(screen.getByText(/still stops/).query()).toBeNull();
  });

  it("warns without a number while it can't see who is connected", async () => {
    setupClients(null, { capabilities: { threadBudgets: true } });
    await using screen = await render(access);

    await userEvent.click(screen.getByRole("button", { name: "Revoke others" }));
    await expect
      .element(
        page
          .getByRole("alertdialog", { name: "Revoke all other clients?" })
          .getByText("Threads here that budgets on other machines stopped go on in 2 minutes."),
      )
      .toBeVisible();
    expect(state.revoked).toEqual([]);
  });

  it("asks once where a T3 Connect device could also sign back in", async () => {
    setupClients([client("Studio", { subject: "cloud-connect", stoppedThreads: 3 })], {
      settings: { requireConnectDeviceApproval: false },
    });
    await using screen = await render(access);

    await userEvent.click(screen.getByRole("button", { name: "Revoke others" }));
    const dialog = page.getByRole("alertdialog", { name: "Revoke all other clients?" });
    await expect
      .element(
        dialog.getByText(
          "Up to 3 threads that budgets on other machines stopped go on in 2 minutes, with their agents.",
        ),
      )
      .toBeVisible();
    await userEvent.click(dialog.getByRole("checkbox"));
    await userEvent.click(dialog.getByRole("button", { name: "Revoke" }));
    await vi.waitFor(() => expect(state.revoked).toEqual(["others"]));
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  });
});
