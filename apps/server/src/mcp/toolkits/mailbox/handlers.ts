import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { MailboxToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(MailboxToolkit, Effect.succeed({}));
