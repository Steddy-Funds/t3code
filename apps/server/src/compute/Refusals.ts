import type {
  ComputeBindingStatus,
  ComputeFailure,
  ComputeResources,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { LINK_CLIENT_NAME_PREFIX } from "../peer/PeerLinks.ts";
import type { ComputeAuthority } from "./ComputePorts.ts";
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
export const STAYS_HERE = `This thread still works on this machine. If you chose the sandbox yourself, go on here. If the user, their instructions or the project's setting wants this work in one, stop and tell the user what stood in the way: ${NOT_A_SANDBOX}.`;
const STAYS_IN_IT =
  "This thread still works in its own sandbox. Do there what needs no other, and tell the user what stood in the way of the rest.";

type Refused = Pick<
  ComputeFailure,
  "code" | "reason" | "quota" | "operationId" | "startsAgainAtMs"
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
                ? forUser(noStartsText(failure.startsAgainAtMs))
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

type Mode = Pick<ComputeAuthority, "runtimeMode" | "interactionMode" | "own"> & {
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
function narrowed({ runtimeMode, interactionMode, own, elsewhere }: Mode) {
  const plan = interactionMode === "plan";
  if (!plan && runtimeMode === "auto" && !elsewhere) return null;
  const now = plan ? "in plan mode, where it can only read in a sandbox" : MODES[runtimeMode];
  if (!now) return null;
  const change = plan ? "turn plan mode off" : "switch it to Full access";
  return `This thread is ${now}. ${own ? `The user can ${change} beside the message box.` : "It has that mode from the thread that started it."}`;
}

const NO_SWITCH: Record<string, string> = {
  switch_to_machine: "This thread already works on a machine.",
  switch_to_sandbox: "This thread already works in a sandbox. Go on here.",
};

function message(tool: string, failure: Refused, mode?: Mode, inSandbox = false) {
  const noSwitch = failure.reason === "workspace" && NO_SWITCH[tool];
  if (noSwitch && failure.code === "invalid_request") return noSwitch;
  const byMode =
    mode && failure.code === "denied" && failure.reason === "grant" ? narrowed(mode) : null;
  const { what, stop } = byMode ? forUser(byMode) : explain(failure);
  // An offload can go again under its request id. Other commands only get the old refusal back.
  if (tool === "offload_compute" && failure.code === "busy" && failure.reason === "job")
    return `${what} Then call again with the same clientRequestId and the same input.`;
  if (!stop) return what;
  if (outside.has(tool)) return `${what} ${inSandbox ? STAYS_IN_IT : STAYS_HERE}`;
  return byMode
    ? `${what} Do what the mode allows, and tell the user what is left and why.`
    : `${what} Stop here and tell the user.`;
}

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
) => {
  const link = label.startsWith(LINK_CLIENT_NAME_PREFIX)
    ? label.slice(LINK_CLIENT_NAME_PREFIX.length)
    : label;
  const why =
    who === "this"
      ? `This thread was started from ${link}, so it can't use the sandboxes on ${machine}.`
      : `Threads started from ${link} can't use the sandboxes on ${machine}.`;
  return `${why} A thread started on ${machine} can. The user can also give a single thread access with Sandbox… in its menu.`;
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

/**
 * For a call to a sandbox that has ended. One that was `cutOff` had already been sent there. `own`
 * is one of the user's own threads, which goes on by itself.
 */
export const stoppedRefusal = (status: ComputeBindingStatus, cutOff: boolean, own: boolean) => {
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
  const files =
    savedAtMs === undefined
      ? "the commits that were brought out of it, or else from where the thread began"
      : "what was saved";
  const wait = continues
    ? `Once the user writes again, this thread goes on in a new sandbox with ${files}.`
    : cannotContinue
      ? `This thread can't get a new one yet: ${cannotStart(cannotContinue).message}`
      : "The user chooses where this thread goes on, with Sandbox… in its menu.";
  const next = !mayGoOn(status)
    ? `Calling again won't help. ${ended?.again ? "The one before it ended the same way less than an hour ago, so don't go on by yourself. " : ""}${wait} Stop here and tell the user.`
    : own
      ? `Call switch_to_sandbox with what is left to do, then end your turn. You go on in another sandbox with ${files}.`
      : `Calling again won't help. Stop here and tell the thread or user that gave you this task what is left to do. The next message to you goes on in another sandbox with ${files}.`;
  return {
    code: "unavailable",
    reason: "generation",
    message: `This thread's sandbox ${ENDED[ended?.reason ?? "gone"]}. Everything that ran in it ended too. ${call} ${saved} ${next}`,
  };
};
