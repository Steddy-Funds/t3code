import {
  HostedSite,
  OrchestratorMcpFailure,
  PortSchema,
  PositiveInt,
  ServedSite,
  ServedSiteId,
  ServedSiteVisibility,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const SitePublishTool = Tool.make("t3_site_publish", {
  ...shared,
  description:
    'Publish a server you started at an HTTPS tailnet URL (`port`), or a folder in your git checkout (copy others in first) as a page that stays up (`folder`); pass one. A folder takes only `name`; the same name updates it. Comments reach you if the page loads `<script src="/_orch/site.js" data-comments></script>` and marks each thing to comment on with `data-cid="<name>"`. A server is removed when all its `pids` exit; they default to the port\'s owner; pass them for a server no thread started. `visibility: "public"` needs this server\'s public URL hook. `stopCommand` runs with sh in the project on stop.',
  parameters: Schema.Struct({
    port: Schema.optionalKey(PortSchema),
    folder: Schema.optionalKey(TrimmedNonEmptyString),
    pids: Schema.optionalKey(Schema.Array(PositiveInt)),
    name: Schema.optionalKey(Schema.String),
    visibility: Schema.optionalKey(ServedSiteVisibility),
    stopCommand: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Union([ServedSite, HostedSite]),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SiteListTool = Tool.make("t3_site_list", {
  ...shared,
  description: "List this thread's `sites` (servers) and `hosted` pages and pods.",
  success: Schema.Struct({
    sites: Schema.Array(ServedSite),
    hosted: Schema.Array(HostedSite),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SiteStopTool = Tool.make("t3_site_stop", {
  ...shared,
  description:
    "Stop a site: runs `stopCommand`, else signals its pids. `force` always signals. A page's `siteId` is its `name`.",
  parameters: Schema.Struct({
    siteId: ServedSiteId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Union([ServedSite, HostedSite]),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ServedSitesToolkit = Toolkit.make(SitePublishTool, SiteListTool, SiteStopTool);
