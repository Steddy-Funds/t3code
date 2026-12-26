import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useLinkedEnvironments } from "../../state/peerLinks";
import { environmentIdentitiesAtom, environmentPresentations } from "../../state/presentation";

const NO_PRESENTATION = Atom.make(null);

export function useThreadAbove(environmentId: EnvironmentId, above: ScopedThreadRef | null) {
  const elsewhere =
    above !== null && above.environmentId !== environmentId ? above.environmentId : null;
  const phase = useAtomValue(
    elsewhere === null ? NO_PRESENTATION : environmentPresentations.presentationAtom(elsewhere),
    (environment) => environment?.connection.phase ?? null,
  );
  const ownName = useAtomValue(
    environmentIdentitiesAtom,
    (machines) =>
      machines.find((machine) => machine.environmentId === above?.environmentId)?.label ?? null,
  );
  const readsThrough = elsewhere !== null && phase !== "connected" ? elsewhere : null;
  const linkedNames = useLinkedEnvironments(
    readsThrough === null ? null : environmentId,
    readsThrough === null ? [] : [readsThrough],
  );
  const linkedName = readsThrough === null ? undefined : linkedNames.get(readsThrough);
  return {
    machine: ownName ?? linkedName ?? null,
    linked:
      linkedName === undefined ? null : { viaEnvironmentId: environmentId, label: linkedName },
  };
}
