import type {
  ComputeBindingStatus,
  ComputeLeftOut,
  ComputeOnMachine,
  ComputeSessionContext,
  ComputeSwitchProblem,
  ThreadId,
} from "@t3tools/contracts";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { NoWayBack } from "./Allowance.ts";
import type { ComputeService } from "./ComputeService.ts";
import { ComputeStore } from "./ComputeStore.ts";
import { failure, publicResult, sameTarget } from "./Core.ts";
import { hasEnded } from "./Placement.ts";
import { STAYS_HERE } from "./Refusals.ts";
import { cannotStart } from "./Start.ts";
import { projectToolsText } from "./workspace/ProjectTools.ts";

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
  machine:
    "This sandbox started with the uncommitted changes the user had on their machine, so `git status` lists those too. They are the user's. If your work needs them, commit them first, as a commit of their own, and say so in your reply. If not, leave them out of your commits.",
  run: "This sandbox started with the files an earlier run started with, uncommitted changes included, so `git status` lists those too. If your work needs them, commit them first, as a commit of their own, and say so in your reply. If not, leave them out of your commits.",
};

const stayedText = (stayed: ComputeLeftOut | undefined) =>
  stayed
    ? `These uncommitted files stayed on the user's machine, so this sandbox doesn't have them as they are there. If your work needs one, say so in your reply:\n${leftList(stayed, [])}`
    : "";

export function computeInstructions(context: ComputeSessionContext) {
  const {
    startChanges,
    stayed,
    binding,
    grants,
    instructions,
    skillIndex,
    sandboxName,
    docker,
    unshared,
    hostName,
    machines,
    maySwitch,
    savedValues,
    machinesForDeploy,
    tools,
    keepFolder,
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
    keepFolder,
    authorized: grants.map((grant) => grant.scope),
    machines,
    savedValues,
  };
  return [
    `This thread works in a T3 sandbox. There is no sudo or apt${docker ? "" : " or Docker"} in it: install packages with npm, pip and the like, into the project or the home folder.${docker ? "" : " Work that needs Docker is for the user's machine: if you can't get there, do the rest here and say in your reply what is left."} A move to another sandbox leaves behind what Git ignores, such as node_modules.`,
    docker
      ? "Docker and Docker Compose work here. compute_cancel and a restart of T3 end your command, not the containers it started: stop those with `docker compose down`. Keep a database in a named volume, not in a folder of the project, where its files would belong to another user. Mount files into a container only from your project's folder. It doesn't see your /tmp: a folder mounted from there lacks your files, and a file becomes an empty folder, without an error. Containers, images and volumes are gone after a move and when the sandbox ends."
      : "",
    "Use T3 compute tools for every workspace operation. A target override applies to one call. Keep the same clientRequestId on retry.",
    "If the sandbox is unavailable, do what the tool's answer says. An authorized raw exec runs with the host user’s full shell privileges. File roots constrain file tools only.",
    "A running command holds up nothing in the sandbox, but a call you make after one that you wait for starts only when that one is done. Start anything longer than a few seconds with `detached`, and go on reading, searching and using Git. Writes happen in the order you make them.",
    `${docker || unshared ? "Only this thread and its subagents can work in this sandbox." : "Other threads can work in this sandbox too."} Keep to your own \`roots\`, and stop only processes you started. All share its ports: when one is taken, use another.`,
    "A restart of T3 or of the sandbox ends every running job and service. Files and commits stay.",
    "To look at a page you serve here, start its server with compute_service, call preview_open with that port as `target`, then preview_snapshot with includeImage=true. The user sees the same tab. It opens only this sandbox's localhost, and `save` and preview_status do not work here.",
    "Read a file attached to a message with compute_read, at the path the message gives, even outside the roots. Before you change files in a subfolder, read its own AGENTS.md or CLAUDE.md: only those of the roots are below.",
    "Work leaves the sandbox in three steps: commit (Git has the user's name and email if their machine has them, so set neither; if a commit fails without them, ask the user for both), call push_compute_commits, then open the pull request with pull_request_create. Leave screenshots of the change uncommitted and pass them there as `images`. `gh` may be installed, but nothing here is signed in, so it and `git push` fail.",
    `The pull_request_* tools and ci_logs work without a login, but only for the pull requests of this thread's own branches: read and edit them, answer their comments, see their checks. ${machines?.length && !machinesForDeploy ? "Any other needs `gh` on one of the `machines` below." : "Tell the user if the work needs any other."}`,
    "T3 keeps a record of each thread the user writes in, where they turned that on: what they asked for, what is built, what they decided. Read this thread's with t3_record_read after a compaction, before you call multi-part work finished, and when the user asks what is left. Name every ask that is still open in that reply. Save a design that must outlast this sandbox with t3_record_note, by its `path` here. A subagent with full access reads its parent's record, and puts such a design into its result instead.",
    keepFolder
      ? "What must outlast this sandbox and doesn't belong in the project goes into `keepFolder` below: notes, results, pictures, data. T3 saves it with the project, after each turn at the latest, and it is there again in this thread's next sandbox. Commands and file tools can use it. It takes files of up to 25 MB each, 100 MB and 2,000 files in all, so no node_modules, builds or databases in use, and none with logins or keys. Where the user has thread records on, its text files are in this thread's record too: put no customer data there. A subagent that works in your sandbox shares it. One in a sandbox of its own has another one that you can't see, so it hands files over in its result, and an offloaded job has none, so it writes into the project."
      : "",
    "The Git history here is a copy of at most the last 100 commits, without a remote on purpose: `git fetch`, `git pull` and `origin/…` don't work, and `git log`, `git blame` and merge bases end at its oldest commit. For an earlier one Git says `bad object` or `unknown revision`: nothing is damaged.",
    projectToolsText(tools),
    machinesForDeploy && machines?.length
      ? "`machines` below are the user's own, outside this sandbox. In this thread's mode you can only put files on them, and only in a folder the user allows: call request_machine_access with `deploy` for that folder, then compute_deploy once they said yes. Go on with the rest until the answer comes."
      : machines?.some(({ access }) => !access || access.deploy)
        ? maySwitch
          ? `\`machines\` below are the user's own, outside this sandbox. When the work needs what only one of them has, such as ${docker ? "" : "Docker, "}a login, \`gh\` or \`orch\`, or the user asks for it, call switch_to_machine: the whole thread goes on there, without asking the user. If the task needs it throughout, switch before you start any of it. Work that a sandbox can do stays here. To put there only what you built, stay here and call compute_deploy, which needs no request. If a command has to run there after each copy, ask for just that with request_machine_access and \`deploy\`. For one with \`access\`, you can also pass its target to a compute tool until that expires, except where the \`access\` has \`deploy\`: that is only for compute_deploy, in that one folder.`
          : `\`machines\` below are the user's own, outside this sandbox. When the work needs what only one of them has, such as ${docker ? "" : "Docker, "}a login, \`gh\` or \`orch\`, call request_machine_access and go on with the rest until the answer comes: this thread goes to none by itself. To put there only what you built, ask with \`deploy\` for that folder, then call compute_deploy once they said yes. One with \`access\` is yours to use until that expires: pass its target to a compute tool, except where the \`access\` has \`deploy\`: that is only for compute_deploy, in that one folder.`
        : machines?.length
          ? "`machines` below are the user's own, outside this sandbox, and this thread may use them until its access expires: pass one's target to a compute tool."
          : "",
    savedValues?.length
      ? "`savedValues` below are the names of logins and keys the user saved for this project. A command that needs one gets it only if you name it in `savedValues` of compute_exec, compute_test or compute_service, as an environment variable of that name. Have the program read the variable: in `.npmrc`, for example, write `${NPM_TOKEN}` as it is. T3 shows `***` where a value would appear in what you read. It neither saves nor pushes a file that holds one, so put no value in a file of the project."
      : "",
    startChanges ? startChangesText[startChanges] : "",
    stayedText(stayed),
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
    cameBackText(context),
    agentFilesText(context),
    leftOutText(context),
    saveProblemText(context),
    switchProblemText(context),
    takenBackText(context.takenBack),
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
/** The same for the `keep` folder beside the project. */
const keptReasons = {
  ...leftReasons,
  size: "over 25 MB, or more than the 100 MB and 2,000 files that T3 keeps there",
  late: "not all of it has reached T3 yet. T3 goes on with it. If that lasts, it is too large for this connection: make it smaller",
  unread:
    "T3 can't read it: it has to be a folder, not a link, and no file name in it can have a backslash",
};
const UNREADABLE = "only another user of the sandbox can read it, such as a container's";

const MB = 1024 ** 2;
/** Rounded up, so that a file just over a limit doesn't look as if it were at it. */
const sizeText = (bytes: number) =>
  bytes < MB || bytes >= 1024 * MB
    ? formatBytes(bytes)
    : `${(Math.ceil((bytes / MB) * 10) / 10).toFixed(1)} MB`;

/** `gone`: of a sandbox that the thread left, where no later save brings what was on its way. */
function leftList(
  { count, files }: ComputeLeftOut,
  roots: readonly string[],
  { gone = false }: { readonly gone?: boolean } = {},
) {
  const named = files
    .slice(0, 10)
    .map(({ root, path, reason, unreadable, sizeBytes, savedValue, savedValueRetired, kept }) => {
      const size = sizeBytes === undefined ? "" : ` (${sizeText(sizeBytes)})`;
      const held = savedValueRetired
        ? `it holds a saved value that was removed or replaced, ${savedValue}`
        : `it holds the saved value ${savedValue}`;
      const why = savedValue
        ? held
        : unreadable
          ? UNREADABLE
          : kept
            ? gone && kept === "late"
              ? "not all of it had reached T3"
              : keptReasons[kept]
            : leftReasons[reason];
      const at = `${roots[root] ?? "."}/${path}`;
      return `- ${kept ? at.replace(/[^/]+\/\.\.\//, "") : at}${size}: ${why}`;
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
      ({ reason, unreadable, savedValue, kept }) =>
        !unreadable && !savedValue && !kept && reasons.includes(reason),
    );
  return [
    `T3 saves this sandbox after each turn, and these are not in the save. They are lost when the sandbox ends:\n${leftList(leftOut, binding.roots)}`,
    has("size", "hard_link", "name")
      ? "Commit a file that belongs to the project: `git add` alone is not enough, but what is committed is always saved. Let Git ignore one that can be made again. Tell the user about any other one, because they can have it saved too."
      : "",
    has("link", "repository")
      ? "Nobody can have a link or repository like that saved. Let Git ignore it if it can be made again. If work in it would be lost, tell the user."
      : "",
    leftOut.files.some(({ kept, savedValue }) => kept && (kept === "name" || savedValue))
      ? "Files in `keep` that are named like logins or hold a saved value stay in this sandbox on purpose. Don't rename, copy or pack one to get it saved. If its content would be lost, tell the user."
      : "",
    leftOut.files.some(
      ({ kept, savedValue }) => kept && kept !== "late" && kept !== "name" && !savedValue,
    )
      ? "Nobody can have more saved of the folder `keep`. Make a file that is too large smaller, and delete what can be made again. If the content of any other would be lost, leave it there and tell the user."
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

/** Said with each file changed while Git still lists conflicts. */
export const changedInMerge =
  "T3 can't save this sandbox while a merge, rebase, cherry-pick or stash is unfinished, so this change is lost if the sandbox ends first. If you leave that unfinished, say in your reply that this work isn't saved.";

/** Said once for each cause. */
function saveProblemText({ saveProblem, savedAtMs }: ComputeSessionContext) {
  if (!saveProblem || saveProblem.reason === "other") return "";
  const since =
    savedAtMs === undefined
      ? "Nothing in this sandbox is saved"
      : `Nothing in this sandbox since ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))} is saved`;
  return `${since}, ${saveProblems[saveProblem.reason]} All of it is lost when the sandbox ends.`;
}

const refsText = (refsLeft = 0) =>
  refsLeft
    ? `Branches or stashes that could not be saved or restored, and are gone: ${refsLeft}.`
    : "";

function continuedText({ continued, binding, sandboxName, hostName }: ComputeSessionContext) {
  if (!continued) return "";
  const { savedAtMs, withheldCount, refsLeft, leftOut } = continued;
  const left = leftOut
    ? `These could not be saved and stayed behind:\n${leftList(leftOut, binding.roots, { gone: true })}\n`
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
  if (continued.cleared)
    return [
      `While this thread had nothing to do, T3 saved everything in its folder and then deleted that folder, to make room for other threads. It goes on from that save: its files, commits, local branches and stashes are in ${binding.roots.join(", ")}, uncommitted changes included. No work is lost.`,
      "Files that Git ignores, such as node_modules, are not there, and what you left outside that folder may be gone. Install and start again what you still need.",
    ].join(" ");
  if (continued.silent) {
    const { jobs } = continued.silent;
    return [
      `This thread's last sandbox stopped answering, so T3 went on in another one. That one may still run, but you can't reach it.`,
      savedAtMs === undefined
        ? "None of its files were saved. This one has the thread's own branch, where its commits were already brought out, or else the commit the thread began with."
        : `This one has its files, commits, local branches and stashes as of ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. What changed later stayed there.`,
      `Your files are now in ${binding.roots.join(", ")}, wherever they were before. Files that Git ignores, such as node_modules, and commits on no branch did not come along.`,
      jobs.length
        ? `These may go on in the old sandbox: ${jobs.map(({ jobId, kind }) => `${kind} ${jobId}`).join(", ")}. Before you repeat one that changes something elsewhere, such as a push or a deploy, check whether it already happened.`
        : "",
      refsText(refsLeft),
      withheld,
      left,
      "Before you go on, compare `git status` and `git log` with what you remember. Redo what is missing and start what you still need.",
    ]
      .filter(Boolean)
      .join(" ");
  }
  const files =
    savedAtMs === undefined
      ? "None of its files were saved. This one has the thread's own branch, where its commits were already brought out, or else the commit the thread began with. All other work is gone."
      : `This one has its files, commits, local branches and stashes as of ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. Later changes are gone. They are now in ${binding.roots.join(", ")}, wherever they were before.`;
  return [
    `This thread's last sandbox ended, and T3 went on in a new one. ${files}`,
    "Every command and service has ended. Files that Git ignores, such as node_modules, and commits on no branch did not come along.",
    containers,
    refsText(refsLeft),
    withheld,
    left,
    "Before you go on, compare `git status` and `git log` with what you remember. Redo what is missing, and install and start again what you still need.",
  ]
    .filter(Boolean)
    .join(" ");
}

const files = (count: number) => (count === 1 ? "1 changed file" : `${count} changed files`);

const tookAlong = {
  own: "The uncommitted changes of this thread's worktree came along.",
  shared:
    "The uncommitted changes of the worktree came along. T3 did not make it for this thread alone, so they can be someone else's: commit only your own, by name.",
  stayed: "What was uncommitted in this thread's folder there stayed there.",
};

/** Said once, on the first turn in a sandbox after the thread worked on the machine. */
function cameBackText({ cameBack, binding }: ComputeSessionContext) {
  if (!cameBack) return "";
  const { machine, started, branches, uncommitted, commitsLeft, restored, refsLeft } = cameBack;
  if (started)
    return [
      `This thread moved from the user's machine ${machine} into a sandbox, and goes on here. Your files are in ${binding.roots.join(", ")}, wherever they were before, at commit ${started.commit}${started.branch ? ` on \`${started.branch}\`` : ""}.`,
      started.wasOn
        ? `When you asked for the move, that folder was on \`${started.wasOn}\`. Check that this work belongs on the commit it has now, and tell the user if not.`
        : "",
      started.uncommitted ? tookAlong[started.uncommitted] : "",
      `What Git ignores, such as node_modules, and what ran there are not here: install and start what you need. Nothing can be fetched here.`,
      "Compare `git status` and `git log` with what you remember before you go on.",
    ]
      .filter(Boolean)
      .join(" ");
  return [
    `This thread worked on the user's machine ${machine} and is back in a sandbox, a new one. Your files are in ${binding.roots.join(", ")}.`,
    restored
      ? "It has the files, commits and stashes the last sandbox had, uncommitted changes included. What Git ignores, such as node_modules, did not come along, and nothing that ran there still runs."
      : "It started from the project's commit, since nothing of an earlier sandbox could be put back.",
    refsText(refsLeft),
    branches.length
      ? `The commits made on ${machine} are on ${branches.map((name) => `\`${name}\``).join(" and ")} here. Merge what this work needs.`
      : "",
    uncommitted
      ? `${files(uncommitted)} in the folder this thread used on ${machine} stayed there, because they are in no commit. They can be the user's own.`
      : "",
    commitsLeft
      ? `Commits made on ${machine} may be missing here. They are still there. Tell the user if this work needs them.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** What an agent can do about threads it started that work in the files it wants to leave. */
export const childrenProblem = (children: ReadonlyArray<string>, tool: string) =>
  `Threads you started are still at work in the same files: ${children.map((title) => `"${title}"`).join(", ")}. What they change after you leave would not come along. Wait until they are done, or stop them with task_cancel, then call ${tool} again if you still need to.`;

/** The same for its own subagents: they end with the session that the thread leaves. */
export const subagentsProblem = (subagents: ReadonlyArray<string>) =>
  `Subagents of yours still run here: ${subagents.map((label) => `"${label}"`).join(", ")}. They would end when this thread moves, with their work half done. Wait until they are done, or stop them, then call switch_to_sandbox again if you still need to.`;

/** Why a switch was not asked for after all: nothing would have gone on in the other place. */
export const notQueued =
  "T3 could not queue your `continuationPrompt`, so this thread does not switch and still works where it did. Call this tool once more. If that fails too, do what can be done here, and tell the user what is left undone.";

const noSandbox = {
  not_allowed: "T3 may not make a sandbox without asking here",
  limits_ended: "The time that the user's limits allow sandboxes for is over",
  spending_cap: "The user's spending limit leaves nothing for another sandbox",
  size: "The sandbox size of this project is larger than the limits or any provider allow",
  provider_off: "The provider picked for this thread's sandboxes is switched off or removed",
  provider_asks: "The provider picked for this thread's sandboxes creates none without asking",
} satisfies Record<NoWayBack, string>;

/** Said to an agent that leaves nothing behind which T3 can see. */
export const noWayBackText = (why: NoWayBack) =>
  `${noSandbox[why]}, so there is no way back by itself. Stashes and commits on other branches stay behind. If this work needs any, commit them on this branch before you end this turn.`;

/** What an agent can do about work that it could not get back once it has left. */
export const oneWayProblem = ({
  why,
  uncommitted,
  commitsLeft,
}: {
  readonly why: NoWayBack;
  readonly uncommitted: number;
  readonly commitsLeft: boolean;
}) =>
  [
    `${noSandbox[why]}, so this thread could not come back by itself for what it leaves.`,
    uncommitted
      ? `${files(uncommitted)} here ${uncommitted === 1 ? "is" : "are"} in no commit. Commit what belongs to the project and delete the rest.`
      : "",
    commitsLeft
      ? "Commits can't be brought to the user's repository yet. Call push_compute_commits, which says why."
      : "",
    "Then call switch_to_machine again.",
  ]
    .filter(Boolean)
    .join(" ");

const wayBack = {
  not_allowed: "turn on Create without asking in the sandbox settings",
  limits_ended: "change the limits in the sandbox settings",
  spending_cap: "change the limits in the sandbox settings",
  size: "choose a smaller size for the project or raise the limits",
  provider_off: "turn that provider on or pick another for this thread",
  provider_asks: "turn on Create without asking there or pick another provider for this thread",
} satisfies Record<NoWayBack, string>;

/** Why the agent that asked to go back stays. */
export const noWayBackProblem = (why: NoWayBack) =>
  `${noSandbox[why]}, so this thread can't go back to one by itself. Go on here. If the work needs a sandbox, tell the user, who can ${wayBack[why]}.`;

const switchProblems = {
  unsaved:
    "because not everything in this sandbox could be saved, and leaving would lose the rest for good. Finish or abort an unfinished merge or rebase, commit what belongs to the project, and get rid of what can be made again: let Git ignore it, or in `keepFolder` delete it. Then call switch_to_machine again if the work still needs the machine. With a file that can't be made again, or if you aren't sure, don't call it again. Leave that file where it is: moved elsewhere, renamed or ignored, it would be lost without anyone noticing. Tell the user which files would be lost, ask whether to go without them, and end your turn.",
  no_answer:
    "because the sandbox did not answer. Try once more if the work still needs the machine.",
  denied: "because it no longer has full access. Tell the user what is left undone.",
  one_way:
    "because some of its work is in no commit or can't be brought to the user's repository, and T3 may not make a sandbox to come back for it. Commit what belongs to the project, call push_compute_commits, and then call switch_to_machine again if the work still needs the machine.",
  other: "because T3 could not take it out of the sandbox. Tell the user.",
};

function switchProblemText({ switchProblem }: ComputeSessionContext) {
  if (!switchProblem) return "";
  const { reason, children = [], jobsEnded } = switchProblem;
  return reason === "children"
    ? `This thread did not switch to the machine and still works in the sandbox. ${childrenProblem(children, "switch_to_machine")}`
    : `This thread did not switch to the machine, ${switchProblems[reason]} It still works in the sandbox, and ${jobsEnded ? "its files are as they were, but its commands and services there have ended. Start again what you still need." : "nothing was lost."}`;
}

/** Said once, on the next turn after a person cancelled what its agent had asked for. */
export function takenBackText(takenBack: ComputeBindingStatus["takenBack"]) {
  if (!takenBack) return "";
  return takenBack.to === "machine"
    ? "The user took back the switch to the machine you asked for, so this thread still works in the sandbox. Don't ask for it again unless the user tells you to. Do what can be done here, and say what is left undone."
    : "The user took back the move to a sandbox you asked for, so this thread still works on this machine. Don't ask for it again unless the user tells you to. Go on here.";
}

/** Said once, on the first turn that stays on this machine although it was to go to a sandbox. */
export const returnProblemText = ({ children = [], start }: ComputeSwitchProblem) =>
  start
    ? `This thread did not go to a sandbox. ${cannotStart(start).message} ${STAYS_HERE} Don't call switch_to_sandbox again unless the user asks for it or what stood in the way is gone: each try can cost what a sandbox costs.`
    : `This thread did not go to a sandbox and still works on this machine. ${childrenProblem(children, "switch_to_sandbox")}`;

/**
 * A ref to start this thread's worktree from. Git records no base for it, where a branch would
 * become the target of the worktree's pull request.
 */
export const afterSandbox = (branch: string) => `${branch}~0`;

type Returned = Effect.Success<ReturnType<ComputeService["Service"]["returned"]>>;

/** What a sandbox that had ended before the switch took with it. */
export function lostText({ lost, savedAtMs }: Pick<ComputeOnMachine, "lost" | "savedAtMs">) {
  if (!lost) return "";
  if (savedAtMs === undefined)
    return "Its sandbox had already ended, and nothing in it was ever saved. All work that was not brought to this repository is gone.";
  const { leftOut, refsLeft } = lost;
  return [
    `Its sandbox had already ended, and was last saved at ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. Later changes are gone.`,
    refsText(refsLeft),
    leftOut
      ? `These were not in that save and are gone too:\n${leftList(leftOut, [], { gone: true })}\n`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function switchedText(
  { uncommitted, withheldCount, docker, reason, copiesStayed }: ComputeOnMachine,
  { branch, start, oneWay }: Returned,
  worktree: "own" | "new" | null,
) {
  const from = branch ? afterSandbox(branch) : start?.commit;
  // Without `startFromOrigin: false`, a setting can start the worktree from an older pushed state.
  const base = from
    ? `, baseRef \`${from}\` and startFromOrigin false`
    : " and the `baseRef` this work belongs on";
  const unknown = from
    ? ""
    : " T3 doesn't know what the sandbox started from, and this folder can have anything checked out, so ask the user for the base if nothing tells you.";
  const target = start?.branch
    ? `Its pull request goes into \`${start.branch}\`.`
    : "No base branch is recorded for it, so name one when you open its pull request.";
  const commits = branch
    ? `The commits from the sandbox are on \`${branch}\`. Merge it if they are not in this worktree yet.`
    : worktree === "new" && start
      ? `It starts from ${start.commit}, the commit the sandbox started from.`
      : "";
  const copies =
    worktree === "own" && copiesStayed
      ? `Uncommitted files here can be this thread's own from before it went into the sandbox, which had copies of them and worked on those. Git merges nothing over such a file. For each one, see \`git diff\`${branch ? ` and what \`${branch}\` has` : ""}: restore it if the later version is there, and keep it if not. One you don't know can be the user's.`
      : "";
  return [
    uncommitted
      ? `${files(uncommitted)} there, in no commit, are saved${oneWay ? ", but you can't get them back by yourself: tell the user if this work needs them" : " and are back once you call switch_to_sandbox"}.`
      : "",
    withheldCount
      ? `${withheldCount === 1 ? "1 file was" : `${withheldCount} files were`} left out of that save for a name that suggests credentials.`
      : "",
    docker
      ? "Docker containers, images and volumes of the sandbox did not come along, with any data in them."
      : "",
    // Before the worktree: an agent that reads of that first moves there with all its work.
    oneWay
      ? `${noSandbox[oneWay]}, so you can't go back to one by yourself. Finish the task here.`
      : reason
        ? "Do here what needs this machine. Then decide, before you change a file: if much work is left that needs nothing on this machine, and no thread you started is at work here, call switch_to_sandbox and do that work there. Otherwise finish the task here."
        : "",
    worktree
      ? `This is this thread's own worktree: change files here. ${[copies, commits, worktree === "new" && target].filter(Boolean).join(" ")}`.trim()
      : `This is the project's folder, which can hold the user's own changes: leave those alone. If you finish the task here and will change files, first call t3_worktree_handoff with a new \`branch\`${base}: you go on in a worktree of your own${branch ? " with your commits" : ""}, and this folder stays as it is.${unknown} Only if the user wants the changes in this folder, make them here, and commit only your own, by name. ${target}`,
  ];
}

/** Said once, on the first turn on this machine after one in a sandbox, which may be gone. */
export const returnedText = (
  returned: Returned,
  cwd: string | null,
  /** Its own worktree, or one that it got for this turn. Null in the project's folder. */
  worktree: "own" | "new" | null,
  /** Where this machine has a copy of the sandbox's `keep` folder. */
  keptAt: string | null = null,
) => {
  const { machine, branch, cameAlong, switched } = returned;
  const here = [
    cameAlong?.commits && "the commits, which are on the branch checked out here",
    !cameAlong?.commits &&
      branch &&
      `the commits that were already brought to the branch ${branch} of this repository`,
    cameAlong?.uncommitted &&
      `the ${cameAlong.uncommitted === 1 ? "1 uncommitted file, which is" : `${cameAlong.uncommitted} uncommitted files, which are`} here too, still uncommitted`,
  ].filter(Boolean);
  return [
    `This thread no longer works in a sandbox. It works on the user's machine ${machine} now, in ${cwd ?? "the project's folder"}.`,
    switched?.commitsLeft
      ? "Not all of its commits could be brought to this repository. They are saved with the sandbox's files."
      : "",
    switched?.lost
      ? lostText(switched)
      : `Files, commits, branches and stashes changed in the sandbox stayed there${here.length ? `, except ${here.join(", and ")}` : ""}.`,
    keptAt
      ? `The files of its \`keep\` folder are safe and come back with the next sandbox. A copy to read is in ${keptAt}: T3 takes no change to it.`
      : "",
    ...(switched ? switchedText(switched, returned, worktree) : []),
    "Its paths, commands and services are not here either. Before you go on, compare `git status` and `git log` with what you remember.",
  ]
    .filter(Boolean)
    .join(" ");
};

/** Said once, on the next turn. The agent may still count on them. */
function endedJobsText({ endedJobs }: ComputeSessionContext) {
  if (!endedJobs?.length) return "";
  const jobs = endedJobs.map(
    ({ jobId, kind, endedAtMs }) =>
      `- ${kind} ${jobId}, ${DateTime.formatIso(DateTime.makeUnsafe(endedAtMs))}`,
  );
  return `These jobs have ended since your last turn began, because the turn was stopped, T3 or the sandbox restarted, the thread moved or their time was up. Nothing started them again. Start those you still need, but first look whether one still runs.\n${jobs.join("\n")}`;
}
