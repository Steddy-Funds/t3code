import { startRemoteAgentUpkeep } from "@t3tools/client-runtime/state/remote-agent-upkeep";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "./orchestration";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";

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
