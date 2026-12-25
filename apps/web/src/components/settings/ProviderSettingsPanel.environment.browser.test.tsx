import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstanceConfig,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  providerAuthQuery: null as unknown,
  providerAuth: null as ProviderAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageProviders: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  updateProvider: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  checkOutages: vi.fn(),
  startAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  toggleFavorite: vi.fn(),
  mutateProviderInstance: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;
  const config = Atom.make(null);
  const providerAuth = Atom.make(null);
  state.providerAuthQuery = providerAuth;
  const commandLabels = {
    refreshProviders: "refresh",
    updateProvider: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
    checkProviderOutages: "check-outages",
  } as const;
  const allowed = Atom.make(true);
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      startProviderAuth: { label: "start-auth", permissionAtom: () => allowed },
      configValueAtom: (() => config) as never,
      providerAuthState: (() => providerAuth) as never,
      providersValueAtom: (() => providers) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      refresh: state.refresh,
      update: state.updateProvider,
      uninstall: state.uninstall,
      "accept-url-auth": state.acceptUrlAuth,
      "check-outages": state.checkOutages,
      "start-auth": state.startAuth,
    })[command.label ?? ""] ?? vi.fn()) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = { dialogs: { confirm: state.confirm } };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.providerAuthQuery ? state.providerAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  useToggleEnvironmentModelFavorite: (() => state.toggleFavorite) as never,
  usePersistEnvironmentProviderInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateProviderInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "providers:manage"
      ? state.canManageProviders
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read" || requested === "orchestration:operate");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
    useEnvironmentsWithScope: ((targets: ReadonlyArray<{ environmentId: string }>) =>
      new Set(targets.map((target) => target.environmentId))) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageProviderSettings"), async (original) => ({
  ...(await original()),
  UsageProviderSettings: (() => null) as never,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => ({
  ...(await original()),
  ProviderUpdatesAction: (() => null) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { providerManualRefreshStampAtom } from "../../state/server";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "chosen", name: "Chosen", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  act(async () => appAtomRegistry.set(state.providers, providers));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly targetInstanceId?: ProviderInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers">
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          {...(options?.targetInstanceId === undefined
            ? {}
            : { targetInstanceId: options.targetInstanceId })}
        />
      </div>
    </RegistryContext.Provider>
  );
}

// The section header and the end of the provider list both offer Add provider.

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.canManageProviders = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.providerAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  state.toggleFavorite.mockReset();
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.confirm.mockReset().mockResolvedValue(false);
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateProvider.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  state.startAuth.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.checkOutages.mockReset().mockResolvedValue(AsyncResult.success({ outages: [] }));
  await setProviders([]);
}

describe("a provider that can't run", () => {
  const signedOut = {
    kind: "sign_in",
    since: "2026-07-24T12:00:00.000Z",
    message: "401 Unauthorized",
  } as const;

  it("reads as signed out, not as authenticated, and offers a check and a sign-in", async () => {
    await setup();
    await setProviders([
      {
        ...provider(),
        setup: { canAuthenticate: true, canInstall: false },
        outages: [signedOut],
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));

    await expect.element(page.getByText("Signed out", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/^Signed out since/)).toBeVisible();
    expect(page.getByText(/^Authenticated/).elements()).toHaveLength(0);
    expect(page.getByText("Signed in.").elements()).toHaveLength(0);
    expect(page.getByText("Out", { exact: true }).elements()).toHaveLength(0);

    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    expect(state.checkOutages).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId: codexId },
    });
    await userEvent.click(page.getByRole("button", { name: "Sign in" }).first());
    expect(state.startAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId: codexId, callbackMode: "client" },
    });

    await setProviders([provider()]);
    await expect.element(page.getByText(/^Signed out/)).not.toBeInTheDocument();
    expect(page.getByRole("button", { name: "Check again" }).elements()).toHaveLength(0);
  });

  it("shows the provider's own words on hover, and no hover without them", async () => {
    await setup();
    const { message: _message, ...withoutWords } = signedOut;
    await setProviders([{ ...provider(), outages: [signedOut] }]);
    await using _screen = await render(
      <SharedTooltipProvider>{panel({ targetInstanceId: codexId })}</SharedTooltipProvider>,
    );
    const signedOutLine = page.getByText(/^Signed out since/);
    expect(signedOutLine.element().parentElement?.tabIndex).toBe(0);
    await userEvent.hover(signedOutLine);
    await expect.element(page.getByText("401 Unauthorized")).toBeVisible();

    await setProviders([{ ...provider(), outages: [{ ...withoutWords, kind: "key_budget" }] }]);
    const line = page.getByText(/^This key's budget/);
    await userEvent.hover(line);
    await expect.element(page.getByText("401 Unauthorized")).not.toBeInTheDocument();
    expect(line.element().parentElement?.tabIndex).toBe(-1);
  });

  it("looks again at what is out when the provider status is refreshed", async () => {
    await setup();
    await setProviders([{ ...provider(), outages: [signedOut] }]);
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    await vi.waitFor(() =>
      expect(state.checkOutages).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: { instanceId: codexId },
      }),
    );
  });

  it("marks only the model that is out, and says why a provider doesn't start", async () => {
    await setup();
    const models = ["chosen", "other"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    }));
    await setProviders([
      {
        ...provider(),
        models,
        auth: { status: "unknown", endpoint: "https://gateway.example" },
        outages: [{ ...signedOut, model: "chosen" }],
      },
    ]);
    await using screen = await render(panel({ targetInstanceId: codexId }));

    await expect.element(page.getByText("1 model out")).toBeVisible();
    await expect
      .element(page.getByText(/^chosen needs a sign-in at gateway\.example/))
      .toBeVisible();
    const row = (slug: string) => screen.container.querySelector(`[data-model-slug="${slug}"]`);
    expect(row("chosen")?.textContent).toContain("Out");
    expect(row("other")?.textContent).not.toContain("Out");
    expect(page.getByRole("button", { name: "Sign in" }).elements()).toHaveLength(0);

    await setProviders([
      {
        ...provider(),
        outages: [{ ...signedOut, kind: "not_starting", message: "agent exited with code 1" }],
      },
    ]);
    await expect.element(page.getByText(/^Doesn't start since/)).toBeVisible();
    await expect.element(page.getByText("agent exited with code 1")).toBeVisible();
  });
});

it("lists the gateway's logins that need the user, also one whose notice was dismissed", async () => {
  await setup();
  localStorage.setItem(
    "t3code:provider-outage-dismissals",
    JSON.stringify([
      {
        cause: JSON.stringify(["gateway_login", "gateway.example", "1", "sign_in"]),
        reports: [{ environmentId, since: Date.parse("2026-07-24T12:00:00.000Z") }],
      },
    ]),
  );
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    gatewayBudget: {
      ...DEFAULT_UNIFIED_SETTINGS.gatewayBudget,
      url: "https://gateway.example",
    },
  };
  const dashboardUrl = "https://dashboard.gateway.example/management.html#/oauth";
  const since = "2026-07-24T12:00:00.000Z";
  appAtomRegistry.ensureNode(environmentPresentations.outageMachinesAtom).setInitialValue([
    {
      environmentId,
      label: "studio",
      connected: true,
      providers: [],
      gatewayLogins: {
        host: "gateway.example",
        dashboardUrl,
        needingUser: [
          { vendor: "claude", maskedLogin: "a…@example.com", index: "1", signInNeededSince: since },
          {
            vendor: "claude",
            maskedLogin: "b…@example.com",
            index: "2",
            hold: { reason: "account_on_hold", since },
          },
        ],
      },
    },
  ]);
  await using _screen = await render(panel());
  await expect.element(page.getByText("a…@example.com")).toBeVisible();
  await expect.element(page.getByText(/^Claude needs a sign-in, since /)).toBeVisible();
  await expect.element(page.getByText("b…@example.com")).toBeVisible();
  await expect.element(page.getByText(/^Claude put it on hold, since /)).toBeVisible();
  const links = page.getByRole("link", { name: "Sign in" });
  expect(links.elements()).toHaveLength(1);
  await expect.element(links).toHaveAttribute("href", dashboardUrl);
});

describe("EnvironmentProviderSettings routing", () => {
  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await expect
      .element(page.getByText("This provider instance is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    await expect
      .element(page.getByRole("switch", { name: "Enable Antigravity" }).first())
      .toBeVisible();

    expect(page.getByRole("switch", { name: "Enable Antigravity" }).elements()).toHaveLength(1);
  });

  it("lets a signed-out managed Codex account switch to the existing CLI", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.providerAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setProviders([
      {
        ...provider(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use existing CLI" }).element());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "existing" },
        },
      },
      {},
    );
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(page.getByRole("button", { name: `Delete instance ${instanceId}` }))
      .toBeVisible();
  });

  it("deletes a custom instance only once the user confirms", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: customId }));
    const remove = page.getByRole("button", { name: `Delete instance ${customId}` });
    await userEvent.click(remove);

    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
    expect(state.confirm).toHaveBeenCalledOnce();

    state.confirm.mockResolvedValue(true);
    await userEvent.click(remove);
    await vi.waitFor(() =>
      expect(state.mutateProviderInstance).toHaveBeenCalledWith({
        operation: "remove",
        instanceId: customId,
      }),
    );
  });
  it("lets a provider manager without settings access turn on automatic CLI updates", async () => {
    await setup();
    state.canWriteSettings = false;
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Automatically update provider CLIs" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ autoUpdateProviders: true });
  });

  it("records the latest server checkedAt on refresh completion after a concurrent provider push", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent provider push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setProviders([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(providerManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});

describe("the instance agents started here run on", () => {
  const codex = ProviderDriverKind.make("codex");
  const mineId = ProviderInstanceId.make("codex_mine");
  const agentsId = ProviderInstanceId.make("codex_agents");
  const instances = (
    mine: Partial<ProviderInstanceConfig>,
    agents: Partial<ProviderInstanceConfig> = {},
  ) => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [mineId]: { driver: codex, enabled: true, displayName: "Mine", ...mine },
        [agentsId]: { driver: codex, enabled: true, displayName: "Agents", ...agents },
        [ProviderInstanceId.make("claude_work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          displayName: "Another driver",
        },
      },
    };
  };
  const picker = () => page.getByRole("combobox", { name: "Agents started here run on" });

  it("offers the driver's other instances and saves the one picked", async () => {
    await setup();
    instances({});
    await using _screen = await render(panel({ targetInstanceId: mineId }));
    await expect.element(picker()).toHaveTextContent("Mine");
    await userEvent.click(picker());
    await expect.element(page.getByRole("option", { name: "Agents" })).toBeVisible();
    expect(page.getByRole("option", { name: "Another driver" }).elements()).toEqual([]);
    await userEvent.click(page.getByRole("option", { name: "Agents" }));

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: mineId,
        instance: {
          driver: codex,
          enabled: true,
          displayName: "Mine",
          childrenInstanceId: agentsId,
        },
      },
      {},
    );
  });

  it("sends the instance's own id when it is picked", async () => {
    await setup();
    instances({ childrenInstanceId: agentsId });
    await using _screen = await render(panel({ targetInstanceId: mineId }));
    await expect.element(picker()).toHaveTextContent("Agents");
    await userEvent.click(picker());
    await userEvent.click(page.getByRole("option", { name: "Mine" }));

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: mineId,
        instance: {
          driver: codex,
          enabled: true,
          displayName: "Mine",
          childrenInstanceId: mineId,
        },
      },
      {},
    );
  });

  it("marks a named instance that is disabled or gone", async () => {
    await setup();
    instances({ childrenInstanceId: agentsId }, { enabled: false });
    {
      await using _screen = await render(panel({ targetInstanceId: mineId }));
      await expect.element(picker()).toHaveAttribute("aria-invalid", "true");
      await userEvent.click(picker());
      await expect
        .element(page.getByRole("option", { name: /Agents/ }))
        .toHaveAttribute("aria-disabled", "true");
    }
    instances({ childrenInstanceId: ProviderInstanceId.make("codex_gone") });
    await using _screen = await render(panel({ targetInstanceId: mineId }));
    await expect.element(picker()).toHaveTextContent("codex_gone");
    await expect.element(picker()).toHaveAttribute("aria-invalid", "true");
  });

  it("is not shown for a driver's only instance", async () => {
    await setup();
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(page.getByText("Display name").first()).toBeVisible();
    expect(picker().elements()).toEqual([]);
  });
});

describe("the instance the user's messages here run on", () => {
  const codex = ProviderDriverKind.make("codex");
  const sharedId = ProviderInstanceId.make("codex_shared");
  const mineId = ProviderInstanceId.make("codex_mine");
  const shared = { driver: codex, enabled: true, displayName: "Shared" };
  const instances = (
    named: Partial<ProviderInstanceConfig>,
    mine: Partial<ProviderInstanceConfig> = {},
  ) => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [sharedId]: { ...shared, ...named },
        [mineId]: { driver: codex, enabled: true, displayName: "Mine", ...mine },
      },
    };
  };
  const picker = () => page.getByRole("combobox", { name: "Your messages here run on" });
  const warning = (text: string) => page.getByText(text).first();

  it.each([
    { choice: "Mine", before: {}, saved: mineId },
    { choice: "Shared", before: { userInstanceId: mineId }, saved: sharedId },
  ])("saves $choice beside where agents run", async ({ choice, before, saved }) => {
    await setup();
    instances({ childrenInstanceId: sharedId, ...before });
    await using _screen = await render(panel({ targetInstanceId: sharedId }));
    await userEvent.click(picker());
    await userEvent.click(page.getByRole("option", { name: choice }));

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: sharedId,
        instance: { ...shared, childrenInstanceId: sharedId, userInstanceId: saved },
      },
      {},
    );
  });

  it.each([
    {
      name: "is disabled",
      named: mineId,
      mine: { enabled: false },
      text: "Mine is disabled, so your messages stay on Shared.",
    },
    {
      name: "is gone",
      named: ProviderInstanceId.make("codex_gone"),
      mine: {},
      text: "codex_gone no longer exists, so your messages stay on Shared.",
    },
  ])("says where messages run when the named instance $name", async ({ named, mine, text }) => {
    await setup();
    instances({ userInstanceId: named }, mine);
    await using _screen = await render(panel({ targetInstanceId: sharedId }));
    await expect.element(picker()).toHaveAttribute("aria-invalid", "true");
    await userEvent.hover(picker());
    await expect.element(warning(text)).toBeVisible();
  });

  it.each([
    { name: "signed out", state: { auth: { status: "unauthenticated" } } },
    { name: "not installed", state: { installed: false, status: "error" } },
  ] as const)("warns when the named instance is $name", async ({ state: mineState }) => {
    await setup();
    instances({ userInstanceId: mineId });
    setProviders([
      { ...provider(), instanceId: sharedId },
      { ...provider(), instanceId: mineId, ...mineState },
    ]);
    await using _screen = await render(panel({ targetInstanceId: sharedId }));
    await expect.element(picker()).toHaveAttribute("aria-invalid", "true");
    await userEvent.hover(picker());
    await expect
      .element(warning("Mine isn't installed or signed in, so your messages stay on Shared."))
      .toBeVisible();
  });

  it("names the models the named instance doesn't offer", async () => {
    await setup();
    instances({ userInstanceId: mineId });
    const model = (slug: string, name: string) => ({
      slug,
      name,
      isCustom: false,
      capabilities: {},
    });
    const offering = (instanceId: ProviderInstanceId, models: ServerProvider["models"]) => ({
      ...provider(),
      instanceId,
      models,
    });
    setProviders([
      offering(sharedId, [model("small", "Small"), model("large", "Large")]),
      offering(mineId, [model("small", "Small")]),
    ]);
    await using _screen = await render(panel({ targetInstanceId: sharedId }));
    await userEvent.hover(picker());
    await expect
      .element(
        warning("Mine doesn't offer Large. Messages with a model it doesn't offer stay on Shared."),
      )
      .toBeVisible();
    await expect.element(picker()).not.toHaveAttribute("aria-invalid");
  });
});
