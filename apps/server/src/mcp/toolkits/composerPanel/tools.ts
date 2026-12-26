import { ComposerPanelInput, OrchestratorMcpFailure } from "@t3tools/contracts";
import {
  COMPOSER_PANEL_MAX_HEIGHT,
  COMPOSER_PANEL_MIN_HEIGHT,
} from "@t3tools/shared/composerPanel";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ComposerPanelTool = Tool.make("t3_composer_panel", {
  description: `Put a small self-contained HTML page above the composer when an interactive control helps the user compose a reply (${COMPOSER_PANEL_MIN_HEIGHT}-${COMPOSER_PANEL_MAX_HEIGHT}px tall; same theme vars as html_render). On click, call window.t3Fill(text) to put words in the composer (replaces its last fill, keeps user text, never sends). Fills are plain text: composer chip links are refused (t3Fill returns false and clears its last fill), and @mentions or $skills stay literal text. The page starts anew each time the user comes back to it: with several picks, call t3Fill(text, state) (small JSON) and start from window.t3State. Your reply must still make sense without the panel: guests and mobile-nitro don't see it. Pass panel: null to clear; it drops on send or next turn.`,
  parameters: Schema.Struct({
    panel: Schema.NullOr(ComposerPanelInput),
  }),
  success: Schema.Struct({ offered: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    HtmlRender.HtmlRender,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Offer a composer panel")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ComposerPanelToolkit = Toolkit.make(ComposerPanelTool);
