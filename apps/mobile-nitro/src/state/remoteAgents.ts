import { startRemoteAgentUpkeep } from "@t3tools/client-runtime/state/remote-agent-upkeep";

import { environmentCatalog, environmentShell } from "./environments.ts";
import { orchestrationEnvironment } from "./orchestration.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells, threadEnvironment } from "./threads.ts";

export const startRemoteAgents = () =>
  startRemoteAgentUpkeep({
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    snapshotAtom: threadEnvironment.snapshotAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    configValueAtom: serverEnvironment.configValueAtom,
    connectionStateAtom: environmentCatalog.stateAtom,
    goneAgentsAtom: environmentThreadShells.goneAgentsAtom,
    recheck: orchestrationEnvironment.recheckRemoteAgents,
    retryNow: environmentCatalog.retryNow,
  });
