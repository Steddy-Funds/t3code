import type { ComputeBindingStatus, ComputeFailure, ComputeResources } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ComputeAuthority } from "./ComputePorts.ts";
import { cannotStart } from "./Start.ts";

/** Refused calls here leave the thread outside a sandbox, where its other tools still work. */
export const outside: ReadonlySet<string> = new Set([
  "list_compute",
  "place_compute",
  "create_compute",
  "lease_compute",
  "bind_compute",
]);

export const NOT_A_SANDBOX =
  "a container, bwrap or a worktree you set up yourself is not a T3 sandbox";

type Refused = Pick<ComputeFailure, "code" | "reason" | "quota" | "operationId">;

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
        `${what} One of at most ${size(free)} still fits. If the work needs more, tell the user.`,
      )
    : forUser(
        `${what} The user can stop a sandbox or raise the quota in Settings, Connections, Sandboxes.`,
      );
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
            "Only a top-level thread with full access can get a machine. Do that part in such a thread, or tell the user.",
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
            "The user has set no price for this kind of sandbox, so T3 can't check it against their budget. They set it in Settings, Connections, Sandboxes.",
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
        case "merge":
          return forAgent(
            "Nothing was saved: a merge, rebase, cherry-pick or stash is unfinished, and Git still lists conflicts. It has to be committed or aborted first.",
          );
        case "submodule":
          return forAgent("Nothing was saved: T3 can't save a project with a changed submodule.");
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
          : reason === "roots"
            ? forAgent(
                "That folder holds another thread's files, and T3 does not replace them. To work on those files, bind with source kind `worker`. For files of its own, this thread needs another sandbox: see list_compute.",
              )
            : forAgent("Another change to the sandbox is under way. Try again in a moment.");
    case "not_found":
      if (reason === "link")
        return forAgent(
          "No machine of that name is linked here with full access. get_compute_binding lists those this thread can ask for.",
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

/** Two places take part in a delivery, so these say which one it was. */
function explainDeploy({ code, reason, operationId }: Refused) {
  switch (`${code} ${reason}`) {
    case "busy job":
      return forAgent(
        `Nothing was changed. The command of an earlier deploy still runs in that folder. Wait until it has ended, or end it with compute_cancel${operationId ? ` and jobId ${operationId}` : ""}. Then call again. If another thread started it, tell the user.`,
      );
    case "approval_required grant":
      return forAgent(
        "In this thread's mode the user has to allow each folder first, and nothing was changed. Call request_machine_access with this machine, the folder in `folders`, access `run` and `deploy`. If a program has to be started or restarted after each copy, name that command in `deploy`. Call compute_deploy again once the user has said yes.",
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

type Mode = Pick<ComputeAuthority, "runtimeMode" | "interactionMode" | "own">;

const MODES: Record<Mode["runtimeMode"], string | null> = {
  "approval-required": "in Supervised mode, where it can only read in a sandbox",
  "auto-accept-edits":
    "in Auto-accept edits mode, where it can read and change files in its sandbox but run nothing",
  auto: "in Auto mode, where it can read and change files in its sandbox but run nothing",
  "full-access": null,
};

/** A narrow mode takes most rights away, and new ones from the thread's menu don't bring them back. */
function narrowed({ runtimeMode, interactionMode, own }: Mode) {
  const plan = interactionMode === "plan";
  const now = plan ? "in plan mode, where it can only read in a sandbox" : MODES[runtimeMode];
  if (!now) return null;
  const change = plan ? "turn plan mode off" : "switch it to Full access";
  return `This thread is ${now}. ${own ? `The user can ${change} beside the message box.` : "It has that mode from the thread that started it."}`;
}

function message(tool: string, failure: Refused, mode?: Mode) {
  const byMode =
    mode && failure.code === "denied" && failure.reason === "grant" ? narrowed(mode) : null;
  const own =
    tool === "compute_deploy"
      ? explainDeploy(failure)
      : tool === "request_machine_access"
        ? explainAsk(failure)
        : null;
  const { what, stop } = byMode ? forUser(byMode) : (own ?? explain(failure));
  if (!stop) return what;
  if (outside.has(tool))
    return `${what} Stop here and tell the user. Do not do the work on this machine instead, unless they say so: ${NOT_A_SANDBOX}.`;
  return byMode
    ? `${what} Do what the mode allows, and tell the user what is left and why.`
    : `${what} Stop here and tell the user.`;
}

/** Why the command that was approved with a deploy did not run. */
export const notStarted = ({ code, reason }: Refused) =>
  code === "denied"
    ? "The files are there, but the command did not run: the user's permission has ended. If it still has to run, ask again with request_machine_access, then deploy with a new clientRequestId."
    : `The files are there, but that machine did not run the command (${code}${reason ? ` ${reason}` : ""}). To try again, deploy with a new clientRequestId.`;

/** What an agent reads when its compute tool was refused: why, and what to do now. */
export const refusal = (tool: string, failure: Refused, mode?: Mode) => ({
  code: failure.code,
  reason: failure.reason,
  operationId: failure.operationId,
  message: message(tool, failure, mode),
});

const ENDED: Record<NonNullable<ComputeBindingStatus["ended"]>["reason"], string> = {
  time: "reached its time limit and was stopped",
  idle: "was stopped because nothing ran in it",
  settled: "was stopped because its threads were settled",
  stopped: "was stopped by a person or an agent",
  gone: "has ended, and T3 can't tell why",
};

/** For a call to a sandbox that has ended. One that was `cutOff` had already been sent there. */
export const stoppedRefusal = (status: ComputeBindingStatus, cutOff: boolean) => {
  const { ended, savedAtMs, changedSinceSave, continues, cannotContinue } = status;
  const saved =
    savedAtMs === undefined
      ? "None of its files were saved."
      : changedSinceSave
        ? `Its files are saved as of ${DateTime.formatIso(DateTime.makeUnsafe(savedAtMs))}. Anything changed after that is gone.`
        : "All of its files are saved.";
  const call = cutOff
    ? "This call was cut off. Its command may have run until then and changed files."
    : "This call did nothing.";
  const next = continues
    ? "Once the user writes again, this thread goes on in a new sandbox with what was saved."
    : cannotContinue
      ? `This thread can't get a new one yet: ${cannotStart(cannotContinue).message}`
      : "The user chooses where this thread goes on, with Sandbox… in its menu.";
  return {
    code: "unavailable",
    reason: "generation",
    message: `This thread's sandbox ${ENDED[ended?.reason ?? "gone"]}. Everything that ran in it ended too. ${call} ${saved} Calling again won't help. ${next} Stop here and tell the user.`,
  };
};
