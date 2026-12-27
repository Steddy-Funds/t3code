import { useAtomValue } from "@effect/atom-react";
import { resolveSigningSendState } from "@t3tools/client-runtime/signed-message-ui";
import type {
  EnvironmentId,
  IdentityOverridesSnapshot,
  IdentityRosterSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  mobileSigningKeys,
  type MobileSigningKeysState,
  resolveMobileSigningKey,
} from "../identity/signingKeys";
import { appAtomRegistry } from "./atom-registry";
import { identityEnvironment, serverEnvironment } from "./server";

const NO_OVERRIDES_FOR_UNSUPPORTED_HOST: IdentityOverridesSnapshot = {
  overrides: [],
};

export const offersSignedMessagesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .signedMessages === true,
  ).pipe(Atom.withLabel(`mobile:signed-messages:offered:${environmentId}`)),
);

export const signedMessagesOnlyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.settings.signedMessagesOnly === true,
  ).pipe(Atom.withLabel(`mobile:signed-messages:signed-only:${environmentId}`)),
);

const nullRosterAtom = Atom.make<IdentityRosterSnapshot | null>(null).pipe(
  Atom.withLabel("mobile:signed-messages:roster:null"),
);

const nullOverridesAtom = Atom.make<IdentityOverridesSnapshot | null>(null).pipe(
  Atom.withLabel("mobile:signed-messages:overrides:null"),
);

const falseAtom = Atom.make(false).pipe(Atom.withLabel("mobile:signed-messages:false"));

export const environmentRosterAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityRosterSnapshot | null => {
    if (!get(offersSignedMessagesAtom(environmentId))) return null;
    return get(identityEnvironment.rosterValue(environmentId));
  }).pipe(Atom.withLabel(`mobile:signed-messages:roster:${environmentId}`)),
);

export const environmentOverridesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): IdentityOverridesSnapshot | null => {
    if (!get(offersSignedMessagesAtom(environmentId))) {
      return NO_OVERRIDES_FOR_UNSUPPORTED_HOST;
    }
    return get(identityEnvironment.overridesValue(environmentId));
  }).pipe(Atom.withLabel(`mobile:signed-messages:overrides:${environmentId}`)),
);

export function useOffersSignedMessages(environmentId: EnvironmentId | null | undefined): boolean {
  return useAtomValue(environmentId ? offersSignedMessagesAtom(environmentId) : falseAtom);
}

export function useSignedMessagesOnly(environmentId: EnvironmentId | null | undefined): boolean {
  return useAtomValue(environmentId ? signedMessagesOnlyAtom(environmentId) : falseAtom);
}

export function useEnvironmentRoster(
  environmentId: EnvironmentId | null | undefined,
): IdentityRosterSnapshot | null {
  return useAtomValue(environmentId ? environmentRosterAtom(environmentId) : nullRosterAtom);
}

export function useEnvironmentOverrides(
  environmentId: EnvironmentId | null | undefined,
): IdentityOverridesSnapshot | null {
  return useAtomValue(environmentId ? environmentOverridesAtom(environmentId) : nullOverridesAtom);
}

const recipientRostersAtom = Atom.family((key: string) => {
  const ids = JSON.parse(key) as EnvironmentId[];
  return Atom.make((get) => ids.map((id) => ({ id, roster: get(environmentRosterAtom(id)) }))).pipe(
    Atom.withLabel(`mobile:signed-messages:recipient-rosters:${key}`),
  );
});

export function useSignedOnlyRecipient(
  recipients: ReadonlyArray<EnvironmentId>,
): EnvironmentId | undefined {
  const keys = useMobileSigningKeysLoadState();
  const rosters = useAtomValue(
    recipientRostersAtom(JSON.stringify(recipients.length > 1 ? recipients : [])),
  );
  if (keys.status !== "ready") return recipients[0];
  return (
    rosters.find(
      ({ id, roster }) =>
        resolveSigningSendState({
          offersSignedMessages: true,
          signedMessagesOnly: true,
          roster,
          key: resolveMobileSigningKey(keys.state, { environmentId: id }),
        }).status === "blocked",
    )?.id ?? recipients[0]
  );
}

export { activeMobileSigningKey, resolveMobileSigningKey } from "../identity/signingKeys";

export const mobileSigningKeysStateAtom = mobileSigningKeys.stateAtom;

export function useMobileSigningKeysLoadState() {
  const result = useAtomValue(mobileSigningKeysStateAtom);
  if (AsyncResult.isSuccess(result)) {
    return { status: "ready", state: result.value } as const;
  }
  if (AsyncResult.isInitial(result) || result.waiting) {
    return { status: "loading", state: null } as const;
  }
  return { status: "error", state: null } as const;
}

export function useMobileSigningKeysState(): MobileSigningKeysState | null {
  const result = useAtomValue(mobileSigningKeysStateAtom);
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshMobileSigningKeysState() {
  appAtomRegistry.refresh(mobileSigningKeysStateAtom);
}
