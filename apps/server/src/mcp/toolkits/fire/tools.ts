import {
  FireDeliverInput,
  FireDeliverResult,
  FireDeliveryId,
  FireReceiveInput,
  FireReceiveResult,
  OrchestratorMcpFailure,
  ThreadId,
  ThreadPlace,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, ThreadManagementService],
};

const deliver = Tool.make("t3_fire_deliver", {
  ...shared,
  description:
    "Pass the user's exact fired message to the thread it belongs in. Search each machine and read the best matches first. Never deliver to another fired thread. Use a new thread with candidates if unsure. Deliver once per subject, with an exact focus for each. T3 includes the whole message. For numbered screenshots, pass only relevant numbers in screenshots, or [] for none. Use show=main only when explicitly asked to open the thread, beside to show it without switching. A held delivery will arrive when the machine wakes.",
  parameters: FireDeliverInput,
  success: FireDeliverResult,
})
  .annotate(Tool.Title, "Deliver a fired message")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.onlyInFiredThreads);

const receive = Tool.make("t3_fire_receive", {
  ...shared,
  description: "Receive one fired message from a linked server.",
  parameters: FireReceiveInput,
  success: FireReceiveResult,
})
  .annotate(Tool.Title, "Receive a fired message")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const FireRetireInput = Schema.Struct({
  deliveryId: FireDeliveryId,
  threadId: ThreadId,
  movedTo: ThreadPlace,
});
export type FireRetireInput = typeof FireRetireInput.Type;

const retire = Tool.make("t3_fire_retire", {
  ...shared,
  description:
    "After a move, stop a thread this linked server started if untouched, or remove or take back a delivery from an existing thread.",
  parameters: FireRetireInput,
  success: Schema.Struct({ leftRunning: Schema.Boolean }),
})
  .annotate(Tool.Title, "Settle a moved delivery")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const FireToolkit = Toolkit.make(deliver, receive, retire);
