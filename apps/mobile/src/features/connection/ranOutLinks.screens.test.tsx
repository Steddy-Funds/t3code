import { RegistryContext } from "@effect/atom-react";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthClientSession,
  AuthSessionId,
  EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { connectionAtomRuntime } from "../../connection/runtime";
import { authEnvironment } from "../../state/auth";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { RanOutLinksSection } from "./RanOutLinksSection";

const environmentId = EnvironmentId.make("studio");
const NOW = Date.parse("2026-01-05T18:00:00Z");
const DAY_MS = 86_400_000;

const link = (
  label: string,
  expiresInDays: number,
  stopped: Pick<AuthClientSession, "stoppedThreads">,
): AuthClientSession => ({
  sessionId: AuthSessionId.make(label),
  subject: label,
  scopes: [],
  method: "bearer-access-token",
  client: { label, deviceType: "unknown" },
  issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  expiresAt: DateTime.makeUnsafe(NOW + expiresInDays * DAY_MS),
  lastConnectedAt: null,
  connected: false,
  current: false,
  ...stopped,
});

async function open(clientSessions: ReadonlyArray<AuthClientSession>) {
  const registry = AtomRegistry.make();
  const holds = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  holds(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  holds(mobilePreferencesAtom, AsyncResult.success({}));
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
      scopes: [AuthAccessReadScope, AuthAccessWriteScope],
    }),
  );
  holds(
    authEnvironment.accessChanges({ environmentId, input: null }),
    AsyncResult.success({
      version: 1,
      revision: 1,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions },
    }),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.setSystemTime(NOW);
  const revoked: unknown[] = [];
  const revoke = vi
    .spyOn(authEnvironment.revokeClient, "run")
    .mockImplementation((_, call) => Effect.sync(() => void revoked.push(call)) as never);
  const alert = vi.spyOn(Alert, "alert");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>
          <RanOutLinksSection environmentId={environmentId} environmentLabel="studio" />
        </AppearancePreferencesProvider>
      </RegistryContext>,
    ),
  );
  return {
    revoked,
    alert,
    text: () => container.textContent,
    press: (name: string) =>
      act(async () => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.click()),
    [Symbol.asyncDispose]: async () => {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      for (const spy of [revoke, alert]) spy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

it("removes a link that ran out and still stops threads only once told that they go on", async () => {
  await using screen = await open([
    link("Laptop", -1, { stoppedThreads: 3 }),
    link("Desk", 1, { stoppedThreads: 2 }),
    link("Tablet", -1, {}),
  ]);
  expect(screen.text()).toBe(
    "Linked to studioLaptopThis link ran out but still stops 3 threads.Remove",
  );

  await screen.press("Remove Laptop");
  expect(screen.alert.mock.lastCall!.slice(0, 2)).toEqual([
    "Remove Laptop?",
    "3 threads that a budget there stopped go on in 2 minutes, with their agents.",
  ]);
  expect(screen.revoked).toEqual([]);

  await act(async () => screen.alert.mock.lastCall![2]![1]!.onPress!());
  expect(screen.revoked).toEqual([{ environmentId, input: { sessionId: "Laptop" } }]);
});

it("shows nothing without such a link", async () => {
  await using screen = await open([
    link("Tablet", -1, {}),
    link("Phone", -1, { stoppedThreads: 0 }),
  ]);
  expect(screen.text()).toBe("");
});
