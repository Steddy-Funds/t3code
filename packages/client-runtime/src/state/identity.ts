import {
  type EnvironmentId,
  type IdentityGetOverridesInput,
  type IdentityOverridesSnapshot,
  type IdentityResolveQuoteInput,
  type IdentityRosterSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createGuardedEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export const EMPTY_IDENTITY_OVERRIDES_SNAPSHOT: IdentityOverridesSnapshot = {
  overrides: [],
};

export function createIdentityEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const rosterStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:identity:roster",
    tag: WS_METHODS.identitySubscribeRoster,
    idleTtlMs: 30_000,
  });
  const roster = (environmentId: EnvironmentId) => rosterStream({ environmentId, input: {} });
  const rosterValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityRosterSnapshot | null => {
      const state = get(roster(environmentId));
      return AsyncResult.isSuccess(state) ? state.value : null;
    }).pipe(Atom.withLabel(`environment-data:identity:roster-value:${environmentId}`)),
  );
  const overridesStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:identity:overrides",
    tag: WS_METHODS.identitySubscribeOverrides,
    idleTtlMs: 30_000,
  });
  const overrides = (environmentId: EnvironmentId) => overridesStream({ environmentId, input: {} });
  const overridesValue = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): IdentityOverridesSnapshot => {
      const state = get(overrides(environmentId));
      return AsyncResult.getOrElse(state, () => EMPTY_IDENTITY_OVERRIDES_SNAPSHOT);
    }).pipe(Atom.withLabel(`environment-data:identity:overrides-value:${environmentId}`)),
  );
  const getRoster = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:identity:get-roster",
    tag: WS_METHODS.identityGetRoster,
    staleTimeMs: 10_000,
  });
  const unsignedMessages = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:identity:unsigned-messages",
    tag: WS_METHODS.identityListUnsignedMessages,
    staleTimeMs: 10_000,
  });
  const refreshRoster = (
    { environmentId }: { environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      registry.refresh(getRoster({ environmentId, input: {} }));
    });
  return {
    roster,
    rosterValue,
    overrides,
    overridesValue,
    getRoster,
    unsignedMessages,
    pinFirst: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:pin-first",
      tag: WS_METHODS.identityPinFirst,
      onSuccess: refreshRoster,
    }),
    appendRosterEntry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:append-roster-entry",
      tag: WS_METHODS.identityAppendRosterEntry,
      onSuccess: refreshRoster,
    }),
    syncRoster: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:sync-roster",
      tag: WS_METHODS.identitySyncRoster,
      onSuccess: refreshRoster,
    }),
    fetchGitHubKeys: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:fetch-github-keys",
      tag: WS_METHODS.identityFetchGitHubKeys,
    }),
    checkGitHubKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:identity:check-github-key",
      tag: WS_METHODS.identityCheckGitHubKey,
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
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(unsignedMessages({ environmentId, input: {} }));
        }),
    }),
  };
}
