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
import * as iosApsEnvironment from "../mailbox/iosApsEnvironment";
import { installMailDeviceRegistration } from "../mailbox/mailDeviceRegistration";
import { mailboxEnvironment } from "../mailbox/mailboxState";
import { AppearancePreferencesProvider } from "./appearance/AppearancePreferencesProvider";
import { SettingsNotificationsRouteScreen } from "./SettingsNotificationsRouteScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-settings-mail");
const DEVICE_ID = "00000000-0000-4000-8000-000000000909";

afterEach(() => {
  vi.restoreAllMocks();
});

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("SettingsNotificationsRouteScreen mail notifications switch", () => {
  it("reflects and toggles the server device switch without asking to disable all OS notifications", async () => {
    const setEnabledCalls: Array<MailSetDeviceEnabledInput> = [];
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
              [WS_METHODS.mailboxRegisterDevice]: () => Effect.void,
              [WS_METHODS.mailboxSetDeviceEnabled]: (input: MailSetDeviceEnabledInput) =>
                Effect.sync(() => {
                  setEnabledCalls.push(input);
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

    const unmounts: Array<() => void> = [];
    const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
      const node = appAtomRegistry.ensureNode(atom);
      node.setInitialValue(value);
      unmounts.push(appAtomRegistry.mount(atom));
      return node;
    };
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

    hold(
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
    hold(mobilePreferencesAtom, AsyncResult.success({}));
    hold(environmentCatalog.catalogValueAtom, { isReady: true, entries });
    hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    hold(serverEnvironment.configValueAtom(ENV), {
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
    hold(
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
    const now = IsoDateTime.make("2026-12-25T20:00:00.000Z");
    const mailboxNode = hold(
      mailboxEnvironment.mailbox(ENV),
      AsyncResult.success({
        mails: [],
        icons: {},
        now,
        counts: { open: 0, incoming: 0 },
        stuck: [],
        closedRevision: 0,
        notifications: {
          hasApnsKey: true,
          devices: [
            {
              id: DEVICE_ID,
              name: "iPhone",
              kind: "iphone" as const,
              enabled: false,
              hasToken: true,
            },
          ],
        },
      }),
    );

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
            now,
            counts: { open: 0, incoming: 0 },
            stuck: [],
            closedRevision: 0,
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
      for (const unmount of unmounts.reverse()) unmount();
    }
  });
});
