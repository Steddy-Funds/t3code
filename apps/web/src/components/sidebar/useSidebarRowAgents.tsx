import {
  showsAgentBadge,
  showsFullAgentLineage,
} from "@t3tools/client-runtime/state/thread-shelves";
import type { ScopedThreadRef } from "@t3tools/contracts";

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
  const badge =
    burns || counts ? (
      <span className="inline-flex items-center gap-1">
        {burns ? <SidebarBurnRate tokensPerMinute={burnRate} /> : null}
        {counts ? (
          <SidebarAgentBadge
            threadRef={threadRef}
            agents={agents}
            fullLineage={fullLineage}
            onThreadActivate={onThreadActivate}
          />
        ) : null}
      </span>
    ) : null;
  return { live: agents.live, badge };
}
