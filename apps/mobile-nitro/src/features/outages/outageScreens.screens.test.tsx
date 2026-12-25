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
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesLoadedAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { selectThreadModel } from "../../state/threads.ts";
import { HomeNotices } from "../home/HomeNotices.tsx";
import { openModelPicker, openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ProvidersScreen } from "../settings/ProvidersScreen.tsx";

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

const connectTo = (machines: ReadonlyArray<Machine>) => {
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    appAtomRegistry.ensureNode(atom).setInitialValue(value);
    appAtomRegistry.mount(atom);
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(preferencesLoadedAtom, true);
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
};

async function open(machines: ReadonlyArray<Machine>, show: (root: Root) => void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  connectTo(machines);
  const container = document.body;
  const root = createRoot(container.appendChild(document.createElement("div")));
  await act(async () => show(root));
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
    show: (change: () => void) => act(async () => change()),
    press: (element: HTMLElement | undefined) =>
      act(async () => {
        if (element === undefined) throw new Error("nothing to press");
        element.click();
      }),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      appAtomRegistry.reset();
      container.replaceChildren();
      vi.unstubAllGlobals();
    },
  };
}

const inApp = (screen: ReactNode) => (root: Root) =>
  root.render(<RegistryContext value={appAtomRegistry}>{screen}</RegistryContext>);
const home = inApp(<HomeNotices onOpenThread={vi.fn()} onClearanceChange={vi.fn()} />);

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
  label: "laptop",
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
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
const draftPicker = (
  label: string,
  target: Partial<Parameters<typeof openModelPickerForDraft>[0]> = {},
) =>
  openModelPickerForDraft({
    environmentId: EnvironmentId.make(label),
    projectId: null,
    selection,
    runtimeMode: "full-access",
    onSelectModel: vi.fn(),
    onUpdateRuntimeMode: vi.fn(),
    ...target,
  });
const newThreadPicker = (label: string) => {
  const ref = { environmentId: EnvironmentId.make(label), threadId: ThreadId.make("new") };
  selectThreadModel(ref, selection);
  openModelPicker(ref);
};
const since = expect.stringMatching(/^All models on studio · Since Jul 24 /);

describe("a model that can't run", () => {
  it("is named on Home, and opens to where, since when and what to do", async () => {
    await using screen = await open(
      [{ label: "studio", providers: [provider("codex", "Codex", [signIn])] }],
      home,
    );
    expect(screen.words()).toEqual(["Codex is signed out on studio"]);
    await screen.press(screen.controls("button", "Codex is signed out on studio")[0]);
    expect(screen.words()).toEqual(["Codex is signed out", since, "Sign in", "Dismiss"]);
  });

  it("stays dismissed on Home when another machine joins it", async () => {
    const studio = { label: "studio", providers: [provider("codex", "Codex", [signIn])] };
    await using screen = await open([studio], home);
    await screen.press(screen.controls("button", "Codex is signed out on studio")[0]);
    await screen.press(screen.controls("button", "Dismiss")[0]);
    expect(screen.words()).toEqual([]);

    const laptop = {
      label: "laptop",
      providers: [
        provider("codex", "Codex", [signIn]),
        provider("grok", "Grok", [{ ...signIn, kind: "not_starting" }]),
      ],
    };
    await screen.show(() => connectTo([studio, laptop]));
    expect(screen.words()).toEqual(["Grok doesn't start on laptop"]);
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
    await screen.press(screen.controls("button", "2 can't run")[0]);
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
    await screen.press(screen.controls("button", "studio is overloaded")[0]);
    expect(screen.words().slice(0, 2)).toEqual(closed);
    expect(screen.words()).toContain("Some tasks are waiting for a free CPU.");
  });

  it("is marked in the model picker by where the message runs, and can still be picked", async () => {
    const onSelectModel = vi.fn();
    await using screen = await open([usedUpBudget, twoInstances], () =>
      draftPicker("studio", {
        selection: { ...selection, model: "gpt-6-mini" },
        onSelectModel,
      }),
    );
    expect(screen.words().slice(0, 4)).toEqual([
      "Codex",
      "GPT-6",
      "Key budget used up",
      "GPT-6-mini",
    ]);
    expect(screen.words().filter((word) => word === "Key budget used up")).toHaveLength(1);
    await screen.press(screen.controls("button", "GPT-6Key budget used up")[0]);
    expect(onSelectModel).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-6" }));

    await screen.show(() => draftPicker("laptop"));
    expect(screen.words()).toContain("Signed out");
    await screen.show(() => newThreadPicker("laptop"));
    expect(screen.words()).toContain("GPT-6");
    expect(screen.words()).not.toContain("Signed out");
  });

  it("is named in Settings when its budget is used up", async () => {
    await using screen = await open([usedUpBudget], inApp(<ProvidersScreen />));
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
      inApp(<ProvidersScreen />),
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
    const openURL = vi.fn();
    Object.assign(t3Platform(), { openURL });
    await using screen = await open(
      [studio([signedOut("1", "a…@example.com"), signedOut("2", "b…@example.com")])],
      home,
    );
    const title = "2 Claude logins need a sign-in at gateway.example";
    expect(screen.words()).toEqual([title]);
    await screen.press(screen.controls("button", title)[0]);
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
    await screen.press(screen.controls("button", title)[0]);
    expect(screen.words()).toEqual([title, line("c…@example.com"), "Dismiss"]);
    await screen.press(screen.controls("button", "Dismiss").at(-1));
    expect(screen.words()).toEqual([]);
  });
});
