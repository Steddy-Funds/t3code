import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ComputeService } from "../compute/ComputeService.ts";
import { cannotStart } from "../compute/Start.ts";
import { attempt } from "../compute/workspace/Failure.ts";
import {
  commitsBeside,
  readDivergence,
  splitChanges,
  uncommittedFiles,
} from "../compute/workspace/Import.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type * as SandboxThreadStart from "./SandboxThreadStart.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const NOT_ALLOWED =
  "T3 may not make a sandbox without asking here. If list_compute shows one that this thread may use, bind_compute moves it there.";
const UNREAD = "Git could not read this thread's folder.";
const UNMERGED =
  "A merge, rebase, cherry-pick or stash in this worktree is unfinished. Commit or abort it, then call again.";
const TOO_MUCH =
  "This worktree has more uncommitted changes than can come along. Commit what belongs to the project, then call again.";
const BUSY =
  "Files in this worktree changed while T3 read them. Call again once nothing writes there.";

const inUse = (title: string) =>
  `Another thread, "${title}", is at work in this worktree too, and what it has half done would come along. Call again once it is done.`;

const counted = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What a sandbox would start from for a thread that works on this machine, or why it can't. */
export const make = Effect.fnUntraced(function* ({
  agentProblem,
  projectProblem,
  readSource,
}: Pick<
  Effect.Success<typeof SandboxThreadStart.make>,
  "agentProblem" | "projectProblem" | "readSource"
>) {
  const compute = yield* ComputeService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;

  const placeOf = Effect.fn("SandboxMove.placeOf")(
    function* (threadId: ThreadId) {
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread) return null;
      const project = Option.getOrNull(yield* projects.getById(thread.projectId));
      return project && { thread, project };
    },
    Effect.orElseSucceed(() => null),
  );

  const sourceOf = Effect.fn("SandboxMove.sourceOf")(function* (
    own: string | null,
    cwd: string,
    baseRef: string | undefined,
  ) {
    if (baseRef === undefined)
      return yield* readSource(
        own === null ? { type: "root" } : { type: "existing_worktree", worktreePath: own },
        cwd,
      );
    const local = yield* git
      .hasCommit({ cwd, refName: `refs/heads/${baseRef}` })
      .pipe(Effect.orElseSucceed(() => false));
    const { commit, branch } = yield* readSource(
      { type: "worktree", baseRef, startFromOrigin: !local },
      cwd,
    );
    // A commit is taken for a branch of the remote until that has none of the name.
    return { commit, ...(branch && !commit.startsWith(branch) && { branch }) };
  });

  const check = Effect.fn("SandboxMove.check")(function* (threadId: ThreadId, baseRef?: string) {
    const place = yield* placeOf(threadId);
    if (!place) return { problem: UNREAD };
    const { thread, project } = place;
    const problem =
      (yield* agentProblem(thread)) ??
      (yield* projectProblem(thread.projectId, thread.worktreePath)) ??
      (yield* compute.startProblem(threadId));
    if (problem)
      return { problem: problem === "not_allowed" ? NOT_ALLOWED : cannotStart(problem).message };

    const own = thread.worktreePath;
    const cwd = own ?? project.workspaceRoot;
    const source = yield* sourceOf(own, cwd, baseRef).pipe(
      Effect.tapError((cause) => Effect.logInfo("Could not read what to start from", { cause })),
      Effect.option,
    );
    if (Option.isNone(source))
      return {
        problem:
          baseRef === undefined
            ? UNREAD
            : `There is no branch or commit \`${baseRef}\` here, and none could be fetched.`,
      };
    const { commit, branch } = source.value;
    const from = { commit, ...(branch && { branch }) };
    const read = Effect.gen(function* () {
      const other =
        own === null || baseRef !== undefined ? null : yield* compute.atWorkIn(threadId, own);
      if (other) return { problem: inUse(other.title) };
      const { comes, stays } =
        own === null
          ? { comes: [], stays: yield* attempt(() => uncommittedFiles(cwd)) }
          : yield* attempt(() => splitChanges(cwd));
      const commitsLeft =
        baseRef === undefined ? 0 : yield* attempt(() => commitsBeside(cwd, commit));
      const files = comes.length + stays.length;
      if (own !== null && baseRef !== undefined && (files || commitsLeft))
        return {
          problem: `This thread's worktree has ${[
            files && counted(files, "uncommitted file"),
            commitsLeft && counted(commitsLeft, "commit"),
          ]
            .filter(Boolean)
            .join(
              " and ",
            )} that \`${baseRef}\` lacks, and a start from there would leave them behind. Merge \`${baseRef}\` here if the work needs it, and call again without \`baseRef\`.`,
        };
      const divergence = yield* attempt(() =>
        readDivergence(cwd, { ...from, ...(baseRef !== undefined && { baseRef }) }),
      );
      return {
        starts: { ...from, ...divergence },
        ...(baseRef !== undefined && { base: from }),
        ownWorktree: own !== null,
        ...(own !== null &&
          comes.length &&
          !(yield* compute.ownWorktree(threadId)) && { shared: true as const }),
        comes: comes.length,
        stays,
        commitsLeft,
      };
    });
    return yield* read.pipe(
      Effect.catch(({ code, reason }) =>
        Effect.succeed({
          problem:
            reason === "submodule"
              ? cannotStart({ reason: "submodules" }).message
              : reason === "merge"
                ? UNMERGED
                : reason === "quota"
                  ? TOO_MUCH
                  : code === "busy"
                    ? BUSY
                    : UNREAD,
        }),
      ),
    );
  });

  return {
    /** Before anything is started or paid for. What can't come along is named, never lost. */
    check,
    /** Why no sandbox can have the project of this thread. */
    projectProblem: Effect.fn("SandboxMove.projectProblem")(function* (threadId: ThreadId) {
      const place = yield* placeOf(threadId);
      const problem =
        place && (yield* projectProblem(place.thread.projectId, place.thread.worktreePath));
      return problem ? cannotStart(problem).message : null;
    }),
  };
});
