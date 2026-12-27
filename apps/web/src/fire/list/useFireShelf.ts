import { useAtomValue } from "@effect/atom-react";
import { createFireShelfAtoms } from "@t3tools/client-runtime/state/fire-shelf";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import {
  type OlderSettledScope,
  sortOlderSettledScopes,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";

const revisionAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));

export function refreshFireHistory(environmentId: EnvironmentId) {
  appAtomRegistry.update(revisionAtom(environmentId), (revision) => revision + 1);
}

const { liveFiresAtom, shelfAtom } = createFireShelfAtoms(connectionAtomRuntime, {
  navigationThreadShellsAtom: environmentThreadShells.navigationThreadShellsAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  revisionAtom,
});

export { liveFiresAtom };

export function useFireShelf(scopes: readonly OlderSettledScope[], expanded = false) {
  const sorted = sortOlderSettledScopes(scopes);
  const key = JSON.stringify(sorted);
  const initial = expanded ? THREAD_LIST_SETTLED_PAGE_COUNT : 0;
  const [opened, setOpened] = useState({ key, visible: initial });
  const visible = opened.key === key ? opened.visible : initial;
  const { items, failed } = useAtomValue(shelfAtom(JSON.stringify([sorted, visible])));
  const more = () => setOpened({ key, visible: visible + THREAD_LIST_SETTLED_PAGE_COUNT });
  return {
    items,
    toggle: () => (visible ? setOpened({ key, visible: 0 }) : more()),
    showMore: () => {
      if (!failed.length) more();
      else for (const atom of failed) appAtomRegistry.refresh(atom);
    },
  };
}
