import {
  countPinTagMembers,
  isDefaultPinTagCatalog,
  removedPinTagsInUse,
} from "@t3tools/client-runtime/pin-tag-editor";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  DEFAULT_PIN_TAGS,
  type EnvironmentId,
  type PinTagDefinition,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { getMessages, type M, msg, part, plural } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { createPinClassStore, type PinClasses, type PinClassMachine } from "./pinClassStore";

const storedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.settingsValueAtom(environmentId))?.pinTags ?? DEFAULT_PIN_TAGS,
  ).pipe(Atom.withLabel(`mobile:stored-pin-classes:${environmentId}`)),
);

const store = createPinClassStore({
  registry: appAtomRegistry,
  storedAtom,
  connectionAtom: environmentSession.initialConfigValueAtom,
  mayWrite: (environmentId) => readEnvironmentScope(environmentId, AuthSettingsWriteScope),
  updateSettings: async (request) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      request,
      { reportFailure: false },
    );
    if (result._tag !== "Failure") {
      return { failed: false, message: null, saved: result.value.pinTags };
    }
    if (isAtomCommandInterrupted(result)) return { failed: true, message: null };
    const error = squashAtomCommandFailure(result);
    return { failed: true, message: error instanceof Error ? error.message : String(error) };
  },
  onFailures: (messages) => {
    void getMessages().then((m) =>
      Dialog.alert(m(msg("Could not save settings")), messages.join("\n\n")),
    );
  },
});

export const pendingPinClassesAtom = store.pendingAtom;
export const editPinClasses = store.edit;

/** The classes `next` drops that threads still carry, counted when asked rather than kept up. */
function removedInUse(
  machines: ReadonlyArray<PinClassMachine>,
  classes: PinClasses,
  next: PinClasses,
) {
  const removed = removedPinTagsInUse(
    // Every selected machine's list is replaced, so a class only one of them has counts too.
    [
      classes,
      ...machines.map(({ environmentId }) => appAtomRegistry.get(storedAtom(environmentId))),
    ],
    next,
    countPinTagMembers(
      appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      new Set(machines.map(({ environmentId }) => environmentId)),
    ),
  );
  return {
    count: removed.reduce((total, entry) => total + entry.count, 0),
    labels: removed.map(({ label }) => label).join(", "),
  };
}

/** Asks first when pinned threads carry the class; `onDeleted` runs once it is gone. */
export function deletePinClass(
  machines: ReadonlyArray<PinClassMachine>,
  classes: PinClasses,
  definition: PinTagDefinition,
  m: M,
  onDeleted: () => void,
) {
  const without = (current: PinClasses) =>
    current.some(({ slug }) => slug === definition.slug)
      ? current.filter(({ slug }) => slug !== definition.slug)
      : current;
  const remove = () => {
    if (editPinClasses(machines, without)) onDeleted();
  };
  const { count, labels } = removedInUse(machines, classes, without(classes));
  if (count === 0) {
    remove();
    return;
  }
  Dialog.confirm({
    title: m(msg`Delete ${{ label: definition.label }}?`),
    message: m(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} thread is pinned as ${{ labels }}. It stays pinned, as plain Pin.`,
          other: part`${{ count }} threads are pinned as ${{ labels }}. They stay pinned, as plain Pin.`,
        },
      )}`,
    ),
    confirmText: m(msg("Delete class")),
    destructive: true,
    onConfirm: remove,
  });
}

export function canResetPinClasses(classes: PinClasses, differs: boolean): boolean {
  return differs || !isDefaultPinTagCatalog(classes);
}

export function resetPinClasses(
  machines: ReadonlyArray<PinClassMachine>,
  classes: PinClasses,
  m: M,
) {
  const { count, labels } = removedInUse(machines, classes, DEFAULT_PIN_TAGS);
  Dialog.confirm({
    title: m(msg("Reset pin classes to default?")),
    message:
      count === 0
        ? m(msg("Your own classes and changes are removed."))
        : m(
            msg`${plural(
              { count },
              {
                one: part`${{ count }} thread is pinned as ${{ labels }}, which the reset removes. It stays pinned, as plain Pin.`,
                other: part`${{ count }} threads are pinned as ${{ labels }}, which the reset removes. They stay pinned, as plain Pin.`,
              },
            )}`,
          ),
    confirmText: m(msg("Reset to default")),
    destructive: true,
    onConfirm: () => {
      // A new list each time: the first machine may show the defaults while another differs.
      editPinClasses(machines, () => [...DEFAULT_PIN_TAGS]);
    },
  });
}
