import { createFireShelfAtoms } from "@t3tools/client-runtime/state/fire-shelf";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import {
  sortOlderSettledScopes,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { fireHistoryRevisionAtom } from "./fireEnvironment";

const { shelfAtom } = createFireShelfAtoms(connectionAtomRuntime, {
  navigationThreadShellsAtom: environmentThreadShells.navigationThreadShellsAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  revisionAtom: fireHistoryRevisionAtom,
});

export function useFireShelf(scopes: ReadonlyArray<OlderSettledScope>, onScreen: boolean) {
  const sorted = sortOlderSettledScopes(scopes);
  const key = JSON.stringify(sorted);
  const [opened, setOpened] = useState({ key, visible: 0 });
  const visible = opened.key === key ? opened.visible : 0;
  const { items, failed } = useAtomValueWhileVisible(
    shelfAtom(JSON.stringify([sorted, visible])),
    onScreen,
  );
  const more = () => setOpened({ key, visible: visible + THREAD_LIST_SETTLED_PAGE_COUNT });
  return {
    items,
    toggle: () => (visible ? setOpened({ key, visible: 0 }) : more()),
    showMore: () => {
      if (failed.length === 0) more();
      else for (const atom of failed) appAtomRegistry.refresh(atom);
    },
  };
}
