// The fake environment for a component rendered without AppRoot: its session sits behind the app's
// own connection runtime, so no module is replaced and `answerRpc` answers the component's calls.
import { useAtomInitialValues } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ReactNode } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import * as Runtime from "~/lib/runtime";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { ENVIRONMENT_ID, fakeDriver } from "./fakeEnvironment";

const target = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
});

const layerConnected = Layer.effect(
  EnvironmentRegistry.EnvironmentRegistry,
  Effect.gen(function* () {
    const entry = { target } as ConnectionCatalogEntry;
    const lease = yield* fakeDriver.connect(entry);
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(lease.session)),
      prepared: yield* SubscriptionRef.make(Option.some(lease.prepared)),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const provideStream = <A, E, R>(_id: unknown, stream: Stream.Stream<A, E, R>) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    return EnvironmentRegistry.EnvironmentRegistry.of({
      entries: yield* SubscriptionRef.make(new Map([[ENVIRONMENT_ID, entry]])),
      networkStatus: yield* SubscriptionRef.make("online" as const),
      run: <A, E, R>(_id: unknown, effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      runStream: provideStream,
      followStream: provideStream,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  }),
);

const INITIAL_VALUES = [
  [connectionAtomRuntime.layer, Layer.mergeAll(Runtime.layer, layerConnected)],
] as const;

function Connection(props: { readonly children: ReactNode }) {
  useAtomInitialValues(INITIAL_VALUES);
  return props.children;
}

/** Connects the app's own registry to the installed fake environment. */
export function FakeEnvironmentConnection(props: { readonly children: ReactNode }) {
  return (
    <AppAtomRegistryProvider>
      <Connection>{props.children}</Connection>
    </AppAtomRegistryProvider>
  );
}
