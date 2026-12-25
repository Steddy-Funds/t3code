import {
  showsAgentBadge,
  showsFullAgentLineage,
} from "@t3tools/client-runtime/state/thread-shelves";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useAgentTreeSummary } from "../../state/entities";
import { useTreeBurnRate } from "../../state/tokenBurnRates";
import { SidebarAgentBadge } from "./SidebarAgentBadge";
import { SidebarBurnRate } from "./SidebarBurnRate";

/** How many agents work under a row's thread, and their badge; null when the row shows none. */
export function useSidebarRowAgents(
  threadRef: ScopedThreadRef,
  onThreadActivate: (threadRef: ScopedThreadRef) => void,
) {
  const agents = useAgentTreeSummary(threadRef);
  const burnRate = useTreeBurnRate(threadRef);
  const fullLineage = useClientSettings(showsFullAgentLineage);
  const burns = agents.live > 0 && burnRate > 0;
  const counts = showsAgentBadge(agents, fullLineage);
  const [hovered, setHovered] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const badge =
    burns || counts ? (
      <span
        className="inline-flex items-center gap-1"
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        {burns ? <SidebarBurnRate tokensPerMinute={burnRate} /> : null}
        {counts ? (
          <SidebarAgentBadge
            threadRef={threadRef}
            agents={agents}
            fullLineage={fullLineage}
            open={treeOpen}
            onOpenChange={setTreeOpen}
            onThreadActivate={onThreadActivate}
          />
        ) : null}
      </span>
    ) : null;
  // The badge opens a card of its own, so the row holds back the thread's.
  return { live: agents.live, badge, holdsThreadCard: badge !== null && (hovered || treeOpen) };
}
