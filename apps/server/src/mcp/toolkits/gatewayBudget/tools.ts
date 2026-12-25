import { OrchestratorMcpEnvironmentTarget, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const GatewayBudgetTool = Tool.make("t3_gateway_budget", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    'The budget of the gateway that model calls go through: what its keys may still spend, when it opens or resets, what it refused. `status`: when a call or sub-agent was refused with "Gateway budget" or a usage limit (Codex\'s "You\'ve hit your usage limit" can be this budget; status tells), or you are asked what is left. `forecast`, not status: before you start work on spare tokens, also when a message just said spare opened. Not for what a thread cost (t3_thread_usage) or a cap on one run of an eval or app (t3_app_key), and not a step of ordinary work. `set_mode`, `limits` and `extra` work only in the one thread the user picked. Any other sends that thread, which status names, what it needs: which work, how many dollars, until when.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["status", "forecast", "set_mode", "limits", "extra"]),
    hours: Schema.optional(
      Schema.Finite.annotate({ description: "forecast: hours ahead, 1 to 168. Default 9." }),
    ),
    key: Schema.optional(Schema.String.annotate({ description: "set_mode: the gateway key." })),
    mode: Schema.optional(
      Schema.Literals(["limited", "spare", "nitro", "off", "default"]).annotate({
        description:
          "A limited key takes limited, spare or nitro (may use up a free reset); a spare key spare or off. default ends the change.",
      }),
    ),
    state: Schema.optional(
      Schema.Literals(["on", "off"]).annotate({ description: "limits: off lifts every limit." }),
    ),
    dollars: Schema.optional(
      Schema.Finite.annotate({ description: "extra: added to what all limited keys share." }),
    ),
    minutes: Schema.optional(
      Schema.Finite.annotate({
        description: "How long a change lasts. Not needed for default or on.",
      }),
    ),
    reason: Schema.optional(
      Schema.String.annotate({ description: "Every change: why, on one line." }),
    ),
  }),
  success: Schema.Struct({ answer: Schema.String }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

export const GatewayBudgetToolkit = Toolkit.make(GatewayBudgetTool);
export type GatewayBudgetInput = Tool.Parameters<typeof GatewayBudgetTool>;
