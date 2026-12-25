import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type GatewayLogins,
  type HostPressure,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Linking } from "react-native";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { ThreadUndoNotice } from "../../features/home/ThreadUndoNotice";
import { AppearancePreferencesProvider } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { SettingsEnvironmentFilterProvider } from "../../features/settings/settings-environment-filter";
import { SettingsProviderAccountsRouteScreen } from "../../features/settings/SettingsProviderAccountsRouteScreen";
import { ThreadSettingsPickerScreen } from "../../features/threads/ThreadSettingsSheet";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import type { Preferences } from "../../persistence/mobile-preferences";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";

const signIn: ProviderOutage = {
  kind: "sign_in",
  since: "2026-07-24T12:00:00.000Z",
  message: "401 Unauthorized",
};

type Machine = {
  readonly label: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly hostPressure?: HostPressure;
  readonly settings?: ServerSettings;
  readonly gatewayLogins?: GatewayLogins;
};

const provider = (
  driver: string,
  displayName: string,
  outages: ReadonlyArray<ProviderOutage>,
  models: ReadonlyArray<string> = [],
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  displayName,
  setup: { canAuthenticate: true, canInstall: true },
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-07-24T12:00:00.000Z",
  models: models.map((name) => ({
    slug: name.toLowerCase(),
    name,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
  outages,
});

const configOf = ({
  label,
  providers,
  hostPressure,
  settings = DEFAULT_SERVER_SETTINGS,
  gatewayLogins,
}: Machine) =>
  ({
    environment: {
      environmentId: EnvironmentId.make(label),
      label,
      capabilities: {},
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
    },
    settings,
    providers,
    ...(hostPressure ? { hostPressure } : {}),
    ...(gatewayLogins ? { gatewayLogins } : {}),
  }) as unknown as ServerConfig;

const entryOf = (label: string): ConnectionCatalogEntry => ({
  target: new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make(label),
    label,
    httpBaseUrl: "https://example.test",
    wsBaseUrl: "wss://example.test",
  }),
  enabled: true,
  profile: Option.none(),
});

const connectedTo = (machines: ReadonlyArray<Machine>, preferences: Preferences) => {
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(mobilePreferencesAtom, AsyncResult.success(preferences));
  holds(environmentCatalog.catalogValueAtom, {
    isReady: true,
    entries: new Map(machines.map(({ label }) => [EnvironmentId.make(label), entryOf(label)])),
  });
  for (const machine of machines) {
    const environmentId = EnvironmentId.make(machine.label);
    holds(
      environmentCatalog.stateAtom(environmentId),
      AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
    );
    holds(serverEnvironment.configValueAtom(environmentId), configOf(machine));
    holds(serverEnvironment.connectedProvidersAtom(environmentId), machine.providers);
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
        scopes: [AuthProvidersManageScope, AuthOrchestrationOperateScope],
      }),
    );
  }
  return registry;
};

async function open(
  machines: ReadonlyArray<Machine>,
  screen: ReactNode,
  preferences: Preferences = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const registry = connectedTo(machines, preferences);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{screen}</AppearancePreferencesProvider>
      </RegistryContext>,
    ),
  );
  const isVisible = (node: Node) => node.parentElement?.closest("[aria-hidden=true]") === null;
  const words = () => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const found: string[] = [];
    while (walker.nextNode())
      if (isVisible(walker.currentNode)) found.push(walker.currentNode.textContent ?? "");
    return found;
  };
  const controls = (role: string, name: string) =>
    [...container.querySelectorAll<HTMLElement>(`[role=${role}]`)].filter(
      (element) =>
        isVisible(element) && (element.getAttribute("aria-label") ?? element.textContent) === name,
    );
  return {
    words,
    controls,
    press: (element: HTMLElement | undefined) =>
      act(async () => {
        if (element === undefined) throw new Error("nothing to press");
        element.click();
      }),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

const home = <ThreadUndoNotice visible onOpenThread={vi.fn()} onClearanceChange={vi.fn()} />;
const second = ProviderInstanceId.make("codex-two");
const messagesRunOnSecond: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [ProviderInstanceId.make("codex")]: {
      driver: ProviderDriverKind.make("codex"),
      userInstanceId: second,
    },
    [second]: { driver: ProviderDriverKind.make("codex") },
  },
};
const twoInstances: Machine = {
  label: "studio",
  settings: messagesRunOnSecond,
  providers: [
    provider("codex", "Codex", [signIn], ["GPT-6"]),
    { ...provider("codex", "Codex Two", [], ["GPT-6"]), instanceId: second },
  ],
};
const usedUpBudget: Machine = {
  label: "studio",
  providers: [
    provider(
      "codex",
      "Codex",
      [{ ...signIn, kind: "key_budget", model: "gpt-6" }],
      ["GPT-6", "GPT-6-mini"],
    ),
  ],
};
const picker = (
  machine: Machine,
  props: Partial<ComponentProps<typeof ThreadSettingsPickerScreen>> = {},
) => {
  const selected = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-mini" };
  return (
    <ThreadSettingsPickerScreen
      environmentId={EnvironmentId.make(machine.label)}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(
        buildModelOptions(configOf(machine), selected, undefined, null),
      )}
      selectedModel={selected}
      prompt=""
      onPromptChange={vi.fn()}
      onSelectModel={vi.fn()}
      onClose={vi.fn()}
      onUpdateOptionSelections={vi.fn()}
      runtimeMode="full-access"
      onUpdateRuntimeMode={vi.fn()}
      {...props}
    />
  );
};
const since = expect.stringMatching(/^All models on studio · Since Jul 24 /);

describe("a model that can't run", () => {
  it("is named on Home, and opens to where, since when and what to do", async () => {
    await using screen = await open(
      [{ label: "studio", providers: [provider("codex", "Codex", [signIn])] }],
      home,
    );
    expect(screen.words()).toEqual(["Codex is signed out on studio"]);
    await screen.press(screen.controls("button", "Details")[0]);
    expect(screen.words()).toEqual(["Codex is signed out", since, "Sign in", "Dismiss"]);
  });

  it("stays dismissed on Home when the app opens again and another machine joins it", async () => {
    let saved: Preferences = {};
    using _save = vi.spyOn(saveMobilePreferences, "run").mockImplementation((registry, update) =>
      Effect.sync(() => {
        saved = { ...saved, ...("transform" in update ? update.transform(saved) : update) };
        registry.ensureNode(mobilePreferencesAtom).setInitialValue(AsyncResult.success(saved));
        return saved;
      }),
    );
    const studio = { label: "studio", providers: [provider("codex", "Codex", [signIn])] };
    {
      await using screen = await open([studio], home);
      await screen.press(screen.controls("button", "Details")[0]);
      await screen.press(screen.controls("button", "Dismiss")[0]);
      expect(screen.words()).toEqual([]);
    }
    const laptop = {
      label: "laptop",
      providers: [
        provider("codex", "Codex", [signIn]),
        provider("grok", "Grok", [{ ...signIn, kind: "not_starting" }]),
      ],
    };
    await using reopened = await open([studio, laptop], home, saved);
    expect(reopened.words()).toEqual(["Grok doesn't start on laptop"]);
  });

  it("shares Home with a machine's warning, and only one of the two is open", async () => {
    await using screen = await open(
      [
        {
          label: "studio",
          hostPressure: { ...CALM_HOST_PRESSURE, cpu: "severe" },
          providers: [
            provider("codex", "Codex", [signIn]),
            provider("grok", "Grok", [{ ...signIn, kind: "not_starting" }]),
          ],
        },
      ],
      home,
    );
    const closed = ["2 can't run", "studio is overloaded"];
    expect(screen.words()).toEqual(closed);
    await screen.press(screen.controls("button", "Details")[0]);
    expect(screen.words()).toEqual([
      "2 can't run",
      "Codex is signed out",
      "studio",
      "Sign in",
      "Grok doesn't start",
      "studio",
      "Details",
      "Dismiss",
      "studio is overloaded",
    ]);
    await screen.press(screen.controls("button", "Details").at(-1));
    expect(screen.words().slice(0, 2)).toEqual(closed);
    expect(screen.words()).toContain("Some tasks are waiting for a free CPU.");
  });

  it("is marked in the model picker and can still be picked", async () => {
    const studio = {
      label: "studio",
      providers: [
        provider(
          "codex",
          "Codex",
          [{ ...signIn, kind: "usage_limit", model: "gpt-6" }],
          ["GPT-6", "GPT-6-mini"],
        ),
      ],
    };
    const onSelectModel = vi.fn();
    await using screen = await open([studio], picker(studio, { onSelectModel }));
    expect(screen.words().slice(0, 4)).toEqual(["Codex", "GPT-6", "Out of usage", "GPT-6-mini"]);
    const [marked] = screen.controls("radio", "GPT-6, Out of usage");
    expect(marked?.ariaDisabled).toBeNull();
    await screen.press(marked);
    expect(onSelectModel).toHaveBeenCalledWith(
      expect.objectContaining({ selection: expect.objectContaining({ model: "gpt-6" }) }),
    );
  });

  it("is the only one marked when its budget is used up", async () => {
    await using screen = await open([usedUpBudget], picker(usedUpBudget));
    expect(screen.words().slice(0, 4)).toEqual([
      "Codex",
      "GPT-6",
      "Key budget used up",
      "GPT-6-mini",
    ]);
    expect(screen.words().filter((word) => word === "Key budget used up")).toHaveLength(1);
  });

  it("has no mark where the user's messages run on another instance", async () => {
    await using screen = await open([twoInstances], picker(twoInstances, { sentByUser: true }));
    expect(screen.words()).toContain("GPT-6");
    expect(screen.words()).not.toContain("Signed out");
  });

  it("keeps its mark where the message runs on the instance itself", async () => {
    await using screen = await open([twoInstances], picker(twoInstances));
    expect(screen.words()).toContain("Signed out");
  });

  it("is named in Settings when its budget is used up", async () => {
    await using screen = await open(
      [usedUpBudget],
      <SettingsEnvironmentFilterProvider open>
        <SettingsProviderAccountsRouteScreen route={{ params: undefined }} />
      </SettingsEnvironmentFilterProvider>,
    );
    expect(screen.words()).toContainEqual(
      expect.stringMatching(/^This key's budget for GPT-6 is used up since Jul 24 /),
    );
  });

  it("is on its provider's row in Settings, with the way out", async () => {
    await using screen = await open(
      [
        {
          label: "studio",
          providers: [
            provider("codex", "Codex", [signIn]),
            provider("grok", "Grok", [
              { ...signIn, kind: "not_starting", message: "grok exited with code 1" },
            ]),
          ],
        },
      ],
      <SettingsEnvironmentFilterProvider open>
        <SettingsProviderAccountsRouteScreen route={{ params: undefined }} />
      </SettingsEnvironmentFilterProvider>,
    );
    const words = screen.words();
    expect(words.slice(0, 4)).toEqual([
      "studio",
      "Codex",
      expect.stringMatching(/^Signed out since Jul 24 /),
      "Sign in",
    ]);
    expect(words.slice(words.indexOf("Grok"))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Doesn't start since Jul 24 .*The last 2 starts failed\.$/),
        "grok exited with code 1",
        "Check",
      ]),
    );
  });
});

describe("a login at the gateway that needs the user", () => {
  const SINCE = "2026-07-24T12:00:00.000Z";
  const dashboardUrl = "https://dashboard.gateway.example/management.html#/oauth";
  const studio = (needingUser: GatewayLogins["needingUser"]): Machine => ({
    label: "studio",
    providers: [],
    gatewayLogins: { host: "gateway.example", dashboardUrl, needingUser },
  });
  const signedOut = (index: string, maskedLogin: string) => ({
    vendor: "claude",
    maskedLogin,
    index,
    signInNeededSince: SINCE,
  });
  const onHold = {
    vendor: "claude",
    maskedLogin: "c…@example.com",
    index: "3",
    hold: { reason: "account_on_hold", since: SINCE },
  } as const;
  const line = (login: string) => expect.stringMatching(new RegExp(`^${login} · Since Jul 24 `));

  it("is named on Home, and opens to each login and the gateway's dashboard", async () => {
    using openURL = vi.spyOn(Linking, "openURL");
    await using screen = await open(
      [studio([signedOut("1", "a…@example.com"), signedOut("2", "b…@example.com")])],
      home,
    );
    const title = "2 Claude logins need a sign-in at gateway.example";
    expect(screen.words()).toEqual([title]);
    await screen.press(screen.controls("button", "Details")[0]);
    expect(screen.words()).toEqual([
      title,
      line("a…@example.com"),
      line("b…@example.com"),
      "Sign in",
      "Dismiss",
    ]);
    await screen.press(screen.controls("button", "Sign in")[0]);
    expect(openURL).toHaveBeenCalledExactlyOnceWith(dashboardUrl);
  });

  it("says what the provider did to a login it blocked, with nothing to open", async () => {
    await using screen = await open([studio([onHold])], home);
    const title = "Claude put a login on hold";
    expect(screen.words()).toEqual([title]);
    await screen.press(screen.controls("button", "Details")[0]);
    expect(screen.words()).toEqual([title, line("c…@example.com"), "Dismiss"]);
    await screen.press(screen.controls("button", "Dismiss").at(-1));
    expect(screen.words()).toEqual([]);
  });
});
