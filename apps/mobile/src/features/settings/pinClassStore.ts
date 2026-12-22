import type { PinTagDefinition, EnvironmentId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom, type AtomRegistry } from "effect/reactivity";

export type PinClasses = ReadonlyArray<PinTagDefinition>;

interface PendingPinClasses {
  readonly save: number;
  readonly classes: PinClasses;
}

export interface PinClassMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function shownPinClasses(
  stored: PinClasses,
  pending: PendingPinClasses | undefined,
): PinClasses {
  return pending?.classes ?? stored;
}

/** Edits a machine's pin class list and saves it as its `pinTags` setting. */
export function createPinClassStore(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly storedAtom: (environmentId: EnvironmentId) => Atom.Atom<PinClasses>;
  readonly mayWrite: (environmentId: EnvironmentId) => boolean;
  /** Resolves to what went wrong, or null. */
  readonly updateSettings: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly patch: { readonly pinTags: PinClasses } };
  }) => Promise<{ readonly failed: boolean; readonly message: string | null }>;
  readonly onFailures: (messages: ReadonlyArray<string>) => void;
}) {
  /**
   * Lists saved here that the machine has not reported back yet. A save sends the whole list, so
   * the next edit has to build on the one still in flight.
   */
  const pendingAtom = Atom.make<ReadonlyMap<EnvironmentId, PendingPinClasses>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("mobile:pending-pin-classes"),
  );
  const setPending = (environmentId: EnvironmentId, pending: PendingPinClasses | null) => {
    input.registry.update(pendingAtom, (current) => {
      const next = new Map(current);
      if (pending === null) next.delete(environmentId);
      else next.set(environmentId, pending);
      return next;
    });
  };
  const isLatest = (environmentId: EnvironmentId, save: number) =>
    input.registry.get(pendingAtom).get(environmentId)?.save === save;
  /** The saved list shows until the machine reports a change; from then on only its own list counts. */
  const showUntilReported = (environmentId: EnvironmentId, save: number) => {
    const storedAtom = input.storedAtom(environmentId);
    const before = input.registry.get(storedAtom);
    const unsubscribe = input.registry.subscribe(storedAtom, (stored) => {
      if (Equal.equals(stored, before)) return;
      unsubscribe();
      if (isLatest(environmentId, save)) setPending(environmentId, null);
    });
  };
  let lastSave = 0;

  const save = async ({ environmentId, label }: PinClassMachine, classes: PinClasses) => {
    const id = ++lastSave;
    setPending(environmentId, { save: id, classes });
    const { failed, message } = await input.updateSettings({
      environmentId,
      input: { patch: { pinTags: classes } },
    });
    // A later save carries this one's edits, so it alone decides what shows.
    if (isLatest(environmentId, id)) {
      if (failed || Equal.equals(input.registry.get(input.storedAtom(environmentId)), classes))
        setPending(environmentId, null);
      else showUntilReported(environmentId, id);
    }
    return message === null ? null : `${label}: ${message}`;
  };

  return {
    pendingAtom,
    /**
     * Edits the first machine's list and saves the result to every machine, as the desktop's
     * editor does. Returns false when nothing was sent.
     */
    edit(
      machines: ReadonlyArray<PinClassMachine>,
      update: (classes: PinClasses) => PinClasses,
    ): boolean {
      const shown = machines[0];
      if (
        shown === undefined ||
        !machines.every(({ environmentId }) => input.mayWrite(environmentId))
      )
        return false;
      const current = shownPinClasses(
        input.registry.get(input.storedAtom(shown.environmentId)),
        input.registry.get(pendingAtom).get(shown.environmentId),
      );
      const next = update(current);
      if (next === current) return false;
      void Promise.all(machines.map((machine) => save(machine, next))).then((outcomes) => {
        const messages = outcomes.filter((outcome) => outcome !== null);
        if (messages.length > 0) input.onFailures(messages);
      });
      return true;
    },
  };
}
