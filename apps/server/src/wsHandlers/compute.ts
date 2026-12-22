import {
  WS_METHODS,
  type ComputeAnswerMachineInput,
  type ComputeUnbindInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ComputeActor } from "../compute/ComputePorts.ts";
import type { ComputeService } from "../compute/ComputeService.ts";
import { failure } from "../compute/Core.ts";
import { answerMachine } from "../compute/MachineAccess.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

export function computeHandlers(
  compute: ComputeService["Service"],
  threads: ThreadManagementService["Service"],
  actor: ComputeActor,
) {
  const handle =
    <I, R>(call: (actor: ComputeActor, input: I) => R) =>
    (input: I) =>
      call(actor, input);
  return {
    [WS_METHODS.computeBinding]: handle(compute.binding),
    [WS_METHODS.computeList]: handle(compute.list),
    [WS_METHODS.computePlace]: handle(compute.place),
    [WS_METHODS.computeBind]: handle(compute.bind),
    [WS_METHODS.computeUnbind]: (input: ComputeUnbindInput) =>
      threads
        .leaveSandbox(input.threadId, compute.unbind(actor, input))
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ComputeFailure" ? error : failure("unavailable", "storage"),
          ),
        ),
    [WS_METHODS.computeGrant]: handle(compute.grant),
    [WS_METHODS.computeGrants]: handle(compute.grants),
    [WS_METHODS.computeRevoke]: handle(compute.revoke),
    [WS_METHODS.computeAnswerMachine]: (input: ComputeAnswerMachineInput) =>
      answerMachine(threads, compute, actor, input),
    [WS_METHODS.computeSetBudget]: handle(compute.setBudget),
    [WS_METHODS.computeConfigureAdapter]: handle(compute.configureAdapter),
    [WS_METHODS.computeInventory]: () => compute.inventory(actor),
    [WS_METHODS.computeSubscribeInventory]: () => compute.subscribeInventory(actor),
    [WS_METHODS.computeCreate]: handle(compute.create),
    [WS_METHODS.computeLease]: handle(compute.lease),
    [WS_METHODS.computeRelease]: handle(compute.release),
    [WS_METHODS.computeStop]: handle(compute.stop),
    [WS_METHODS.computeDispatch]: handle(compute.dispatch),
    [WS_METHODS.computeJob]: handle(compute.job),
    [WS_METHODS.computeCancel]: handle(compute.cancel),
    [WS_METHODS.computeTerminal]: handle(compute.terminal),
    [WS_METHODS.computeJobEvents]: handle(compute.jobEvents),
    [WS_METHODS.computeCapture]: handle(compute.capture),
    [WS_METHODS.computeCommits]: handle(compute.commits),
    [WS_METHODS.computeBringCommits]: handle(compute.bringCommits),
    [WS_METHODS.computeSnapshot]: handle(compute.snapshot),
    [WS_METHODS.computeOffload]: handle(compute.offload),
    [WS_METHODS.computeReplace]: handle(compute.replace),
    [WS_METHODS.computeMove]: handle(compute.move),
    [WS_METHODS.computeRunRecord]: handle(compute.runRecord),
  };
}
