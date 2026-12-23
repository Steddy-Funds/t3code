import type {
  ComputeBindingStatus,
  ComputeFailure,
  ComputeResources,
  ComputeStartProblem,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { LINK_CLIENT_NAME_PREFIX } from "../peer/PeerLinks.ts";
import { priceOf } from "./Allowance.ts";
import type { ComputeAuthority, ComputeLinkState } from "./ComputePorts.ts";
import { sameTarget } from "./Core.ts";
import { DOCKER_BY_USER } from "./Launch.ts";
import { cannotStart, noStartsText } from "./Start.ts";

/** Refused calls here leave the thread where it is, where its other tools still work. */
export const outside: ReadonlySet<string> = new Set([
  "list_compute",
  "place_compute",
  "create_compute",
  "lease_compute",
  "bind_compute",
]);

export const NOT_A_SANDBOX =
  "a container, bwrap or a worktree you set up yourself is not a T3 sandbox";

/** Said where a move into a sandbox did not happen. It ends only work that has to be in one. */
export const STAYS_HERE = `This thread still works on this machine. If the user, their instructions or the project's setting wants this work in a sandbox, stop now and tell the user what stood in the way. If you schedule another try, let it end after a few, and tell the user when. Run nothing for it here, also no install, test or baseline, and change no file: ${NOT_A_SANDBOX}. Only if you chose the sandbox yourself, go on here.`;
const STAYS_IN_IT =
  "This thread still works in its own sandbox. Do there what needs no other, and tell the user what stood in the way of the rest.";

type Refused = Pick<
  ComputeFailure,
  "code" | "reason" | "quota" | "operationId" | "startsAgainAtMs" | "startsKept" | "extraStart"
>;

/** Only the user can change what is in the way. */
const forUser = (what: string) => ({ what, stop: true });
const forAgent = (what: string) => ({ what, stop: false });

const size = ({ cpuMillicores, memoryBytes, diskBytes }: ComputeResources) =>
  `${cpuMillicores / 1000} CPU, ${(memoryBytes / 2 ** 30).toFixed(1)} GB memory and ${(diskBytes / 2 ** 30).toFixed(1)} GB disk`;

function overQuota({ quota }: Pick<ComputeFailure, "quota">) {
  if (!quota) return forUser("That is a larger sandbox than the user's settings allow.");
  const { asked, inUse, limit, sandboxes } = quota;
  const free: ComputeResources = {
    cpuMillicores: Math.max(0, limit.cpuMillicores - inUse.cpuMillicores),
    memoryBytes: Math.max(0, limit.memoryBytes - inUse.memoryBytes),
    diskBytes: Math.max(0, limit.diskBytes - inUse.diskBytes),
  };
  const what = `The user's quota for all sandboxes together has no room for this one. It asks for ${size(asked)}. The quota is ${size(limit)}, and ${sandboxes} sandboxes hold ${size(inUse)}.`;
  return free.cpuMillicores >= 1000 && free.memoryBytes >= 2 ** 29 && free.diskBytes
    ? forAgent(
        `${what} One of at most ${size(free)} still fits: create that one. Only if the work needs more, tell the user.`,
      )
    : forUser(`${what} The user can stop a sandbox or raise the quota in Settings, Compute.`);
}

function explain(failure: Refused) {
  const { code, reason } = failure;
  switch (code) {
    case "denied":
      switch (reason) {
        case "grant":
          return forUser(
            "This thread has no access to do that. The user gives it with Sandbox… in the thread's menu.",
          );
        case "expired":
          return forUser(
            "This thread's access to sandboxes has expired. The user renews it with Sandbox… in the thread's menu.",
          );
        case "policy":
          return forAgent(
            "Only a thread the user started, with full access and outside plan mode, can work on a machine itself. Go on without it, or tell the user what is left undone.",
          );
        case "provider":
          return forUser(
            "Docker Sandboxes can open a browser on that machine, so nothing was created. The user has to run `sbx settings set browser.enabled false` there first.",
          );
        case "roots":
          return forAgent("That path is outside the folders this thread may use.");
        case "withheld":
          return forAgent(
            "T3 keeps files with names that logins and keys often have, such as .env or credentials.json, out of the file tools, whatever they hold. Use another name. If it has to be this one, tell the user which file you need and why.",
          );
        case "generation":
          return forAgent("That sandbox no longer exists. list_compute names those that do.");
        case "lease":
          return forAgent("Another thread has reserved that sandbox. Use another one.");
        case "saved_value":
          return forAgent(
            "Nothing ran. `savedValues` takes names that get_compute_binding lists under savedValues now, and works only in a sandbox. If the command needs another login, tell the user which one: a person saves it for the project in its settings, under Saved values, and switches it on for agents there.",
          );
        case "narrower_task":
          return forAgent(
            "Nothing ran. This task has less access than the thread that started it, so its commands get none of the project's saved values. Do what needs none, and name what is left in your answer: the thread that started this task can run it.",
          );
        case "docker":
          return forAgent(
            "The sandbox of the thread that started this one has Docker, which makes commands root there. A thread with less access can't work in it. Say so in your answer.",
          );
        case "origin_gone":
          return forUser(
            "Nothing ran. A thread that this one came from, as a fork or a subagent, is gone. T3 can no longer tell whose it was, so no command here gets a saved value. The user can start a new thread for work that needs one.",
          );
        case "job":
          return forAgent("That job is not one this thread may use that way.");
        default:
          return forUser("This thread's mode or permissions do not allow that.");
      }
    case "budget_exceeded":
      switch (reason) {
        case "quota":
          return overQuota(failure);
        case "rate":
          return forUser(
            "This size is not turned on for that provider, so T3 has no price to check against the user's budget. They turn it on in Settings, Compute.",
          );
        case "ttl":
        case "expired":
          return forUser("The user's spending limits do not cover that much time.");
        default:
          return forUser("That would pass the user's spending cap for sandboxes.");
      }
    case "no_capacity":
      switch (reason) {
        case "lease":
          return forAgent("That sandbox has to be reserved with lease_compute first.");
        case "ttl":
          return forAgent("That sandbox stops before then. Ask for less time.");
        default:
          return forUser("No running sandbox this thread may use has room for that.");
      }
    case "approval_required":
      return forUser("The user has to approve this first.");
    case "unsupported_surface":
      switch (reason) {
        case "native_tools":
        case "startup_reads":
          return forUser(
            "This thread's agent can't run in a sandbox. Only Codex and Claude threads can.",
          );
        case "protocol":
          return forUser(
            "The machine that runs the sandbox needs a newer T3 Code. The user has to update it there.",
          );
        case "merge":
          return forAgent(
            "Nothing was saved: a merge, rebase, cherry-pick or stash is unfinished, and Git still lists conflicts. It has to be committed or aborted first.",
          );
        case "submodule":
          return forAgent("Nothing was saved: T3 can't save a project with a changed submodule.");
        case "generation":
          return forAgent(
            `Nothing was created or charged: this thread already works in a sandbox, and can't go into a second one by itself. ${DOCKER_BY_USER}`,
          );
        case "docker":
          return forUser(
            "That provider can't give a sandbox Docker, or T3 Code on the machine that runs its sandboxes is too old for it. Nothing was created or charged.",
          );
        default:
          return forAgent("That does not work in a sandbox.");
      }
    case "unavailable":
      switch (reason) {
        case "signed_out":
          return forUser(
            "The sandbox provider's client on that machine is not signed in. The user has to sign in to it there.",
          );
        case "quota":
          return forUser("The sandbox provider has no room for another sandbox on this account.");
        case "job":
          return forAgent("That job can't be reached. compute_job says whether it has ended.");
        default:
          return forUser("The sandbox or its machine did not answer. Trying once more is fine.");
      }
    case "outcome_unknown":
      return forAgent(
        "No answer came back, so it may have worked. Call again with the same clientRequestId, which checks the first request and does nothing twice.",
      );
    case "stale_binding":
      return forAgent(
        "The thread's sandbox changed. Use the revision get_compute_binding returns now.",
      );
    case "request_conflict":
      return forAgent("That clientRequestId belongs to another request. Use a new one.");
    case "snapshot_mismatch":
      return forAgent("The files no longer match that snapshot. Take one with snapshot_compute.");
    case "busy":
      return reason === "job"
        ? forAgent("A job still runs in the sandbox. Wait for it, or end it with compute_cancel.")
        : reason === "lease"
          ? forAgent("Other threads still use that sandbox.")
          : reason === "unsaved"
            ? forAgent(
                "An earlier job of this thread left files in its folder there, and T3 can't save them, so nothing took their place. bring_offload_work for that job says why. Fix that there, using compute_exec with that `target`, or use another sandbox.",
              )
            : reason === "roots"
              ? forAgent(
                  "That folder holds another thread's files, and T3 does not replace them. To work on those files, bind with source kind `worker`. For files of its own, this thread needs another sandbox: see list_compute.",
                )
              : reason === "rate"
                ? forAgent(
                    priceOf(failure) !== undefined
                      ? `${noStartsText(failure)} Nothing was created. Call list_compute again. Use a sandbox there that has room, or else pass the values of its \`new\` with \`maxStartMicros\`, which accepts that price.`
                      : `${noStartsText(failure)} ${failure.extraStart ? "The user sets that in Settings, Compute. " : ""}Call list_compute again. If its \`new\` now names another provider, create one there. If not, stop here and tell the user. Do not do the work on this machine instead, unless they say so: ${NOT_A_SANDBOX}.`,
                  )
                : forAgent("Another change to the sandbox is under way. Try again in a moment.");
    case "not_found":
      if (reason === "link")
        return forAgent(
          "No machine of that name is linked here with full access. get_compute_binding lists those this thread can use.",
        );
      if (reason === "roots")
        return forAgent(
          "That job's files are gone: its sandbox ended, a later job of this thread took their place, a command removed them, or T3 no longer keeps them after so many later jobs. If you need them, run the job again.",
        );
      return forAgent("That does not exist, or no longer.");
    case "invalid_request":
      if (reason === "roots")
        return forAgent(
          "Name the folders as absolute paths. Folders that hold logins, such as .ssh, can't be given.",
        );
      return forAgent("T3 refused these arguments. Check them against the tool's schema.");
  }
}

/** A request for a machine. One to deploy there is checked on that machine before the user sees it. */
function explainAsk(failure: Refused) {
  switch (`${failure.code} ${failure.reason}`) {
    case "denied policy":
      return forAgent(
        "Only a top-level thread with full access can get a machine. In Auto and Auto-accept edits it can ask for `deploy`, which only puts files there and runs one command. Do the rest in a thread with full access, or tell the user.",
      );
    case "invalid_request grant":
      return forAgent(
        "This thread needs no permission to put files there. Call compute_deploy. Ask for `deploy` only if a command has to run there after it.",
      );
    case "invalid_request roots":
      return forAgent(
        "Name the folders as absolute paths. Folders that hold logins, such as .ssh, can't be given. `deploy` takes exactly one folder, by its full path or from ~/, and access `run`. That folder can't be one for settings either, such as .config, and not ~/bin or Library/LaunchAgents.",
      );
    case "busy roots":
      return forAgent(
        "The user was not asked. That folder holds files that compute_deploy did not put there, and T3 does not replace them. Ask for a folder that does not exist yet.",
      );
    case "not_found link":
    case "unavailable storage":
      return null;
    default:
      return explainDeploy(failure);
  }
}

const ASK_FOR_FOLDER =
  "Call request_machine_access with this machine, the folder in `folders`, access `run` and `deploy`. If a program has to be started or restarted after each copy, name that command in `deploy`. Call compute_deploy again once the user has said yes.";

/** Two places take part in a delivery, so these say which one it was. */
function explainDeploy({ code, reason, operationId }: Refused) {
  switch (`${code} ${reason}`) {
    case "busy job":
      return forAgent(
        `Nothing was changed. The command of an earlier deploy still runs in that folder. Wait until it has ended, or end it with compute_cancel${operationId ? ` and jobId ${operationId}` : ""}. Then call again. If another thread started it, tell the user.`,
      );
    case "approval_required grant":
      return forAgent(
        `In this thread's mode the user has to allow each folder first, and nothing was changed. ${ASK_FOR_FOLDER}`,
      );
    case "approval_required task_limit":
      return forAgent(
        `The user limits agents' tasks on a machine to less than Full access, in Settings, Threads. An agent started this thread, so the user has to allow each folder first, and nothing was changed. ${ASK_FOR_FOLDER}`,
      );
    case "outcome_unknown undefined":
    case "outcome_unknown idempotency":
      return forAgent(
        "The files are there, but no answer came back from the command, so it may have run. Call again with the same clientRequestId: that copies nothing, and says what became of it. If it gives this answer again, T3 lost track of the command and it may still run there: tell the user, who can look on that machine.",
      );
    case "unsupported_surface protocol":
      return forUser(
        "T3 Code on that machine, or on the one that runs the sandbox, is too old for this. The user has to update it.",
      );
    case "unsupported_surface policy":
      return forUser("T3 can't put files on a Windows machine yet.");
    case "denied policy":
      return forUser(
        "This thread may not use that machine. A thread that does a task can only use the machines the user gave the thread above it.",
      );
    case "denied workspace":
      return forAgent(
        "Nothing was changed on the machine. A symbolic link in there leads out of the folder or to nothing, or there is something else than files, folders and links. Replace it with a copy, or leave it out, and call again.",
      );
    case "denied storage":
      return forUser(
        "The user that T3 Code runs as on that machine can't write there, so nothing was changed.",
      );
    case "busy roots":
      return forAgent(
        "Nothing was changed. That folder holds files that compute_deploy did not put there, and T3 does not replace them. Use a folder that does not exist yet. If it has to be this one, tell the user to move it away first.",
      );
    case "busy workspace":
      return forAgent(
        "Files changed while T3 packed them. Stop what still writes there and call again.",
      );
    case "invalid_request roots":
      return forAgent(
        "Name the folder on the machine by its full path or from ~/, without symbolic links in it. T3 fills no folder for logins or settings such as .ssh, .config or .local, not ~/bin or Library/LaunchAgents, and none of its own.",
      );
    case "invalid_request workspace":
      return forAgent(
        "Nothing was changed on the machine. Its disk takes upper and lower case for the same, and two names in there differ only in that. Rename one and call again.",
      );
    case "snapshot_mismatch workspace":
      return forAgent(
        "Another deploy to that folder came in between, so nothing of this one was put there. Call again if it still should be.",
      );
    case "outcome_unknown roots":
      return forUser(
        "The files are not there. Someone filled that folder while T3 replaced it, and what it held before is now beside it, with .before- and the time in its name.",
      );
    case "snapshot_mismatch digest":
      return forAgent("The copy did not arrive whole, so nothing was changed. Call again.");
    case "invalid_request quota":
      return forAgent(
        "That is over 2 GB or 200,000 files. Deploy only what the machine needs to run it.",
      );
    case "no_capacity quota":
      return forUser("That machine's disk has no room for this, so nothing was changed there.");
    case "not_found link":
      return forAgent(
        "No machine of that name is linked here with full access. get_compute_binding lists those there are.",
      );
    case "not_found workspace":
      return forAgent("There is no such file or folder in the sandbox. Build it first.");
    case "unavailable link":
      return forUser(
        "That machine did not answer, so nothing was changed there. Trying once more is fine.",
      );
    case "unavailable storage":
      return forUser("The files could not be put there. Trying once more is fine.");
    case "outcome_unknown link":
      return forAgent(
        "No answer came back, so the files may be there. Call again with the same arguments: that puts the same files there again.",
      );
    default:
      return null;
  }
}

type Mode = Pick<ComputeAuthority, "runtimeMode" | "interactionMode" | "ownModes"> & {
  /** The call named a machine or a sandbox other than the thread's own. */
  readonly elsewhere?: boolean;
};

const MODES: Record<Mode["runtimeMode"], string | null> = {
  "approval-required": "in Supervised mode, where it can only read in a sandbox",
  "auto-accept-edits":
    "in Auto-accept edits mode, where it can read and change files in its sandbox but run nothing",
  auto: "in Auto mode, where it can do everything in its own sandbox but use nothing outside it",
  "full-access": null,
};

/** A narrow mode takes most rights away, and new ones from the thread's menu don't bring them back. */
function narrowed({ runtimeMode, interactionMode, ownModes, elsewhere }: Mode) {
  const plan = interactionMode === "plan";
  if (!plan && runtimeMode === "auto" && !elsewhere) return null;
  const now = plan ? "in plan mode, where it can only read in a sandbox" : MODES[runtimeMode];
  if (!now) return null;
  const change = plan ? "turn plan mode off" : "switch it to Full access";
  return `This thread is ${now}. ${ownModes ? `The user can ${change} beside the message box.` : "It has that mode from the thread that started it."}`;
}

const NO_SWITCH: Record<string, string> = {
  switch_to_machine: "This thread already works on a machine.",
  switch_to_sandbox: "This thread already works in a sandbox. Go on here.",
};

function explainStop({ code, reason, operationId }: Refused) {
  switch (`${code} ${reason}`) {
    case "busy workspace":
      return forAgent(
        "This thread works in that sandbox itself, and a stop would cut it off, so nothing was stopped. T3 saves the work and stops the sandbox by itself some time after the work there is over. Tell the user so if they asked for the stop.",
      );
    case "busy job":
      return forAgent(
        `This thread's own job${operationId ? ` ${operationId}` : ""} still runs there, so nothing was stopped. Wait for it, or end it with compute_cancel. Then call again.`,
      );
    default:
      return null;
  }
}

function message(tool: string, failure: Refused, mode?: Mode, inSandbox = false) {
  const noSwitch = failure.reason === "workspace" && NO_SWITCH[tool];
  if (noSwitch && failure.code === "invalid_request") return noSwitch;
  const byMode =
    mode && failure.code === "denied" && failure.reason === "grant" ? narrowed(mode) : null;
  const own =
    tool === "compute_deploy"
      ? explainDeploy(failure)
      : tool === "request_machine_access"
        ? explainAsk(failure)
        : tool === "stop_compute"
          ? explainStop(failure)
          : null;
  const { what, stop } = byMode ? forUser(byMode) : (own ?? explain(failure));
  // An offload can go again under its request id. Other commands only get the old refusal back.
  if (tool === "offload_compute" && failure.code === "busy" && failure.reason === "job")
    return `${what} Then call again with the same clientRequestId and the same input.`;
  if (!stop) return what;
  if (outside.has(tool)) return `${what} ${inSandbox ? STAYS_IN_IT : STAYS_HERE}`;
  return byMode
    ? `${what} Do what the mode allows, and tell the user what is left and why.`
    : `${what} Stop here and tell the user.`;
}

/** Why the command that was approved with a deploy did not run. */
export const notStarted = ({ code, reason }: Refused) =>
  code === "denied"
    ? "The files are there, but the command did not run: the user's permission has ended. If it still has to run, ask again with request_machine_access, then deploy with a new clientRequestId."
    : `The files are there, but that machine did not run the command (${code}${reason ? ` ${reason}` : ""}). To try again, deploy with a new clientRequestId.`;

/** For a call whose answer T3 lost on the way to the agent. */
export const CALL_LOST =
  "No answer came back from this call, so it may have run. If it had a clientRequestId, call again with the same one and the same input: that checks the first call and does nothing twice. Otherwise look at what it did before you call again.";

/** What an agent reads when its compute tool was refused: why, and what to do now. */
export const refusal = (tool: string, failure: Refused, mode?: Mode, inSandbox?: boolean) => ({
  code: failure.code,
  reason: failure.reason,
  operationId: failure.operationId,
  message: message(tool, failure, mode, inSandbox),
});

/**
 * Work that a linked machine's agent started gets no sandbox by the setting, and neither do its
 * tasks. `who` is the thread that reads it, or those it wants to start.
 */
export const linkRefusal = (
  { label }: Pick<OrchestrationV2LinkOrigin, "label">,
  machine: string,
  who: "this" | "new",
  state: Exclude<ComputeLinkState, "allowed">,
) => {
  const link = label.startsWith(LINK_CLIENT_NAME_PREFIX)
    ? label.slice(LINK_CLIENT_NAME_PREFIX.length)
    : label;
  const from = state === "ended" ? `${link} over a link that has ended` : link;
  const why =
    who === "this"
      ? `This thread was started from ${from}, so it can't use the sandboxes on ${machine}.`
      : `Threads started from ${from} can't use the sandboxes on ${machine}.`;
  // Allowing the machine helps only threads that come over the link it has now.
  const allow =
    state === "ended"
      ? ""
      : ` An administrator can allow all threads from ${link} under "Used by" in Settings, Compute on ${machine}.`;
  return `${why} A thread started on ${machine} can.${allow} The user can also give a single thread access with Sandbox… in its menu.`;
};

const BY_ITSELF =
  "T3 gives a sandbox more time by itself while an agent works or a command runs in it (a service alone doesn't count)";
const runsOnIf = (what: string) =>
  `${BY_ITSELF}, so this one runs on if the user ${what} in Settings, Compute, before it ends.`;
const LATER_COMMANDS =
  "A command that already runs still stops at the old end. One started after the change can run longer.";

/** For a sandbox that `machine` lends, whose limits count there. Its commands aren't held to an end. */
function noMoreTimeThere(reason: ComputeStartProblem["reason"], machine: string) {
  const runsOn = (what: string) =>
    `${BY_ITSELF}, so this one runs on if the user ${what} before it ends.`;
  const settings = `in Settings, Compute on ${machine}`;
  const lent = `${machine} lends this sandbox and pays for it, so only the limits there count.`;
  switch (reason) {
    case "spending_cap":
      return `${lent} Its spending limit has no room for more time. ${runsOn(`raises it ${settings}`)}`;
    case "limits_ended":
      return `${lent} Its spending limits end then. ${runsOn(`sets a later last day ${settings}`)}`;
    case "time_limit":
      return `${lent} It reaches the longest time a sandbox may run there. ${runsOn(`raises Longest run ${settings}`)}`;
    case "signed_out":
      return `${machine} lends this sandbox, and T3 there is signed out at its provider. ${runsOn(`signs in there again ${settings}`)}`;
    case "not_allowed":
      return `${machine} lent this sandbox, and no longer lets this machine use its providers. ${runsOn(`allows this machine again under "Used by" ${settings}`)}`;
    case "machine_version":
      return `${machine} lends this sandbox, and T3 Code there is too old to give it more time. ${runsOn(`updates T3 Code on ${machine}`)}`;
    default:
      return `Raising a limit in Settings, Compute, doesn't help: it reaches 7 days, the most for any sandbox, or ${machine}, which lends it, didn't answer, or its provider refused more time. ${BY_ITSELF}, and asks again.`;
  }
}

function noMoreTime({ reason, machine }: ComputeStartProblem) {
  if (machine !== undefined) return noMoreTimeThere(reason, machine);
  switch (reason) {
    case "spending_cap":
      return `The user's spending limit has no room for more time. ${runsOnIf("raises it")}`;
    case "limits_ended":
      return `The user's spending limits end then. ${runsOnIf("sets a later last day")} ${LATER_COMMANDS}`;
    case "time_limit":
      return `It reaches the longest time the user lets a sandbox run. ${runsOnIf("raises Longest run")} ${LATER_COMMANDS}`;
    case "signed_out":
      return `T3 is signed out at its provider. ${runsOnIf("signs in there again")}`;
    default:
      return `Raising a limit in Settings, Compute, doesn't help: it reaches 7 days, the most for any sandbox, or its provider refused more time, or the access the user gave ends then. ${BY_ITSELF}, and asks a provider that refused again.`;
  }
}

export const otherPullRequest = (branches: ReadonlyArray<string>) =>
  [
    branches.length
      ? `A thread in a sandbox only reaches the pull requests of its own branches: ${branches.join(", ")}. Leave out number and repository to use the first one's.`
      : "A thread in a sandbox only reaches the pull request of its own branch, and this one has none yet.",
    "Any other needs `gh` on the user's machine. If you have switch_to_machine, call it now, without asking first, and go on there. Only if the user told you to stay off the machine, ask them.",
  ].join(" ");

/**
 * A thread's sandbox as its agent reads it: with words for what keeps it from running longer, and
 * with one end, when T3 stops its commands. The provider's own is a little later.
 */
export const statusForAgent = (status: ComputeBindingStatus) => {
  const { binding, expiresAtMs, cannotExtend, holds } = status;
  return {
    ...status,
    ...(cannotExtend && {
      cannotExtend: { ...cannotExtend, message: noMoreTime(cannotExtend) },
    }),
    ...(binding &&
      expiresAtMs &&
      holds && {
        holds: holds.map((hold) =>
          sameTarget(hold.target, binding.target)
            ? { ...hold, expiresAtMs: Math.min(hold.expiresAtMs, expiresAtMs) }
            : hold,
        ),
      }),
  };
};

const ENDED: Record<NonNullable<ComputeBindingStatus["ended"]>["reason"], string> = {
  time: "reached its time limit and was stopped",
  idle: "was stopped because nothing ran in it",
  settled: "was stopped because its threads were settled",
  stopped: "was stopped by a person or an agent",
  gone: "has ended, and T3 can't tell why",
};

/** Whether an agent goes on by itself after its sandbox ended. After a person's Stop it doesn't. */
export const mayGoOn = ({ ended, continues }: ComputeBindingStatus) =>
  continues === true && ended !== undefined && ended.reason !== "stopped" && !ended.again;

/** What a thread says to itself when T3 takes it out of a sandbox that no longer answers. */
export const SILENT_NEXT =
  "This thread's sandbox stopped answering during the last turn. Go on with that turn's work where it was cut off, in the sandbox you have now.";

/** Why T3 leaves it to the user to go on, and asks the agent to stop. */
const LOST_AGAIN =
  "The one before it failed too, less than an hour earlier, so don't go on by yourself. T3 doesn't go on by itself.";

/**
 * What takes a thread out of a silent sandbox: T3, a task's next message, or what the agent had
 * asked for earlier in the turn.
 */
/** Whose message makes a thread go on. For an hour after a second lost sandbox, only a person's. */
const goesOnOnce = (own: boolean, again = false) =>
  own
    ? "Once the user writes again, this thread goes on"
    : again
      ? "Once the user writes to this task, or anyone after an hour, it goes on"
      : "The next message to you goes on";
const stopHere = (own: boolean) =>
  own
    ? "Stop here and tell the user."
    : "Stop here and tell the thread or user that gave you this task what is left to do.";

type GoesOn = "itself" | "task" | "asked";
const ASKED =
  "What you asked for earlier in this turn still happens when it ends. End it now, without further work.";

/**
 * After a call that found the sandbox silent, before it is clear whether that answers again.
 * Without `goesOn` it is the second in a row. `own` is one of the user's own threads.
 */
export const silentRefusal = (cutOff: boolean, own: boolean, goesOn?: GoesOn) => ({
  code: "unavailable",
  reason: "channel",
  message: `This thread's sandbox doesn't answer. What ran in it may still run there. ${
    cutOff
      ? "This call was cut off. Its command may have run and changed files."
      : "This call did nothing."
  } Calling again won't help. ${
    goesOn === "asked"
      ? ASKED
      : goesOn === "itself"
        ? "T3 goes on by itself as soon as this turn ends: there if the sandbox answers again, or else in another one with the files saved last. The user doesn't have to send anything for that. End your turn now with one sentence that says so."
        : goesOn === undefined
          ? `${LOST_AGAIN} ${goesOnOnce(own, true)}: there if the sandbox answers again, or else in another one with the files saved last. ${stopHere(own)}`
          : "This task goes on with its next message: there if the sandbox answers again, or else in another one with the files saved last. End your turn now. Say in your answer that the sandbox doesn't answer, what is done and what is left."
  }`,
});

/** After a call that found the sandbox silent, once that answers again. */
export const answersAgain = ({ code, operationId }: Refused) => ({
  code,
  reason: "channel" as const,
  operationId,
  message:
    "The sandbox did not answer for a while. It does again now, and this thread goes on in it. This call may have run: check that first if it changes anything. If it did not, call again, with a new clientRequestId if the tool takes one.",
});

/**
 * For a call to a sandbox that has ended or was given up. One that was `cutOff` had already been
 * sent there. `own` is one of the user's own threads, which can go on by itself.
 */
export const stoppedRefusal = (
  status: ComputeBindingStatus,
  cutOff: boolean,
  own: boolean,
  goesOn?: GoesOn,
) => {
  const { ended, savedAtMs, changedSinceSave, continues, cannotContinue } = status;
  const silent = ended?.silentSinceMs !== undefined;
  const saved =
    savedAtMs === undefined
      ? "None of its files were saved."
      : changedSinceSave
        ? `Its files are saved as of ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. Anything changed after that ${silent ? "stayed there" : "is gone"}.`
        : "All of its files are saved.";
  // First, since an agent that reads it later tells the user that the command never ran.
  const started = cutOff
    ? "Your command may have run, in part or to its end, and changed files: tell the user so. This call was cut off. "
    : "";
  const what = silent
    ? "stopped answering, so T3 gave it up. What ran in it may still run there."
    : `${ENDED[ended?.reason ?? "gone"]}. Everything that ran in it ended too.`;
  const files =
    savedAtMs === undefined
      ? "the commits that were brought out of it, or else from where the thread began"
      : "what was saved";
  const wait = continues
    ? `${goesOnOnce(own, ended?.again)} in another sandbox with ${files}.`
    : cannotContinue
      ? `This thread can't get a new one yet: ${cannotStart(cannotContinue).message}`
      : "The user chooses where this thread goes on, with Sandbox… in its menu.";
  // T3 itself takes a thread out of a silent one, unless a person stopped the turn meanwhile.
  const waits = !own || !mayGoOn(status) || silent;
  const next = waits
    ? `Calling again won't help. ${ended?.again ? `${LOST_AGAIN} ` : ""}${wait} ${stopHere(own)}`
    : `Call switch_to_sandbox with what is left to do, then end your turn. You go on in another sandbox with ${files}.`;
  const end = {
    asked: ASKED,
    itself:
      "T3 goes on in another sandbox by itself as soon as this turn ends, and says then what is missing. The user doesn't have to send anything for that. End your turn now with one sentence that says so.",
    task: "This task goes on in another sandbox with its next message. End your turn now. Say in your answer that the sandbox stopped answering, what is done and what is left.",
  };
  return {
    code: "unavailable",
    reason: "generation",
    message: `${started}This thread's sandbox ${what} ${cutOff ? "" : "This call did nothing. "}${saved} ${goesOn ? `Calling again won't help. ${end[goesOn]}` : next}`,
  };
};
