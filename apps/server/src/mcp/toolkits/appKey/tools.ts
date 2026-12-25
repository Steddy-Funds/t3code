import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const AppKeyInput = Schema.Struct({
  label: Schema.String.annotate({
    description:
      "What runs on it, such as `parser eval`. 1 to 60 characters. The same label again gives the same key, with the cap you ask for then.",
  }),
  usd: Schema.optional(
    Schema.Finite.annotate({
      description: "The most it may spend, above 0. Without it only the thread's budget holds.",
    }),
  ),
});
export type AppKeyInput = typeof AppKeyInput.Type;

const AppKeyTool = Tool.make("t3_app_key", {
  description:
    "A second key for this thread's app calls (an eval, a script, an app you test that calls models itself): for one run that needs a cap of its own or its own line in the thread's cost, or for a place your shell's variables don't reach, such as a container. Other runs need none: the key the project asks for is already in your shell. Returns `file`, read only in the command that needs it, e.g. `OPENAI_API_KEY=\"$(cat <file>)\" npm run eval`: never print it, commit it or sign yourself in with it. `url` is the gateway's address. The file is gone after a day.",
  parameters: AppKeyInput,
  success: Schema.Struct({ file: Schema.String, url: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Make a key for an app's run")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const AppKeyToolkit = Toolkit.make(AppKeyTool);
