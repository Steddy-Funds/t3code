import {
  ChatAttachmentId,
  type ComposerPanelInput,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { removeAttachmentFiles, resolveAttachmentPathById } from "../../../attachmentStore.ts";
import { ComputeService } from "../../../compute/ComputeService.ts";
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

const make = Effect.gen(function* () {
  const service = yield* ComputeService;
  const panelSource = Effect.fnUntraced(function* (panel: ComposerPanelInput, threadId: ThreadId) {
    const { compute } = yield* McpInvocationContext.McpInvocationContext;
    if (!McpInvocationContext.isComputeBound(compute)) return yield* pageSource(panel);
    if ("html" in panel) return { html: panel.html, localImages: false };
    const bytes = yield* service
      .readToPublish(
        { kind: "thread", threadId },
        { threadId, path: panel.path, maxBytes: HtmlRender.MAX_PAGE_BYTES },
      )
      .pipe(
        Effect.mapError(
          ({ code }) =>
            new OrchestratorMcpFailure({
              code: code === "denied" ? "capability_denied" : "invalid_request",
              message:
                "The panel couldn't be read from this sandbox. Pass self-contained HTML instead.",
            }),
        ),
      );
    const html = new TextDecoder().decode(bytes);
    if (!HtmlRender.isHtmlFile(panel.path) || !HtmlRender.isHtmlDocument(html)) {
      return yield* refused("Pass a .html file starting with <!doctype html> or <html>.");
    }
    return { html, localImages: false };
  });

  return {
    t3_composer_panel: McpToolAccess.actsAsCaller((input, runId) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { thread } = yield* McpInvocationContext.requireThreadScope(
          scope,
          "t3_composer_panel",
        );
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
        const source = yield* panelSource(input.panel, thread.threadId);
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
});
export const layer = McpToolAccess.toLayer(ComposerPanelToolkit, make);
