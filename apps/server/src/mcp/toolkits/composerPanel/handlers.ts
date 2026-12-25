import { ChatAttachmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { removeAttachmentFiles, resolveAttachmentPathById } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../../threadAccess.ts";
import { pageSource, toFailure } from "../html/handlers.ts";
import { ComposerPanelToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const handlers = {
  t3_composer_panel: McpToolAccess.actsAsCaller((input, runId) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "t3_composer_panel");
      if (runId === null) {
        return yield* refused("A composer panel can only be offered while your turn runs.");
      }
      const commandId = yield* newCommandId();
      const threads = yield* ThreadManagementService.ThreadManagementService;
      if (input.panel === null) {
        yield* threads
          .dispatch({
            type: "thread.composer-panel.set",
            commandId,
            threadId: thread.threadId,
            runId,
            panel: null,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { offered: false };
      }
      const htmlRender = yield* HtmlRender.HtmlRender;
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const source = yield* pageSource(input.panel);
      const reference = yield* htmlRender
        .publish({
          ...source,
          threadId: thread.threadId,
          title: input.panel.title,
          height: input.panel.height,
          recordInTimeline: false,
        })
        .pipe(Effect.mapError(toFailure));
      const cleanupPublished = Effect.suspend(() => {
        const path = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: reference.attachmentId,
        });
        return path === null ? Effect.void : removeAttachmentFiles(fileSystem, path);
      }).pipe(Effect.ignore);
      yield* threads
        .dispatch({
          type: "thread.composer-panel.set",
          commandId,
          threadId: thread.threadId,
          runId,
          panel: {
            title: reference.title,
            height: reference.height,
            page: { attachmentId: ChatAttachmentId.make(reference.attachmentId) },
          },
        })
        .pipe(
          Effect.mapError(dispatchFailure),
          Effect.onError(() => cleanupPublished),
        );
      return { offered: true };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ComposerPanelToolkit.tools>;

export const layer = McpToolAccess.toLayer(ComposerPanelToolkit, handlers);
