import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { ElsewhereCommands } from "../compute/ElsewhereCommands.ts";
import { answerMachine } from "../compute/MachineAccess.ts";
import { switchAs } from "../compute/SwitchMessage.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { handlerGroup } from "./handlerGroup.ts";

type Session = Pick<EnvironmentAuth.AuthenticatedSession, "sessionId" | "scopes">;
export const computeActorOf = ({ sessionId, scopes }: Session) =>
  ({ kind: "client", sessionId, scopes }) as const;

/** Sandboxes: where a thread starts, bindings, grants, commits and snapshots, called as the connected client. */
export const computeHandlers = Effect.fn("ws.computeHandlers")(function* (session: Session) {
  const compute = yield* ComputeService;
  const threads = yield* ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService;
  const elsewhere = yield* ElsewhereCommands;
  const computeActor = computeActorOf(session);

  return handlerGroup<`compute.${string}`>()({
    [WS_METHODS.computeBinding]: (input) => compute.binding(computeActor, input),
    [WS_METHODS.computeList]: (input) => compute.list(computeActor, input),
    [WS_METHODS.computeBind]: (input) => compute.bind(computeActor, input),
    [WS_METHODS.computeUnbind]: (input) => compute.unbind(computeActor, input),
    [WS_METHODS.computeReturn]: (input) => threadLaunch.returnToMachine(computeActor, input),
    [WS_METHODS.computeGrant]: (input) => compute.grant(computeActor, input),
    [WS_METHODS.computeGrants]: (input) => compute.grants(computeActor, input),
    [WS_METHODS.computeRevoke]: (input) => compute.revoke(computeActor, input),
    [WS_METHODS.computeAnswerMachine]: (input) =>
      answerMachine(threads, compute, computeActor, input),
    [WS_METHODS.computeSetBudget]: (input) => compute.setBudget(computeActor, input),
    [WS_METHODS.computeConfigureAdapter]: (input) => compute.configureAdapter(computeActor, input),
    [WS_METHODS.computeSubscribeInventory]: () => compute.subscribeInventory(computeActor),
    [WS_METHODS.computeSubscribeProviders]: () => compute.subscribeProviders(computeActor),
    [WS_METHODS.computeTestProvider]: (input) => compute.testProvider(computeActor, input),
    [WS_METHODS.computeSaveProvider]: (input) => compute.saveProvider(computeActor, input),
    [WS_METHODS.computeSetUpProvider]: (input) => compute.setUpProvider(computeActor, input),
    [WS_METHODS.computeCancelSetUp]: () => compute.cancelSetUp(computeActor),
    [WS_METHODS.computeRemoveProvider]: (input) => compute.removeProvider(computeActor, input),
    [WS_METHODS.computeOrderProviders]: (input) => compute.orderProviders(computeActor, input),
    [WS_METHODS.computeAllowLink]: (input) => compute.allowLink(computeActor, input),
    [WS_METHODS.computeSubscribeSandboxes]: () => compute.subscribeSandboxes(computeActor),
    [WS_METHODS.computeCreate]: (input) => compute.create(computeActor, input),
    [WS_METHODS.computeLease]: (input) => compute.lease(computeActor, input),
    [WS_METHODS.computeRelease]: (input) => compute.release(computeActor, input),
    [WS_METHODS.computeStop]: (input) => compute.stop(computeActor, input).pipe(Effect.asVoid),
    [WS_METHODS.computeStopSandbox]: (input) => compute.stopSandbox(computeActor, input),
    [WS_METHODS.computeDispatch]: (input) => compute.dispatch(computeActor, input),
    [WS_METHODS.computeCapture]: (input) => compute.capture(computeActor, input),
    [WS_METHODS.computeCommits]: (input) => compute.commits(computeActor, input),
    [WS_METHODS.computeBringCommits]: (input) => compute.bringCommits(computeActor, input),
    [WS_METHODS.computeSnapshot]: (input) => compute.snapshot(computeActor, input),
    [WS_METHODS.computeFiles]: (input) => compute.files(computeActor, input),
    [WS_METHODS.computeFile]: (input) => compute.file(computeActor, input),
    [WS_METHODS.computeChanges]: (input) => compute.changes(computeActor, input),
    [WS_METHODS.computeSearchFiles]: (input) => compute.searchFiles(computeActor, input),
    [WS_METHODS.computeCommitChanges]: (input) => compute.commitChanges(computeActor, input),
    [WS_METHODS.computeRun]: (input) => compute.run(computeActor, input),
    [WS_METHODS.computeReplace]: (input) => compute.replace(computeActor, input),
    [WS_METHODS.computeMove]: (input) => compute.move(computeActor, input),
    [WS_METHODS.computeSwitch]: (input) => switchAs(threads, compute, computeActor, input),
    [WS_METHODS.computeClosePort]: (input) => compute.closePort(computeActor, input),
    [WS_METHODS.computeElsewherePlaces]: (input) => compute.elsewherePlaces(computeActor, input),
    [WS_METHODS.computeRunElsewhere]: (input) => elsewhere.run(computeActor, input),
    [WS_METHODS.computeStopElsewhere]: (input) => elsewhere.stop(computeActor, input),
    [WS_METHODS.computeThreadStart]: (input) => threadLaunch.threadStart(input),
    [WS_METHODS.computeStartMachines]: (input) => threadLaunch.startMachines(input),
  });
});
