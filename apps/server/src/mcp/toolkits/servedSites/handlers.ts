import { OrchestratorMcpFailure, type ServedSiteError, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isFull } from "../../../compute/Authority.ts";
import { ComputeService } from "../../../compute/ComputeService.ts";
import { failure } from "../../../compute/Core.ts";
import { refusal } from "../../../compute/Refusals.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { sandboxServer } from "../../../servedSites/SandboxServer.ts";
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

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(
  ServedSitesToolkit,
  Effect.gen(function* () {
    const sites = yield* ServedSites.ServedSites;
    const projects = yield* ProjectService.ProjectService;
    const compute = yield* ComputeService;

    const serverInSandbox = Effect.fn("ServedSitesHandlers.serverInSandbox")(function* (
      threadId: ThreadId,
      input: {
        readonly port: number;
        readonly pids?: unknown;
        readonly stopCommand?: unknown;
      },
    ) {
      if (input.pids !== undefined || input.stopCommand !== undefined) {
        return yield* invalid(
          "`pids` and `stopCommand` belong to the user's machine, and you work in a sandbox. Give only the port.",
        );
      }
      const actor = { kind: "thread", threadId } as const;
      const authority = yield* compute
        .authority(actor, { threadId })
        .pipe(Effect.mapError((error) => invalid(refusal("t3_site_publish", error).message)));
      // The page is at this machine's address, so it is outside what a sandboxed mode may use.
      const mode = { ...authority, elsewhere: true };
      if (!isFull(authority)) {
        const denied = failure("denied", "grant");
        return yield* invalid(refusal("t3_site_publish", denied, mode).message);
      }
      const service = yield* compute
        .service(actor, { threadId, port: input.port })
        .pipe(
          Effect.mapError((error) =>
            error.reason === "job"
              ? invalid(
                  `No server that you started with compute_service has port ${input.port}. Start it that way, then publish it.`,
                )
              : invalid(refusal("t3_site_publish", error, mode).message),
          ),
        );
      if (service === null) return yield* unavailable();
      return sandboxServer(compute, service);
    });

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
          // The user's click runs it with no sandbox, so only a thread already unsandboxed sets one.
          if (input.stopCommand !== undefined && caller.caller.runtimeMode !== "full-access") {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "`stopCommand` needs a full-access thread. Omit it and Stop signals the site's pids.",
            });
          }
          const server = McpInvocationContext.isComputeBound(caller.scope.compute)
            ? yield* serverInSandbox(caller.caller.id, input)
            : undefined;
          return yield* sites
            .publish({
              threadId: caller.caller.id,
              projectCwd: yield* projectCwd(caller.caller),
              port: input.port,
              pids: input.pids,
              name: input.name,
              visibility: input.visibility ?? "tailnet",
              stopCommand: input.stopCommand,
              server,
            })
            .pipe(Effect.mapError(siteFailure));
        }),
      ),
      t3_site_list: McpToolAccess.reads(() =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const all = yield* sites.list;
          const threadId = scope.thread?.threadId;
          return {
            sites: threadId === undefined ? all : all.filter((site) => site.threadId === threadId),
          };
        }),
      ),
      t3_site_stop: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const caller = yield* loadCaller();
          yield* McpInvocationContext.requireThreadScope(caller.scope, "This tool");
          yield* assertNotLinked(caller, "stop this machine's servers");
          const site = (yield* sites.list).find((each) => each.id === input.siteId);
          if (site === undefined || site.threadId !== caller.caller?.id) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `No site ${input.siteId} in this thread.`,
            });
          }
          // It would signal processes of the user's machine, or run a command there.
          if (McpInvocationContext.isComputeBound(caller.scope.compute) && site.pids.length > 0) {
            return yield* invalid(
              `${site.name} runs on the user's machine, and you work in a sandbox. The user can stop it in the thread's details.`,
            );
          }
          return yield* sites.stop(input).pipe(Effect.mapError(siteFailure));
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof ServedSitesToolkit.tools>;
  }),
);
