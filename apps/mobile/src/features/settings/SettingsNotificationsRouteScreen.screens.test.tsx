import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type MailSetDeviceEnabledInput,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Linking } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as Dialog from "../../components/ui/Dialog";
import * as Switch from "../../components/ui/ThemedSwitch";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import * as imperativePersistence from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { resetDevicePushTokenForTest } from "../agent-awareness/devicePushToken";
import * as iosApsEnvironment from "../mailbox/iosApsEnvironment";
import { installMailDeviceRegistration } from "../mailbox/mailDeviceRegistration";
import { mailboxEnvironment } from "../mailbox/mailboxState";
import { AppearancePreferencesProvider } from "./appearance/AppearancePreferencesProvider";
import { SettingsNotificationsRouteScreen } from "./SettingsNotificationsRouteScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-settings-mail");
const DEVICE_ID = "00000000-0000-4000-8000-000000000909";
const NOW = IsoDateTime.make("2026-12-25T20:00:00.000Z");

const activeRpc: {
  onRegister: () => void;
  onSetEnabled: (input: MailSetDeviceEnabledInput) => void;
} = {
  onRegister: () => undefined,
  onSetEnabled: () => undefined,
};
let rpcInstalled = false;
let sharedMailboxNode: ReturnType<
  typeof appAtomRegistry.ensureNode<
    ReturnType<typeof mailboxEnvironment.mailbox> extends Atom.Atom<infer V> ? V : never
  >
> | null = null;

function installMailboxRpc(
  devices: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly kind: "iphone";
    readonly enabled: boolean;
    readonly hasToken: boolean;
  }>,
) {
  const holdOnce = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    const node = appAtomRegistry.ensureNode(atom);
    node.setInitialValue(value);
    appAtomRegistry.mount(atom);
    return node;
  };
  if (!rpcInstalled) {
    rpcInstalled = true;
    const envRegistryLayer = Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId: ENV,
          label: "desk",
          httpBaseUrl: "https://desk.local",
          wsBaseUrl: "wss://desk.local",
        });
        const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
          desired: true,
          network: "online" as const,
          attempt: 1,
          generation: 1,
        });
        const session = yield* SubscriptionRef.make(
          Option.some({
            client: {
              [WS_METHODS.mailboxRegisterDevice]: () =>
                Effect.sync(() => {
                  activeRpc.onRegister();
                }),
              [WS_METHODS.mailboxSetDeviceEnabled]: (input: MailSetDeviceEnabledInput) =>
                Effect.sync(() => {
                  activeRpc.onSetEnabled(input);
                }),
            },
            ready: Effect.void,
          } as unknown as RpcSession),
        );
        const prepared = yield* SubscriptionRef.make(
          Option.some({ httpBaseUrl: "https://desk.local" } as unknown as PreparedConnection),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state,
          session,
          prepared,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map());
        const envRegistry = {
          entries,
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "entries" | "run" | "followStream" | "stateChanges"
        >;
        return envRegistry as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    );

    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        ENV,
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENV,
            label: "desk",
            httpBaseUrl: "https://desk.local",
            wsBaseUrl: "wss://desk.local",
          }),
        } as unknown as ConnectionCatalogEntry,
      ],
    ]);

    holdOnce(
      connectionAtomRuntime.layer,
      Layer.mergeAll(
        envRegistryLayer,
        Layer.succeed(
          EnvironmentSessions.EnvironmentSessions,
          EnvironmentSessions.EnvironmentSessions.of({
            initialConfig: () => Stream.make(Option.none()),
            preparedConnection: () =>
              Stream.make(
                Option.some({
                  httpBaseUrl: "https://desk.local",
                } as unknown as PreparedConnection),
              ),
            transportSession: () => Stream.make(Option.none()),
            sessionGeneration: () => Stream.make(1),
            authorize: () => Effect.void,
          }),
        ),
      ) as never,
    );
    holdOnce(mobilePreferencesAtom, AsyncResult.success({}));
    holdOnce(environmentCatalog.catalogValueAtom, { isReady: true, entries });
    holdOnce(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    holdOnce(serverEnvironment.configValueAtom(ENV), {
      environment: {
        environmentId: ENV,
        label: "desk",
        capabilities: { mailbox: true },
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
    } as unknown as ServerConfig);
    holdOnce(
      environmentSession.sessionStateAtom(ENV),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "session",
        },
        sessionId: "session-1",
        scopes: [AuthOrchestrationOperateScope, AuthSettingsWriteScope],
      } as never),
    );
    sharedMailboxNode = holdOnce(
      mailboxEnvironment.mailbox(ENV),
      AsyncResult.success({
        mails: [],
        icons: {},
        now: NOW,
        counts: { open: 0, incoming: 0 },
        stuck: [],
        closedRevision: 0,
        notifications: {
          hasApnsKey: true,
          devices,
        },
      }),
    );
  } else {
    sharedMailboxNode!.setInitialValue(
      AsyncResult.success({
        mails: [],
        icons: {},
        now: NOW,
        counts: { open: 0, incoming: 0 },
        stuck: [],
        closedRevision: 0,
        notifications: {
          hasApnsKey: true,
          devices,
        },
      }),
    );
  }
  return {
    mailboxNode: sharedMailboxNode!,
    cleanup: () => undefined,
  };
}

afterEach(() => {
  activeRpc.onRegister = () => undefined;
  activeRpc.onSetEnabled = () => undefined;
  resetDevicePushTokenForTest();
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 12; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("SettingsNotificationsRouteScreen mail notifications switch", () => {
  it("reflects and toggles the server device switch without asking to disable all OS notifications", async () => {
    const setEnabledCalls: Array<MailSetDeviceEnabledInput> = [];
    activeRpc.onSetEnabled = (input) => setEnabledCalls.push(input);
    vi.spyOn(Notifications, "getPermissionsAsync").mockResolvedValue({
      granted: true,
      canAskAgain: true,
    } as never);
    vi.spyOn(Notifications, "getDevicePushTokenAsync").mockResolvedValue({
      type: "ios",
      data: "aabbccdd",
    } as never);
    vi.spyOn(Notifications, "addPushTokenListener").mockReturnValue({
      remove: vi.fn(),
    } as never);
    const dialogAlert = vi.spyOn(Dialog, "alert").mockImplementation(() => undefined);
    const openSettings = vi.spyOn(Linking, "openSettings").mockResolvedValue();
    vi.spyOn(iosApsEnvironment, "resolveIosMailApsEnvironment").mockReturnValue("sandbox");
    vi.spyOn(imperativePersistence, "loadOrCreateMailboxDeviceId").mockResolvedValue(DEVICE_ID);
    vi.spyOn(imperativePersistence, "loadMailboxDeviceRegistrations").mockResolvedValue({});
    vi.spyOn(imperativePersistence, "loadMailboxNotificationPrompted").mockResolvedValue(true);
    vi.spyOn(imperativePersistence, "saveMailboxDeviceRegistration").mockResolvedValue();
    vi.spyOn(Switch, "ThemedSwitch").mockImplementation((props) => (
      <button
        type="button"
        role="switch"
        aria-label={props.accessibilityLabel}
        aria-checked={props.value}
        disabled={props.disabled}
        onClick={() => props.onValueChange?.(!props.value)}
      />
    ));

    const { mailboxNode, cleanup } = installMailboxRpc([
      {
        id: DEVICE_ID,
        name: "iPhone",
        kind: "iphone",
        enabled: false,
        hasToken: true,
      },
    ]);

    const disposeRegistration = installMailDeviceRegistration();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <AppearancePreferencesProvider>
              <SettingsNotificationsRouteScreen />
            </AppearancePreferencesProvider>
          </RegistryContext.Provider>,
        );
      });
      await flush();

      const mailSwitch = () =>
        container.querySelector<HTMLButtonElement>(
          'button[role="switch"][aria-label="Mail notifications"]',
        );

      expect(mailSwitch()?.getAttribute("aria-checked")).toBe("false");

      await act(async () => {
        mailSwitch()?.click();
      });
      await flush();
      expect(setEnabledCalls).toEqual([{ id: DEVICE_ID, enabled: true }]);

      await act(async () => {
        mailboxNode.setInitialValue(
          AsyncResult.success({
            mails: [],
            icons: {},
            now: NOW,
            counts: { open: 0, incoming: 0 },
            stuck: [],
            closedRevision: 1,
            notifications: {
              hasApnsKey: true,
              devices: [
                {
                  id: DEVICE_ID,
                  name: "iPhone",
                  kind: "iphone" as const,
                  enabled: true,
                  hasToken: true,
                },
              ],
            },
          }),
        );
      });
      await flush();
      expect(mailSwitch()?.getAttribute("aria-checked")).toBe("true");

      await act(async () => {
        mailSwitch()?.click();
      });
      await flush();
      expect(setEnabledCalls).toEqual([
        { id: DEVICE_ID, enabled: true },
        { id: DEVICE_ID, enabled: false },
      ]);
      expect(dialogAlert).not.toHaveBeenCalled();
      expect(openSettings).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      disposeRegistration();
      cleanup();
    }
  });

  it("does not loop registrations on server updates, unchanged tokens, refused tokens, or failed storage writes", async () => {
    let registerCalls = 0;
    activeRpc.onRegister = () => {
      registerCalls += 1;
    };
    const pushTokenListeners: Array<(token: { type: string; data: string }) => void> = [];
    const emitPushToken = (data: string) => {
      for (const listener of pushTokenListeners) listener({ type: "ios", data });
    };
    vi.spyOn(Notifications, "getPermissionsAsync").mockResolvedValue({
      granted: true,
      canAskAgain: true,
    } as never);
    const getPushToken = vi
      .spyOn(Notifications, "getDevicePushTokenAsync")
      .mockResolvedValue({ type: "ios", data: "aabbccdd" } as never);
    vi.spyOn(Notifications, "addPushTokenListener").mockImplementation((listener) => {
      pushTokenListeners.push(
        listener as unknown as (token: { type: string; data: string }) => void,
      );
      return { remove: vi.fn() };
    });
    vi.spyOn(iosApsEnvironment, "resolveIosMailApsEnvironment").mockReturnValue("sandbox");
    vi.spyOn(imperativePersistence, "loadOrCreateMailboxDeviceId").mockResolvedValue(DEVICE_ID);
    vi.spyOn(imperativePersistence, "loadMailboxDeviceRegistrations").mockResolvedValue({});
    vi.spyOn(imperativePersistence, "loadMailboxNotificationPrompted").mockResolvedValue(true);
    vi.spyOn(imperativePersistence, "saveMailboxDeviceRegistration").mockRejectedValue(
      new Error("storage write failed"),
    );

    const expoConfig = Constants.expoConfig as { ios?: { bundleIdentifier?: string } };
    const previousIos = expoConfig.ios;
    expoConfig.ios = { bundleIdentifier: "com.example.app" };

    const { mailboxNode, cleanup } = installMailboxRpc([]);
    const disposeRegistration = installMailDeviceRegistration();

    try {
      await flush();
      expect(registerCalls).toBe(1);
      expect(getPushToken).toHaveBeenCalledTimes(1);

      mailboxNode.setInitialValue(
        AsyncResult.success({
          mails: [],
          icons: {},
          now: NOW,
          counts: { open: 0, incoming: 0 },
          stuck: [],
          closedRevision: 1,
          notifications: {
            hasApnsKey: true,
            devices: [
              {
                id: DEVICE_ID,
                name: "iPhone",
                kind: "iphone" as const,
                enabled: true,
                hasToken: true,
              },
            ],
          },
        }),
      );
      await flush();
      expect(registerCalls).toBe(1);
      expect(getPushToken).toHaveBeenCalledTimes(1);

      mailboxNode.setInitialValue(
        AsyncResult.success({
          mails: [],
          icons: {},
          now: NOW,
          counts: { open: 0, incoming: 0 },
          stuck: [],
          closedRevision: 2,
          notifications: {
            hasApnsKey: true,
            devices: [
              {
                id: DEVICE_ID,
                name: "iPhone",
                kind: "iphone" as const,
                enabled: true,
                hasToken: false,
              },
            ],
          },
        }),
      );
      await flush();
      emitPushToken("aabbccdd");
      await flush();
      expect(registerCalls).toBe(1);
      expect(getPushToken).toHaveBeenCalledTimes(1);

      emitPushToken("11223344");
      await flush();
      expect(registerCalls).toBe(2);
      expect(getPushToken).toHaveBeenCalledTimes(1);

      mailboxNode.setInitialValue(
        AsyncResult.success({
          mails: [],
          icons: {},
          now: NOW,
          counts: { open: 0, incoming: 0 },
          stuck: [],
          closedRevision: 3,
          notifications: {
            hasApnsKey: true,
            devices: [],
          },
        }),
      );
      await flush();
      expect(registerCalls).toBe(2);
      expect(getPushToken).toHaveBeenCalledTimes(1);
    } finally {
      expoConfig.ios = previousIos;
      disposeRegistration();
      cleanup();
    }
  });
});
