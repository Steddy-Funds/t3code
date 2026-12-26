import { createIdentityEnvironmentAtoms } from "@t3tools/client-runtime/state/identity";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type IdentityRosterSnapshot,
  type UnsignedMessagesPage,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";

export const identityEnvironment = createIdentityEnvironmentAtoms(connectionAtomRuntime);

export const loadUnsignedPage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:identity:older-unsigned-messages",
  tag: WS_METHODS.identityListUnsignedMessages,
});

export const identityRostersAtom = environmentAtomList("identity:rosters", (environmentId) =>
  identityEnvironment.roster(environmentId),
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
      snapshot: null,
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
