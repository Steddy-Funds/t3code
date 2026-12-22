import {
  AuthEnvironmentMaintainScope,
  type AuthEnvironmentScope,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PeerMachineRelay from "../peer/PeerMachineRelay.ts";
import * as HostProcesses from "../resourceTelemetry/HostProcesses.ts";
import * as MachineStatus from "../resourceTelemetry/MachineStatus.ts";
import * as NodePower from "../resourceTelemetry/NodePower.ts";
import * as ProcessOwnership from "../resourceTelemetry/ProcessOwnership.ts";
import * as ThreadResources from "../resourceTelemetry/ThreadResources.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import * as TokenBurnRates from "../usage/TokenBurnRates.ts";
import { handlerGroup } from "./handlerGroup.ts";

type MachineMethod =
  | typeof WS_METHODS.serverGetThreadUsage
  | typeof WS_METHODS.serverGetThreadResources
  | typeof WS_METHODS.machineNodePower
  | typeof WS_METHODS.machineClaimsRelease
  | typeof WS_METHODS.peerLinksSubscribeMachine
  | typeof WS_METHODS.subscribeMachine
  | typeof WS_METHODS.subscribeMachineProcesses
  | typeof WS_METHODS.subscribeTokenBurnRates;

/** Machine status, processes, claims and power, with the cost and burn rate of threads. */
export const machineHandlers = Effect.fn("ws.machineHandlers")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const threadUsage = yield* ThreadUsageService.ThreadUsageService;
  const tokenBurnRates = yield* TokenBurnRates.TokenBurnRatesService;
  const threadResources = yield* ThreadResources.ThreadResources;
  const machineStatus = yield* MachineStatus.MachineStatus;
  const nodePower = yield* NodePower.NodePower;
  const hostProcesses = yield* HostProcesses.HostProcesses;
  const processOwnership = yield* ProcessOwnership.ProcessOwnership;
  const peerMachineRelay = yield* PeerMachineRelay.PeerMachineRelay;

  return handlerGroup<MachineMethod>()({
    [WS_METHODS.serverGetThreadUsage]: ({ threadId }) => threadUsage.read(threadId),
    [WS_METHODS.serverGetThreadResources]: ({ threadId }) => threadResources.read(threadId),
    [WS_METHODS.machineNodePower]: nodePower.command,
    [WS_METHODS.machineClaimsRelease]: ({ claimId }) => processOwnership.release(claimId),
    [WS_METHODS.peerLinksSubscribeMachine]: (input) => peerMachineRelay.subscribe(input),
    [WS_METHODS.subscribeMachine]: (input) => {
      const stream = machineStatus.subscribe(input);
      return input.intervalMs === undefined &&
        input.historyMs === undefined &&
        scopes.includes(AuthEnvironmentMaintainScope)
        ? nodePower.withStatus(stream)
        : stream;
    },
    [WS_METHODS.subscribeMachineProcesses]: (input) => hostProcesses.frames(input),
    [WS_METHODS.subscribeTokenBurnRates]: (_input) => tokenBurnRates.changes,
  });
});
