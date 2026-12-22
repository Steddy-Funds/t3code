import type { PinTagDefinition, EnvironmentId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom, type AtomRegistry } from "effect/reactivity";

export type PinClasses = ReadonlyArray<PinTagDefinition>;

interface PendingPinClasses {
  readonly save: number;
  readonly classes: PinClasses;
}

interface MachineState {
  readonly stored: PinClasses;
  readonly connection: unknown;
}

/** Follows one machine while it has saves from here to report. */
interface Watch {
  /** Saves not reported yet, oldest first; the last one shows. */
  waiting: ReadonlyArray<PendingPinClasses>;
  /** Whether the last of them has its answer. */
  answered: boolean;
  /** The newest report was not one of them: another device saved. */
  otherReported: boolean;
  machine: MachineState;
  readonly stop: () => void;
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
  /** A new value for every connection, null in between. */
  readonly connectionAtom: (environmentId: EnvironmentId) => Atom.Atom<unknown>;
  readonly mayWrite: (environmentId: EnvironmentId) => boolean;
  /** Resolves to what went wrong, or null, and to the list as the machine saved it. */
  readonly updateSettings: (request: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly patch: { readonly pinTags: PinClasses } };
  }) => Promise<{
    readonly failed: boolean;
    readonly message: string | null;
    readonly saved?: PinClasses;
  }>;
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
  const watches = new Map<EnvironmentId, Watch>();
  let lastSave = 0;

  /**
   * Shows the newest save still waiting. Once that one is answered, a list from another device wins,
   * and so does the machine's own when none of the saves changes it.
   */
  const show = (environmentId: EnvironmentId, watch: Watch) => {
    const { waiting, answered, otherReported, machine } = watch;
    const newest = waiting.at(-1);
    const done =
      answered &&
      (otherReported || waiting.every(({ classes }) => Equal.equals(classes, machine.stored)));
    if (newest !== undefined && !done) {
      setPending(environmentId, newest);
      return;
    }
    watch.waiting = [];
    watch.stop();
    watches.delete(environmentId);
    setPending(environmentId, null);
  };
  const watchMachine = (environmentId: EnvironmentId) => {
    const machineAtom = Atom.make((get): MachineState => ({
      stored: get(input.storedAtom(environmentId)),
      connection: get(input.connectionAtom(environmentId)),
    }));
    const watch: Watch = {
      waiting: [],
      answered: false,
      otherReported: false,
      machine: input.registry.get(machineAtom),
      stop: input.registry.subscribe(machineAtom, (machine) => {
        const before = watch.machine;
        watch.machine = machine;
        if (machine.stored !== before.stored) {
          // Reports come in save order, so one of ours also covers the saves before it.
          const reported = watch.waiting.findIndex(({ classes }) =>
            Equal.equals(classes, machine.stored),
          );
          watch.otherReported = reported === -1;
          watch.waiting = watch.waiting.slice(reported + 1);
        }
        // A connection opened after the answer starts from a list at least as new as the save.
        if (
          watch.answered &&
          machine.connection !== null &&
          machine.connection !== before.connection
        )
          watch.waiting = [];
        show(environmentId, watch);
      }),
    };
    watches.set(environmentId, watch);
    return watch;
  };

  const save = async ({ environmentId, label }: PinClassMachine, classes: PinClasses) => {
    const id = ++lastSave;
    const watch = watches.get(environmentId) ?? watchMachine(environmentId);
    watch.waiting = [...watch.waiting, { save: id, classes }];
    watch.answered = false;
    show(environmentId, watch);
    const { failed, message, saved } = await input.updateSettings({
      environmentId,
      input: { patch: { pinTags: classes } },
    });
    if (watch.waiting.length > 0) {
      const newest = watch.waiting.at(-1)?.save === id;
      watch.waiting = failed
        ? watch.waiting.filter((entry) => entry.save !== id)
        : watch.waiting.map((entry) =>
            entry.save === id ? { save: id, classes: saved ?? classes } : entry,
          );
      if (newest) watch.answered = true;
      // Saves to a machine go out one by one: the next one replaces whatever was reported by now.
      else if (!failed) watch.otherReported = false;
      show(environmentId, watch);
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
