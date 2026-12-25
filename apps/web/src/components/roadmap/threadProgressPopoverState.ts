import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { createThreadDialog } from "../chat/threadOverlayRetention";

export const threadProgressPopover = createThreadDialog("roadmap:thread-progress-popover");
export const openThreadProgressPopover = threadProgressPopover.open;

export function useThreadProgressPopoverRequest() {
  return useSyncExternalStore(
    (onStoreChange) => appAtomRegistry.subscribe(threadProgressPopover.atom, onStoreChange),
    () => appAtomRegistry.get(threadProgressPopover.atom),
    () => null,
  );
}
