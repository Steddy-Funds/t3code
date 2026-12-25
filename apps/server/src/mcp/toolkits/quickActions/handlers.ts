import { OrchestratorMcpFailure, type ComposerAction } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../../threadAccess.ts";
import { QuickActionsToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const handlers = {
  t3_quick_actions: McpToolAccess.actsAsCaller((input, runId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_quick_actions");
      if (runId === null) {
        return yield* refused("Quick actions can only be offered while your turn runs.");
      }
      const commandId = yield* newCommandId();
      const actions = input.actions.map((action, index): ComposerAction => {
        const label = action.label.trim();
        const says = action.says?.trim();
        return {
          id: `${commandId}:${index + 1}`,
          label,
          ...(says && says !== label ? { says } : {}),
        };
      });
      if (actions.some((action) => action.label === "")) {
        return yield* refused("Each quick action needs a label.");
      }
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads
        .dispatch({
          type: "thread.quick-actions.set",
          commandId,
          threadId: thread.threadId,
          runId,
          actions,
        })
        .pipe(Effect.mapError(dispatchFailure));
      return { offered: actions.length };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof QuickActionsToolkit.tools>;

export const layer = McpToolAccess.toLayer(QuickActionsToolkit, handlers);
