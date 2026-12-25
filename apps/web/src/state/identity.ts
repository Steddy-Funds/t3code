import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type UnsignedMessagesPage,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createGuardedEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "@t3tools/client-runtime/state/runtime";
import { subscribe } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";

function createIdentityEnvironmentAtoms() {
  const roster = createGuardedEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:identity:roster",
    tag: WS_METHODS.identityGetRoster,
    staleTimeMs: 10_000,
  });

  const lastRoster = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<IdentityRosterSnapshot | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:identity:last-roster:${environmentId}`),
    ),
  );

  const rosterStream = Atom.family((environmentId: EnvironmentId) => {
    const kept = lastRoster(environmentId);
    const stream = connectionAtomRuntime
      .atom(() =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() => subscribe(WS_METHODS.identitySubscribeRoster, {})),
        ),
      )
      .pipe(
        Atom.setIdleTTL(0),
        Atom.withLabel(`environment-data:identity:roster-stream:${environmentId}`),
      );
    return Atom.readable(
      (get) => {
        const previous = get(kept);
        const live = get(stream);
        if (AsyncResult.isSuccess(live)) {
          if (previous !== null && previous.log.length > live.value.log.length) {
            return AsyncResult.success(previous);
          }
          if (previous === null || live.value.log.length > previous.log.length) {
            get.set(kept, live.value);
          }
          return live;
        }
        const fallback = get(roster({ environmentId, input: {} }));
        if (AsyncResult.isSuccess(fallback)) {
          if (previous !== null && previous.log.length > fallback.value.log.length) {
            return AsyncResult.success(previous);
          }
          if (previous === null || fallback.value.log.length > previous.log.length) {
            get.set(kept, fallback.value);
          }
          return fallback;
        }
        if (previous !== null && live._tag === "Initial") {
          return AsyncResult.success(previous, { waiting: true });
        }
        return live;
      },
      (refresh) => {
        refresh(roster({ environmentId, input: {} }));
        refresh(stream);
      },
    ).pipe(
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-data:identity:live-roster:${environmentId}`),
    );
  });

  const unsignedMessages = createGuardedEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:identity:unsigned-messages",
    tag: WS_METHODS.identityListUnsignedMessages,
    staleTimeMs: 10_000,
  });

  const refreshRoster = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(roster({ environmentId, input: {} }));
    });

  const refreshUnsignedMessages = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    Effect.sync(() => {
      registry.refresh(unsignedMessages({ environmentId, input: {} }));
    });

  return {
    roster,
    rosterStream,
    unsignedMessages,
    pinFirst: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:pin-first",
      tag: WS_METHODS.identityPinFirst,
      onSuccess: ({ environmentId }, registry, snapshot) =>
        Effect.sync(() => {
          registry.set(lastRoster(environmentId), snapshot);
        }).pipe(Effect.andThen(refreshRoster(registry, environmentId))),
    }),
    appendRosterEntry: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:append-roster-entry",
      tag: WS_METHODS.identityAppendRosterEntry,
      onSuccess: ({ environmentId }, registry, snapshot) =>
        Effect.sync(() => {
          registry.set(lastRoster(environmentId), snapshot);
        }).pipe(Effect.andThen(refreshRoster(registry, environmentId))),
    }),
    syncRoster: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:sync-roster",
      tag: WS_METHODS.identitySyncRoster,
      onSuccess: ({ environmentId }, registry, result) =>
        Effect.sync(() => {
          registry.set(lastRoster(environmentId), result.roster);
        }).pipe(Effect.andThen(refreshRoster(registry, environmentId))),
    }),
    fetchGitHubKeys: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:fetch-github-keys",
      tag: WS_METHODS.identityFetchGitHubKeys,
    }),
    checkGitHubKey: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:check-github-key",
      tag: WS_METHODS.identityCheckGitHubKey,
    }),
    getConfirmPayload: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:get-confirm-payload",
      tag: WS_METHODS.identityGetConfirmPayload,
    }),
    confirmMessage: createEnvironmentRpcCommand(connectionAtomRuntime, {
      label: "environment-data:identity:confirm-message",
      tag: WS_METHODS.identityConfirmMessage,
      onSuccess: ({ environmentId }, registry) => refreshUnsignedMessages(registry, environmentId),
    }),
  };
}

export const identityEnvironment = createIdentityEnvironmentAtoms();

export const identityRostersAtom = environmentAtomList("identity:rosters", (environmentId) =>
  identityEnvironment.rosterStream(environmentId),
);

export const identityUnsignedMessagesAtom = environmentAtomList(
  "identity:unsigned-messages",
  (environmentId) => identityEnvironment.unsignedMessages({ environmentId, input: {} }),
);

export function readRosterSnapshotResult(
  result: AsyncResult.AsyncResult<IdentityRosterSnapshot, unknown> | undefined,
): {
  readonly snapshot: IdentityRosterSnapshot | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
} {
  if (result === undefined) {
    return { snapshot: null, isPending: false, hasError: false };
  }
  if (AsyncResult.isSuccess(result)) {
    return { snapshot: result.value, isPending: result.waiting, hasError: false };
  }
  if (result._tag === "Failure") {
    return {
      snapshot: AsyncResult.getOrElse(result, () => null),
      isPending: result.waiting,
      hasError: true,
    };
  }
  return { snapshot: null, isPending: true, hasError: false };
}

export function readUnsignedMessagesResult(
  result: AsyncResult.AsyncResult<UnsignedMessagesPage, unknown> | undefined,
): {
  readonly page: UnsignedMessagesPage | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
} {
  if (result === undefined) {
    return { page: null, isPending: false, hasError: false };
  }
  if (AsyncResult.isSuccess(result)) {
    return { page: result.value, isPending: result.waiting, hasError: false };
  }
  if (result._tag === "Failure") {
    return {
      page: AsyncResult.getOrElse(result, () => null),
      isPending: result.waiting,
      hasError: true,
    };
  }
  return { page: null, isPending: true, hasError: false };
}

export { EMPTY_IDENTITY_ROSTER_SNAPSHOT };
