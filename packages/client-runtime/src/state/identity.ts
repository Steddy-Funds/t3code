import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type EnvironmentId,
  type IdentityGetOverridesInput,
  type IdentityOverridesSnapshot,
  type IdentityResolveQuoteInput,
  type IdentityRosterSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded, subscribe } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
} from "./runtime.ts";

export const EMPTY_IDENTITY_OVERRIDES_SNAPSHOT: IdentityOverridesSnapshot = {
  overrides: [],
};

export function createIdentityEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const roster = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(() =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            subscribe(WS_METHODS.identitySubscribeRoster, {}).pipe(
              Stream.catch(() => Stream.succeed(EMPTY_IDENTITY_ROSTER_SNAPSHOT)),
            ),
          ),
        ),
      )
      .pipe(
        Atom.setIdleTTL(30_000),
        Atom.withLabel(`environment-data:identity:roster:${environmentId}`),
      ),
  );

  const rosterValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityRosterSnapshot => {
      const state = get(roster(environmentId));
      return AsyncResult.getOrElse(state, () => EMPTY_IDENTITY_ROSTER_SNAPSHOT);
    }).pipe(Atom.withLabel(`environment-data:identity:roster-value:${environmentId}`)),
  );

  const overrides = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(() =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            subscribe(WS_METHODS.identitySubscribeOverrides, {}).pipe(
              Stream.catch(() => Stream.succeed(EMPTY_IDENTITY_OVERRIDES_SNAPSHOT)),
            ),
          ),
        ),
      )
      .pipe(
        Atom.setIdleTTL(30_000),
        Atom.withLabel(`environment-data:identity:overrides:${environmentId}`),
      ),
  );

  const overridesValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityOverridesSnapshot => {
      const state = get(overrides(environmentId));
      return AsyncResult.getOrElse(state, () => EMPTY_IDENTITY_OVERRIDES_SNAPSHOT);
    }).pipe(Atom.withLabel(`environment-data:identity:overrides-value:${environmentId}`)),
  );

  return {
    roster,
    rosterValue,
    overrides,
    overridesValue,
    getRoster: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:identity:get-roster",
      staleTimeMs: 10_000,
      execute: () => requestGuarded(WS_METHODS.identityGetRoster, {}),
    }),
    resolveQuote: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:identity:resolve-quote",
      staleTimeMs: 30_000,
      execute: (input: IdentityResolveQuoteInput) =>
        requestGuarded(WS_METHODS.identityResolveQuote, input),
    }),
    getSignedBlock: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:get-signed-block",
      tag: WS_METHODS.identityGetSignedBlock,
    }),
    recordOverride: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:record-override",
      tag: WS_METHODS.identityRecordOverride,
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(overrides(environmentId));
        }),
    }),
    getOverrides: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:identity:get-overrides",
      staleTimeMs: 10_000,
      execute: (input: IdentityGetOverridesInput) =>
        requestGuarded(WS_METHODS.identityGetOverrides, input),
    }),
    overrideHolders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:override-holders",
      tag: WS_METHODS.identityOverrideHolders,
    }),
    notifyOverride: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:notify-override",
      tag: WS_METHODS.identityNotifyOverride,
    }),
    getConfirmPayload: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:get-confirm-payload",
      tag: WS_METHODS.identityGetConfirmPayload,
    }),
    confirmMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:confirm-message",
      tag: WS_METHODS.identityConfirmMessage,
    }),
  };
}
