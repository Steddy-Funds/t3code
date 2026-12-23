import {
  CommandId,
  type ComputeFailure,
  type ComputeReturnInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import type { ComputeActor, ComputeReturnFolder } from "../compute/ComputePorts.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { failure } from "../compute/Core.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Takes a thread out of its sandbox into a folder on this machine, with the work it did there. */
export const make = Effect.gen(function* () {
  const compute = yield* ComputeService;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* GitWorkflow.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const unavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning("A return from a sandbox failed", { cause })),
      Effect.mapError(() => failure("unavailable", "storage")),
    );

  const contextOf = Effect.fn("SandboxReturn.contextOf")(function* (threadId: ThreadId) {
    const thread = yield* unavailable(threads.getThreadShell(threadId));
    const project =
      thread && Option.getOrNull(yield* unavailable(projects.getById(thread.projectId)));
    if (!thread || !project) return yield* failure("not_found", "workspace");
    return { thread, project };
  });

  const goBack = Effect.fn("SandboxReturn.returnToMachine")(function* (
    actor: ComputeActor,
    input: ComputeReturnInput,
  ) {
    const { threadId, clientRequestId } = input;
    const { thread, project } = yield* contextOf(threadId);
    const cwd = project.workspaceRoot;
    const { worktreePath } = thread;
    let made: string | null = null;
    let used: string | null = null;
    const result = yield* compute.returnToMachine(actor, input, {
      // One that was removed can't take the work, so that gets a new one.
      own:
        worktreePath && (yield* unavailable(fileSystem.exists(worktreePath))) ? worktreePath : null,
      use: ({ path, branch }: ComputeReturnFolder) =>
        (path === worktreePath && branch === thread.branch
          ? Effect.void
          : threads
              .dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(`compute-return:${threadId}:${clientRequestId}`),
                threadId,
                branch,
                worktreePath: path,
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("A thread kept its folder", { threadId, cause }),
                ),
                // The one thing that keeps a thread from another folder is a turn at work.
                Effect.mapError(() => failure("busy", "job")),
                Effect.asVoid,
              )
        ).pipe(Effect.tap(() => Effect.sync(() => (used = path)))),
      create: Effect.fn("SandboxReturn.create")(function* <A>(
        { refName, newRefName }: { readonly refName: string; readonly newRefName?: string },
        fill: (folder: ComputeReturnFolder) => Effect.Effect<A, ComputeFailure>,
      ) {
        const { worktree } = yield* unavailable(
          git.createWorktree({ cwd, refName, newRefName, path: null }),
        );
        const { path } = worktree;
        const filled = yield* fill({ path, branch: worktree.refName }).pipe(
          Effect.onError(() =>
            // Once the thread is in the folder, asking again goes on there.
            used === path
              ? Effect.void
              : git
                  .removeWorktree({ cwd, path, force: true })
                  .pipe(
                    Effect.andThen(
                      newRefName
                        ? git.deleteLocalBranch({ cwd, refName: newRefName, force: true })
                        : Effect.void,
                    ),
                    Effect.ignoreCause({ log: true }),
                  ),
          ),
        );
        made = path;
        return filled;
      }),
    });
    if (made === null) return result;
    // As in any new worktree. The thread doesn't wait for it.
    yield* setupScripts
      .runForThread({
        threadId,
        projectId: project.id,
        projectCwd: cwd,
        worktreePath: made,
        project: { id: project.id, workspaceRoot: cwd, scripts: project.scripts },
      })
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);
    return result;
    // A client that goes away must not leave the work between the two.
  }, Effect.uninterruptible);

  // Two at once would both make a worktree, or fill the same one.
  const returning = yield* KeyedLock.make<ThreadId>();
  const returnToMachine = (actor: ComputeActor, input: ComputeReturnInput) =>
    returning.withLock(input.threadId, goBack(actor, input));

  return { returnToMachine };
});
