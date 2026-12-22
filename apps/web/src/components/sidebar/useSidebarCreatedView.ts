import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import * as Schema from "effect/Schema";
import { useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";

/** The sidebar's list by creation day, and how far into the older settled pages it reads. */
export function useSidebarCreatedView(projectScopeKey: string | null) {
  const [active, setActive] = useLocalStorage("t3code:sidebar:created-view", false, Schema.Boolean);
  const [tail, setTail] = useState({ scopeKey: projectScopeKey, count: 0 });
  return {
    active,
    toggle: () => setActive((value) => !value),
    /** Rows it asks the older settled pages for; 0 reads none past the shell's cut. */
    visibleCount: tail.scopeKey === projectScopeKey ? tail.count : 0,
    showOlder: (listedSettledCount: number) =>
      setTail({
        scopeKey: projectScopeKey,
        count: listedSettledCount + THREAD_LIST_SETTLED_PAGE_COUNT,
      }),
  };
}
