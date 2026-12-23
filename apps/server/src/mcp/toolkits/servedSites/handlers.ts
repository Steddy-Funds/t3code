import { OrchestratorMcpFailure, type ServedSiteError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as HostedSites from "../../../servedSites/HostedSites.ts";
import * as ServedSites from "../../../servedSites/ServedSites.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { ServedSitesToolkit } from "./tools.ts";

const siteFailure = (error: ServedSiteError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "invalid" || error.reason === "not-found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(
  ServedSitesToolkit,
  Effect.gen(function* () {
    const sites = yield* ServedSites.ServedSites;
    const hosted = yield* HostedSites.HostedSites;
    const projects = yield* ProjectService.ProjectService;

    const projectCwd = Effect.fn("ServedSitesHandlers.projectCwd")(function* (shell: {
      readonly projectId: Parameters<typeof projects.getById>[0];
      readonly worktreePath: string | null;
    }) {
      if (shell.worktreePath !== null) return shell.worktreePath;
      const project = yield* projects.getById(shell.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project)) return yield* unavailable();
      return project.value.workspaceRoot;
    });

    return {
      t3_site_publish: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const caller = yield* loadCaller();
          yield* McpInvocationContext.requireThreadScope(caller.scope, "This tool");
          yield* assertNotLinked(caller, "publish this machine's servers");
          if (caller.caller === undefined) return yield* unavailable();
          const { folder, port } = input;
          if (folder !== undefined) {
            if (
              port !== undefined ||
              input.pids !== undefined ||
              input.visibility !== undefined ||
              input.stopCommand !== undefined
            ) {
              return yield* invalidRequest("`folder` takes only `name`.");
            }
            return yield* hosted
              .publish({
                threadId: caller.caller.id,
                projectCwd: yield* projectCwd(caller.caller),
                folder,
                onlyInProject: caller.caller.runtimeMode !== "full-access",
                name: input.name,
              })
              .pipe(Effect.mapError(siteFailure));
          }
          if (port === undefined) return yield* invalidRequest("Pass `port` or `folder`.");
          // The user's click runs it with no sandbox, so only a thread already unsandboxed sets one.
          if (input.stopCommand !== undefined && caller.caller.runtimeMode !== "full-access") {
            return yield* invalidRequest(
              "`stopCommand` needs a full-access thread. Omit it and Stop signals the site's pids.",
            );
          }
          return yield* sites
            .publish({
              threadId: caller.caller.id,
              projectCwd: yield* projectCwd(caller.caller),
              port,
              pids: input.pids,
              name: input.name,
              visibility: input.visibility ?? "tailnet",
              stopCommand: input.stopCommand,
            })
            .pipe(Effect.mapError(siteFailure));
        }),
      ),
      t3_site_list: McpToolAccess.reads(() =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const threadId = scope.thread?.threadId;
          const isListed = (site: { readonly threadId: ThreadId }) =>
            threadId === undefined || site.threadId === threadId;
          return {
            sites: (yield* sites.list).filter(isListed),
            hosted: (yield* hosted.list).filter(isListed),
          };
        }),
      ),
      t3_site_stop: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const caller = yield* loadCaller();
          yield* McpInvocationContext.requireThreadScope(caller.scope, "This tool");
          yield* assertNotLinked(caller, "stop this machine's servers");
          if (caller.caller === undefined) return yield* unavailable();
          const threadId = caller.caller.id;
          const site = (yield* sites.list).find((each) => each.id === input.siteId);
          // An id holds an underscore, which a page's name (a DNS label) cannot.
          if (site === undefined && !input.siteId.includes("_")) {
            return yield* hosted
              .takeDown({ name: input.siteId, threadId, by: "agent" })
              .pipe(Effect.mapError(siteFailure));
          }
          if (site === undefined || site.threadId !== threadId) {
            return yield* invalidRequest(`No site ${input.siteId} in this thread.`);
          }
          return yield* sites.stop(input).pipe(Effect.mapError(siteFailure));
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof ServedSitesToolkit.tools>;
  }),
);
