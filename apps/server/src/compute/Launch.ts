import type { ComputeLeftOut, ComputeSessionContext, ThreadId } from "@t3tools/contracts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ComputeStore } from "./ComputeStore.ts";
import { failure, publicResult, sameTarget } from "./Core.ts";
import { hasEnded } from "./Placement.ts";

export const launchBinding = Effect.gen(function* () {
  const { bindings } = yield* ComputeStore;
  return (id: ThreadId) =>
    bindings.get(id).pipe(
      Effect.map((row) => row?.value.binding ?? null),
      publicResult,
    );
});

export const verifyLaunch = Effect.fn("Compute.verifyLaunch")(function* (
  read: Effect.Success<typeof launchBinding>,
  threadId: ThreadId,
  context: ComputeSessionContext | undefined,
) {
  const current = yield* read(threadId);
  if (!current && !context) return;
  if (
    !current ||
    !context ||
    current.state !== "bound" ||
    current.threadId !== threadId ||
    context.binding.threadId !== threadId ||
    current.revision !== context.binding.revision ||
    current.workspaceId !== context.binding.workspaceId ||
    !sameTarget(current.target, context.binding.target)
  )
    return yield* failure("stale_binding", "workspace");
});

/** Whether the sandbox a session was opened in ended, or its thread left it. False if unreadable. */
export const sandboxOver = Effect.gen(function* () {
  const { bindings, targets } = yield* ComputeStore;
  return Effect.fn("Compute.sandboxOver")(
    function* (threadId: ThreadId, revision: number) {
      const binding = (yield* bindings.get(threadId))?.value.binding;
      if (binding?.revision !== revision) return true;
      const target = (yield* targets.get(binding.target.targetId))?.value;
      return !target || hasEnded(target, binding.target, yield* Clock.currentTimeMillis);
    },
    Effect.orElseSucceed(() => false),
  );
});

/** Whether the thread works in a sandbox now. Its open session may still be from before the move. */
export const threadInSandbox = (
  sessions: McpProviderSessions.McpProviderSessions["Service"],
  threadId: ThreadId,
) =>
  sessions
    .read(threadId)
    .pipe(Effect.flatMap((session) => session?.inSandbox ?? Effect.succeed(false)));

const startChangesText = {
  parent:
    "This sandbox started with all files of the thread that gave you the task, its uncommitted changes included, so `git status` lists those too. They are not yours: add only your own changes to a commit, by name.",
  run: "This sandbox started with the files an earlier run started with, uncommitted changes included, so `git status` lists those too. If your work needs them, commit them first, as a commit of their own, and say so in your reply. If not, leave them out of your commits.",
};

/** For a thread in a sandbox without Docker. */
export const DOCKER_BY_USER =
  "For work that needs Docker, tell the user to turn on Docker in sandboxes for this project in Settings, Threads, and then to choose Move to another sandbox under Sandbox… in this thread's menu. Until then, do the work that needs none.";

export function computeInstructions(context: ComputeSessionContext) {
  const {
    startChanges,
    binding,
    grants,
    instructions,
    skillIndex,
    sandboxName,
    docker,
    hostName,
    machines,
    savedValues,
  } = context;
  const location = {
    provider: binding.provider,
    sandbox: sandboxName,
    hostName,
    host: binding.environmentId,
    target: binding.target,
    bindingRevision: binding.revision,
    workspaceId: binding.workspaceId,
    roots: binding.roots,
    authorized: grants.map((grant) => grant.scope),
    machines,
    savedValues,
  };
  return [
    `This thread works in a T3 sandbox. There is no sudo or apt${docker ? "" : " or Docker"} in it: install packages with npm, pip and the like, into the project or the home folder.${docker ? "" : ` ${DOCKER_BY_USER}`} A move to another sandbox leaves behind what Git ignores, such as node_modules.`,
    docker
      ? "Docker and Docker Compose work here. compute_cancel and a restart of T3 end your command, not the containers it started: stop those with `docker compose down`. Keep a database in a named volume, not in a folder of the project, where its files would belong to another user. Containers, images and volumes are gone after a move and when the sandbox ends."
      : "",
    "Use T3 compute tools for every workspace operation. A target override applies to one call. Keep the same clientRequestId on retry.",
    "If the worker is unavailable, report the failure and stop. An authorized raw exec runs with the host user’s full shell privileges. File roots constrain file tools only.",
    `${docker ? "Only this thread and its subagents can work in this sandbox." : "Other threads can work in this sandbox too."} Keep to your own \`roots\`, and stop only processes you started.`,
    "A restart of T3 or of the sandbox ends every running job and service. Files and commits stay.",
    "Read a file attached to a message with compute_read, at the path the message gives, even outside the roots. Before you change files in a subfolder, read its own AGENTS.md or CLAUDE.md: only those of the roots are below.",
    "Work leaves the sandbox in three steps: commit (Git has the user's name and email if their machine has them, so set neither; if a commit fails without them, ask the user for both), call push_compute_commits, then open the pull request with pull_request_create. `git push`, `gh` and any other login do not work here.",
    machines?.length
      ? "`machines` below are the user's own, outside this sandbox. One with `access` is yours to use until it expires: pass its target to a compute tool. For another, call request_machine_access when the work needs what only that machine has, such as a login, `gh` or `orch`, and go on with the rest until the answer comes."
      : "",
    savedValues?.length
      ? "`savedValues` below are the names of logins and keys the user saved for this project. A command that needs one gets it only if you name it in `savedValues` of compute_exec, compute_test or compute_service, as an environment variable of that name. Have the program read the variable: in `.npmrc`, for example, write `${NPM_TOKEN}` as it is. T3 shows `***` where a value would appear in what you read. It neither saves nor pushes a file that holds one, so put no value in a file of the project."
      : "",
    startChanges ? startChangesText[startChanges] : "",
    JSON.stringify(location),
    instructions,
    skillIndex ? "Available skills\n" + skillIndex : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What changed under the agent since its last turn, said once. */
export const newsText = (context: ComputeSessionContext) =>
  [
    continuedText(context),
    agentFilesText(context),
    leftOutText(context),
    saveProblemText(context),
    endedJobsText(context),
  ]
    .filter(Boolean)
    .join("\n\n");

/** Said once for each file. */
function agentFilesText({ agentFilesLeft: files }: ComputeSessionContext) {
  if (!files?.length) return "";
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `The project sets up its agents with files that T3 keeps out of a sandbox, so their rules, agents, hooks, permissions and servers don't apply here: ${files.slice(0, 10).join(", ")}${more}. If the work depends on one, tell the user.`;
}

const leftReasons = {
  size: "a new file over 32 MB",
  hard_link: "it has a second name on the disk, a hard link",
  name: "its name suggests logins",
  link: "a symbolic link that leads out of the project or to a file T3 keeps back",
  repository: "a Git repository of its own",
};
const UNREADABLE = "only another user of the sandbox can read it, such as a container's";

function leftList({ count, files }: ComputeLeftOut, roots: readonly string[]) {
  const named = files
    .slice(0, 10)
    .map(({ root, path, reason, unreadable, sizeBytes, savedValue, savedValueRetired }) => {
      const size = sizeBytes === undefined ? "" : ` (${formatBytes(sizeBytes)})`;
      const held = savedValueRetired
        ? `it holds a saved value that was removed or replaced, ${savedValue}`
        : `it holds the saved value ${savedValue}`;
      const why = savedValue ? held : unreadable ? UNREADABLE : leftReasons[reason];
      return `- ${roots[root] ?? "."}/${path}${size}: ${why}`;
    });
  return [...named, ...(count > named.length ? [`- and ${count - named.length} more`] : [])].join(
    "\n",
  );
}

/** Said once for each file. */
function leftOutText({ leftOut, binding }: ComputeSessionContext) {
  if (!leftOut) return "";
  const has = (...reasons: ReadonlyArray<keyof typeof leftReasons>) =>
    leftOut.files.some(
      ({ reason, unreadable, savedValue }) =>
        !unreadable && !savedValue && reasons.includes(reason),
    );
  return [
    `T3 saves this sandbox after each turn, and these are not in the save. They are lost when the sandbox ends:\n${leftList(leftOut, binding.roots)}`,
    has("size", "hard_link", "name")
      ? "Commit a file that belongs to the project: `git add` alone is not enough, but what is committed is always saved. Let Git ignore one that can be made again. Tell the user about any other one, because they can have it saved too."
      : "",
    has("link", "repository")
      ? "Nobody can have a link or repository like that saved. Let Git ignore it if it can be made again. If work in it would be lost, tell the user."
      : "",
    leftOut.files.some(({ unreadable }) => unreadable)
      ? "T3 can't save what you can't read. Keep a database's files in a named volume, or let Git ignore them. If their content matters, write a dump into the project."
      : "",
    leftOut.files.some(({ savedValue, savedValueRetired }) => savedValue && !savedValueRetired)
      ? "Nobody can have a file saved that holds a saved value. Do not commit it either: T3 would refuse to push. Take the value out and have the program read the environment variable."
      : "",
    leftOut.files.some(({ savedValueRetired }) => savedValueRetired)
      ? "Nobody can have a file saved either that holds a removed or replaced value, and T3 refuses to push it. Take that value out. If it is an ordinary word in this project and no secret, leave the file as it is and tell the user: where T3 lists the file, they can say that it wasn't a secret."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const saveProblems = {
  merge:
    "because a merge, rebase, cherry-pick or stash is unfinished: Git still lists conflicts. If it is yours, resolve and commit it, or abort it, first. If you leave it as it is, tell the user that this work isn't saved until it ends.",
  submodule:
    "because the project now has a submodule. Take it out again, or tell the user that this work can't be saved.",
  size: "because more than 2 GB has changed. Let Git ignore what can be made again, or delete it.",
};

/** Said once for each cause. */
function saveProblemText({ saveProblem, savedAtMs }: ComputeSessionContext) {
  if (!saveProblem || saveProblem.reason === "other") return "";
  const since =
    savedAtMs === undefined
      ? "Nothing in this sandbox is saved"
      : `Nothing in this sandbox since ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))} is saved`;
  return `${since}, ${saveProblems[saveProblem.reason]} All of it is lost when the sandbox ends.`;
}

function continuedText({ continued, binding, sandboxName, hostName }: ComputeSessionContext) {
  if (!continued) return "";
  const { savedAtMs, withheldCount, refsLeft, leftOut } = continued;
  const left = leftOut
    ? `These could not be saved and stayed behind:\n${leftList(leftOut, binding.roots)}\n`
    : "";
  const withheld = withheldCount
    ? `${withheldCount === 1 ? "1 file was" : `${withheldCount} files were`} left out for a name that suggests credentials, also from other branches and stashes. \`git stash pop\` fails for a stash that had one.`
    : "";
  const containers = continued.docker
    ? "Its Docker containers, images and volumes are gone, with any data in them."
    : "";
  if (continued.planned)
    return [
      `T3 moved this thread to another sandbox: ${sandboxName ?? "a new one"} (${binding.provider}${hostName ? `, on ${hostName}` : ""}). Its files, commits, local branches and stashes came along, uncommitted changes included. They are now in ${binding.roots.join(", ")}, wherever they were before.`,
      "Every command and service of the old one has ended. Files that Git ignores, such as node_modules, and commits on no branch did not come along.",
      containers,
      withheld,
      left,
      "Install and start again what you still need.",
    ]
      .filter(Boolean)
      .join(" ");
  const files =
    savedAtMs === undefined
      ? "None of its files were saved. This one has the thread's own branch, where its commits were already brought out, or else the commit the thread began with. All other work is gone."
      : `This one has its files, commits, local branches and stashes as of ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. Later changes are gone. They are now in ${binding.roots.join(", ")}, wherever they were before.`;
  return [
    `This thread's last sandbox ended, and T3 went on in a new one. ${files}`,
    "Every command and service has ended. Files that Git ignores, such as node_modules, and commits on no branch did not come along.",
    containers,
    refsLeft
      ? `Branches or stashes that could not be saved or restored, and are gone: ${refsLeft}.`
      : "",
    withheld,
    left,
    "Before you go on, compare `git status` and `git log` with what you remember. Redo what is missing and start what you still need.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Said once, on the first turn on this machine after one in a sandbox, which may be gone. */
export const returnedText = (
  { machine, branch }: { readonly machine: string; readonly branch?: string },
  cwd: string | null,
) =>
  [
    `This thread no longer works in a sandbox. It works on the user's machine ${machine} now, in ${cwd ?? "the project's folder"}.`,
    `Files, commits, branches and stashes changed in the sandbox stayed there${branch ? `, except the commits that were already brought to the branch ${branch} of this repository` : ""}.`,
    "Its paths, commands and services are not here either. Before you go on, compare `git status` and `git log` with what you remember.",
  ].join(" ");

/** Said once, on the first turn after they ended. The agent may still count on them. */
function endedJobsText({ endedJobs }: ComputeSessionContext) {
  if (!endedJobs?.length) return "";
  const jobs = endedJobs.map(
    ({ jobId, kind, endedAtMs }) =>
      `- ${kind} ${jobId}, ${DateTime.formatIso(DateTime.makeUnsafe(endedAtMs))}`,
  );
  return `These jobs have ended since your last turn, because the turn was stopped, T3 or the sandbox restarted, the thread moved or their time was up. Nothing started them again. Start those you still need.\n${jobs.join("\n")}`;
}
