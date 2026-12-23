import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeBindingStatus,
  type ComputeInventory,
  type ComputeLeftOut,
  type ComputeResources,
  type ComputeSandboxes,
  type ComputeSandboxStart,
  type ComputeStartChoice,
  type ComputeStartPlace,
  type ComputeStartProblem,
  type ComputeSwitchProblem,
  type ComputeThreadStart,
  holdsSandboxSize,
  type NewThreadPlace,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  SANDBOX_SIZES,
  type ServerSettings,
  type WorktreeSetupSnapshot,
  type WorktreeSetupStageId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type M, msg, part, plural } from "gt-i18n";

import { worktreeSetupStageLabel } from "../contractLabels.ts";
import {
  computeExtraStartLabel,
  computeGiB,
  computeLeftOutNames,
  computeNoStartsLabel,
  computeProviderName,
  computeSandboxItems,
  computeStartPriceLabel,
  computeTimeLabel,
  type ComputeSandboxItem,
  computeUsedByLabel,
  formatMicros,
  LOST_AGAIN,
} from "./compute.ts";
import { computeSizeLabel as productSizeLabel } from "./computeProviders.ts";

/**
 * Where a new thread runs: the choice made for it, else the server's default. A worktree that was
 * picked for it is on the machine. With a provider picked it starts there or not at all, so the
 * server is asked for that also where it can't, and says why.
 */
export const computePlace = (
  start: ComputeThreadStart,
  chosen: ComputeStartPlace | undefined,
  worktreePicked: boolean,
  providerPicked = false,
): ComputeStartPlace =>
  providerPicked && !worktreePicked
    ? "sandbox"
    : start.problem !== undefined || worktreePicked
      ? "machine"
      : (chosen ?? start.default);

/** Why a thread that would start in a sandbox doesn't; undefined when it does. */
export const computePlaceBlocked = (
  start: ComputeThreadStart,
  chosen: ComputeStartPlace | undefined,
  worktreePicked: boolean,
) => ((chosen ?? start.default) === "sandbox" && !worktreePicked ? start.problem : undefined);

/**
 * Where the threads of a scheduled task run, or undefined where there is no choice to show. A
 * sandbox stays chosen while it can't start: that can change before the next run.
 */
export const scheduledTaskPlace = (
  start: ComputeThreadStart | null,
  chosen: ComputeStartPlace | undefined,
  checkoutPicked: boolean,
): ComputeStartPlace | undefined =>
  chosen === "sandbox"
    ? chosen
    : start === null
      ? undefined
      : (chosen ?? computePlace(start, undefined, checkoutPicked));

/** Where a thread starts: T3 picks a running sandbox with room, or makes one. */
export const computeSandboxLabel = (resolve: M) => resolve(msg("Sandbox"));

/** The providers a new sandbox can be made at, where there is more than one to pick from. */
export const computeStartChoices = ({ choices = [], problem }: ComputeThreadStart) =>
  problem === undefined && choices.length > 1 ? choices : [];

export const computeSandboxAtLabel = ({ name }: ComputeStartChoice, resolve: M) =>
  resolve(msg({ context: "a sandbox at this provider" })`Sandbox · ${{ provider: name }}`);

/** The most a new sandbox costs in its first hours, or null where it is free. */
export function computeMostCost(
  {
    maxCostMicros,
    ttlSeconds,
    runsOn,
  }: Pick<ComputeStartChoice, "maxCostMicros" | "ttlSeconds" | "runsOn">,
  resolve: M,
): string | null {
  if (maxCostMicros === 0) return null;
  const price = formatMicros(maxCostMicros);
  // Limits that end soon leave a few seconds less than the time they say.
  const minutes = Math.round(ttlSeconds / 60);
  const hours = Math.floor(minutes / 60);
  if (runsOn)
    return resolve(
      msg`Up to ${{ price }} for the first ${plural(
        { count: hours },
        { one: "hour", other: part`${{ count: hours }} hours` },
      )}, more while in use`,
    );
  return minutes % 60 > 0
    ? hours === 0
      ? resolve(
          msg`Up to ${{ price }} for ${plural(
            { count: minutes },
            { one: part`${{ count: minutes }} minute`, other: part`${{ count: minutes }} minutes` },
          )}`,
        )
      : resolve(msg`Up to ${{ price }} for ${{ hours }} h ${{ minutes: minutes % 60 }} min`)
    : resolve(
        msg`Up to ${{ price }} for ${plural(
          { count: hours },
          { one: part`${{ count: hours }} hour`, other: part`${{ count: hours }} hours` },
        )}`,
      );
}

/** How large a new sandbox is and the most it costs, as far as either is known. */
export const computeChoiceFacts = (choice: ComputeStartChoice, resolve: M) =>
  [
    choice.size && productSizeLabel(choice, resolve),
    computeMostCost(choice, resolve),
    choice.maxStartMicros && computeStartPriceLabel(choice.maxStartMicros, resolve),
  ]
    .filter(Boolean)
    .join(" · ");

export const computeChoiceLabel = (choice: ComputeStartChoice, resolve: M) =>
  [choice.name, computeChoiceFacts(choice, resolve)].filter(Boolean).join(" · ");

/** Where the next message makes a new sandbox, once that costs money or there was a choice. */
export const computeNextLabel = (
  { continues, next, pickedAdapterId, otherChoices }: ComputeBindingStatus,
  resolve: M,
): string | null =>
  continues && next && (next.maxCostMicros > 0 || pickedAdapterId || otherChoices?.length)
    ? resolve(msg`Next sandbox: ${{ sandbox: computeChoiceLabel(next, resolve) }}`)
    : null;

/** A day the spending limits still cover, though they end at midnight after it. */
const lastDay = (endsAtMs: number) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(endsAtMs - 1);

export function runtimeModeName(mode: RuntimeMode, resolve: M): string {
  switch (mode) {
    case "approval-required":
      return resolve(msg({ context: "permission mode, agent asks before acting" })`Supervised`);
    case "auto-accept-edits":
      return resolve(msg("Auto-accept edits"));
    case "auto":
      return resolve(msg({ context: "permission mode, provider approves routine actions" })`Auto`);
    case "full-access":
      return resolve(msg("Full access"));
  }
}

/** The short reason beside "Sandbox" where it can't be picked. */
export function computePlaceReason(
  problem: ComputeStartProblem,
  runtimeMode: RuntimeMode,
  resolve: M,
): string {
  switch (problem.reason) {
    case "agent":
      return resolve(msg("Only Codex and Claude"));
    case "agent_version":
      return problem.minimumVersion === undefined
        ? resolve(msg("Needs a newer Codex"))
        : resolve(
            msg`Needs ${{ agent: problem.agentName ?? "Codex" }} ${{ version: problem.minimumVersion }} or later`,
          );
    case "agent_login":
      return resolve(msg("Needs an API key or a token"));
    case "access_mode":
      return resolve(msg`Not in ${{ mode: runtimeModeName(runtimeMode, resolve) }}`);
    case "interaction_mode":
      return resolve(msg("Not in Plan mode"));
    case "no_repository":
      return resolve(msg("Needs a Git repository"));
    case "no_commit":
      return resolve(msg("Needs a first commit"));
    case "submodules":
      return resolve(msg("Not with Git submodules"));
    case "repositories":
      return resolve(msg("Not with several repositories"));
    case "subfolder":
      return resolve(msg("Only a repository’s top folder"));
    case "emptying":
      return resolve(msg("The provider is being emptied"));
    case "host_version":
      return resolve(msg("The sandbox’s machine needs a newer T3 Code"));
    case "provider_off":
      return resolve(msg("The picked provider is switched off or removed"));
    case "provider_asks":
      return resolve(msg("The picked provider creates none without asking"));
    case "limits_ended":
      return problem.limitsEndAtMs === undefined
        ? resolve(msg("Spending limits ended"))
        : resolve(msg`Spending limits ended ${{ day: lastDay(problem.limitsEndAtMs) }}`);
    case "no_starts":
      return computeNoStartsLabel(null, problem.startsAgainAtMs, resolve);
    default:
      return resolve(msg("Not available for this thread"));
  }
}

/** Beside the sandbox among the places of a new thread: why it can't have one, or the default. */
export function computePlaceNote(
  { default: place, setBy, problem }: ComputeThreadStart,
  runtimeMode: RuntimeMode,
  resolve: M,
) {
  if (problem) return computePlaceReason(problem, runtimeMode, resolve);
  const sandbox = place === "sandbox";
  switch (setBy) {
    case "project":
      return resolve(
        sandbox ? msg("Default for this project") : msg("This project starts on the machine"),
      );
    case "projects":
      return resolve(
        sandbox ? msg("Default for all projects") : msg("All projects start on the machine"),
      );
    default:
      return resolve(
        sandbox ? msg("Default on this server") : msg("This server starts threads on the machine"),
      );
  }
}

export const NEW_THREAD_PLACE_TITLE = msg("Start new threads");
export const NEW_THREAD_PLACE_NOTE = msg(
  "Sandboxes need Create without asking in Settings → Compute. You can pick another place for each thread in the message box.",
);
export const newThreadPlaceChoices = (
  resolve: M,
): ReadonlyArray<{ readonly value: NewThreadPlace; readonly title: string }> => [
  { value: "server", title: resolve(msg("Server default")) },
  { value: "sandbox", title: resolve(msg("In a sandbox")) },
  { value: "machine", title: resolve(msg("On the machine")) },
];

/** Said before sending, where a sandbox is the default and this thread can't have one. */
export const computePlaceBlockedLabel = (
  problem: ComputeStartProblem,
  runtimeMode: RuntimeMode,
  resolve: M,
) => `${resolve(msg("No sandbox"))} · ${computePlaceReason(problem, runtimeMode, resolve)}`;

/**
 * The CPU and memory a sandbox was made with, which is what counts against the limits. It measures
 * a little less itself.
 */
export function computeSizeLabel({ holds, target }: ComputeSandboxItem, resolve: M) {
  const size = holds?.find(({ kind }) => kind === "exclusive")?.resources ?? target.sample?.total;
  return size === undefined
    ? null
    : resolve(
        msg`${{ cpu: Number((size.cpuMillicores / 1000).toFixed(1)) }} CPU · ${{ memory: computeGiB(size.memoryBytes) }} GB`,
      );
}

const providerName = ({ provider, adapterName }: ComputeSandboxStart, resolve: M) =>
  provider === undefined
    ? (adapterName ?? resolve(msg("The sandbox provider")))
    : computeProviderName(provider, resolve, adapterName);

/** The stages a sandbox reuses from a worktree's setup, named for what they do here. */
export function sandboxStageLabel(
  id: WorktreeSetupStageId,
  { baseRef, sandbox }: Pick<WorktreeSetupSnapshot, "baseRef" | "sandbox">,
  resolve: M,
): string {
  switch (id) {
    case "fetch":
      if (sandbox?.silentAgain)
        return `${resolve(msg("The sandbox doesn’t answer"))} · ${resolve(LOST_AGAIN)}`;
      return sandbox?.silent
        ? resolve(
            msg("The sandbox doesn’t answer · T3 Code goes on in another one if it stays silent"),
          )
        : resolve(msg("Create sandbox"));
    case "checkout":
      if (sandbox?.continues) return resolve(msg("Restore files"));
      return baseRef === null
        ? resolve(msg("Copy the project"))
        : resolve(msg`Copy ${{ branch: baseRef }}`);
    default:
      return worktreeSetupStageLabel(id, resolve);
  }
}

/** What stands beside a stage: the provider, or the commit that is copied. */
export function sandboxStageDetail(
  id: WorktreeSetupStageId,
  sandbox: ComputeSandboxStart,
  resolve: M,
): string | null {
  if (id === "fetch" && sandbox.provider !== undefined) {
    const provider = providerName(sandbox, resolve);
    return sandbox.downloadsImage
      ? resolve(msg`${{ provider }} · likely downloading a new image`)
      : provider;
  }
  return id === "checkout" ? (sandbox.commit?.slice(0, 8) ?? null) : null;
}

/** `formatTime` writes a time in the reader's format. */
export function sandboxReadyLabel(
  start: ComputeSandboxStart,
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  const ready = readyLabel(start, formatTime, resolve);
  if (start.stillRuns === undefined) return ready;
  const old =
    start.stillRuns === 0
      ? resolve(msg("the old one stopped answering and may have newer files"))
      : resolve(
          msg`the old one stopped answering and may have newer files and ${plural(
            { count: start.stillRuns },
            {
              one: part`${{ count: start.stillRuns }} running command`,
              other: part`${{ count: start.stillRuns }} running commands`,
            },
          )}`,
        );
  return `${ready} · ${old}`;
}

function readyLabel(
  { restoredAtMs, startedFrom, silent }: ComputeSandboxStart,
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  if (restoredAtMs !== undefined)
    return resolve(msg`New sandbox ready · files of ${{ time: formatTime(restoredAtMs) }}`);
  switch (startedFrom) {
    case "branch":
      return silent
        ? resolve(msg("New sandbox ready · with the last commits"))
        : resolve(msg("New sandbox ready · unsaved work is gone"));
    case "start":
      if (silent) return resolve(msg("New sandbox ready · without the old one’s work"));
      return resolve(msg("New sandbox ready · the old one’s work is gone"));
    default:
      return resolve(msg("Sandbox ready"));
  }
}

export interface SandboxStartCopy {
  readonly title: string;
  readonly line: string | null;
  /** What to run on the machine. */
  readonly command: string | null;
  /** Where an administrator can put it right. Nobody else can. */
  readonly fix: "limits" | "settings" | null;
  readonly canRetry: boolean;
}

/** What the card of a sandbox start says while it runs, or when there is no sandbox. */
export function sandboxStartCopy(
  {
    phase,
    baseRef,
    error,
    sandbox,
  }: Pick<WorktreeSetupSnapshot, "phase" | "baseRef" | "error"> & {
    readonly sandbox: ComputeSandboxStart;
  },
  {
    machine,
    agent,
    runtimeMode,
  }: { readonly machine: string; readonly agent: string; readonly runtimeMode: RuntimeMode },
  resolve: M,
): SandboxStartCopy {
  const copy = (title: string, rest: Partial<SandboxStartCopy> = {}): SandboxStartCopy => ({
    title,
    line: null,
    command: null,
    fix: null,
    canRetry: true,
    ...rest,
  });
  if (phase === "running") return copy(resolve(msg("Starting in a sandbox")));
  if (phase === "cancelled") return copy(resolve(msg("Sandbox cancelled")));
  const { problem } = sandbox;
  const provider = providerName(sandbox, resolve);
  if (problem === undefined || problem.reason === "other")
    return copy(resolve(msg("The sandbox wasn’t created")), { line: error });
  // A linked machine's providers and limits are there, where nobody gets from here.
  const isLent = sandbox.provider === COMPUTE_MACHINE;
  const host = isLent ? provider : machine;
  const limits = isLent
    ? { fix: null, line: computeAdministratorLabel(host, resolve) }
    : { fix: "limits" as const };
  switch (problem.reason) {
    case "no_room": {
      const { quota } = problem;
      const diskOnly =
        quota !== undefined &&
        quota.inUse.cpuMillicores + quota.asked.cpuMillicores <= quota.limit.cpuMillicores &&
        quota.inUse.memoryBytes + quota.asked.memoryBytes <= quota.limit.memoryBytes;
      return copy(resolve(msg("No room for another sandbox")), {
        ...limits,
        ...(quota && {
          line: diskOnly
            ? resolve(
                msg`${{ machine: host }} allows ${{ disk: computeGiB(quota.limit.diskBytes) }} GB of disk for all sandboxes together.`,
              )
            : resolve(
                msg`${{ machine: host }} allows ${{ cpu: quota.limit.cpuMillicores / 1000 }} CPU and ${{ memory: computeGiB(quota.limit.memoryBytes) }} GB for all sandboxes together.`,
              ),
        }),
      });
    }
    case "size":
      return copy(resolve(msg("This project’s sandbox size doesn’t fit")), {
        fix: "limits",
        line: resolve(
          msg(
            "It is larger than the limits or any provider allow. Choose a smaller size in the project’s settings, or raise the limits.",
          ),
        ),
      });
    case "no_docker":
      return copy(resolve(msg("No provider here can run Docker in a sandbox")), {
        fix: "settings",
        line: resolve(
          msg(
            "Turn off Docker in sandboxes in the project’s settings, or update T3 Code on the machine that runs the sandboxes.",
          ),
        ),
      });
    case "spending_cap": {
      const { spend, limitsEndAtMs } = problem;
      return copy(resolve(msg("Spending limit reached")), {
        ...limits,
        ...(spend &&
          limitsEndAtMs !== undefined && {
            line: resolve(
              msg`${{ used: formatMicros(spend.usedMicros) }} of ${{ limit: formatMicros(spend.limitMicros) }} is spent or reserved until ${{ day: lastDay(limitsEndAtMs) }}.`,
            ),
          }),
      });
    }
    case "limits_ended":
      return copy(resolve(msg("Spending limits ended")), {
        ...limits,
        ...(problem.limitsEndAtMs !== undefined && {
          line: resolve(msg`They ended on ${{ day: lastDay(problem.limitsEndAtMs) }}.`),
        }),
      });
    case "emptying":
      return copy(resolve(msg`${{ provider }} is being emptied`), {
        fix: "settings",
        line: resolve(msg("It takes no new sandboxes.")),
      });
    case "provider_off":
      return copy(
        resolve(msg`${{ provider: problem.adapterName ?? provider }} is switched off or removed`),
        {
          fix: "settings",
          line: resolve(msg("This thread’s sandboxes are made there until you pick another.")),
        },
      );
    case "provider_asks":
      return copy(
        resolve(
          msg`${{ provider: problem.adapterName ?? provider }} no longer creates sandboxes without asking`,
        ),
        {
          fix: "settings",
          line: resolve(msg("This thread’s sandboxes are made there until you pick another.")),
        },
      );
    case "signed_out":
      if (isLent)
        return copy(resolve(msg`A provider on ${{ machine: host }} is signed out`), {
          line: resolve(msg("Sign in to it there, in Settings → Compute.")),
        });
      return copy(resolve(msg`${{ provider }} is signed out`), {
        fix: "settings",
        line: resolve(msg`Sign in to ${{ provider }} on ${{ machine }}.`),
      });
    case "no_starts": {
      const { startsAgainAtMs, startsKept, extraStart } = problem;
      if (extraStart)
        return copy(computeNoStartsLabel(provider, startsAgainAtMs, resolve), {
          fix: extraStart.limit?.kind === "spending" ? "limits" : "settings",
          line: computeExtraStartLabel(extraStart, resolve),
        });
      if (!startsKept) return copy(computeNoStartsLabel(provider, startsAgainAtMs, resolve));
      const title = resolve(msg`${{ provider }}’s last starts today are kept for your own threads`);
      if (!isLent)
        return copy(title, {
          fix: "settings",
          line:
            startsAgainAtMs === undefined
              ? resolve(
                  msg`${{ provider }} doesn’t say when there are more. Tasks and schedules can start sooner if extra starts there can be paid for.`,
                )
              : resolve(
                  msg`Tasks and schedules can start again by ${{ time: computeTimeLabel(startsAgainAtMs) }}, or sooner if extra starts there can be paid for.`,
                ),
        });
      return copy(title, {
        line:
          startsAgainAtMs === undefined
            ? resolve(msg`${{ provider }} doesn’t say when there are more.`)
            : resolve(
                msg`Tasks and schedules can start again by ${{ time: computeTimeLabel(startsAgainAtMs) }}.`,
              ),
      });
    }
    case "not_running":
      return copy(
        isLent
          ? resolve(msg`A provider on ${{ machine: host }} isn’t running`)
          : resolve(msg`${{ provider }} isn’t running`),
        { line: resolve(msg`Start it on ${{ machine: host }}.`) },
      );
    case "no_answer":
      if (sandbox.silentAgain)
        return copy(resolve(msg("This sandbox stopped answering")), {
          line: resolve(LOST_AGAIN),
        });
      return sandbox.targetName === undefined
        ? copy(resolve(msg`${{ provider }} didn’t answer`))
        : copy(resolve(msg("The new sandbox didn’t answer")), {
            line: resolve(msg("It was stopped. Try again to get another one.")),
          });
    case "needs_setting":
      return copy(
        isLent
          ? resolve(msg`A provider on ${{ machine: host }} needs a setting`)
          : resolve(msg`${{ provider }} needs a setting`),
        {
          line: resolve(msg`Run this on ${{ machine: host }}:`),
          command: problem.command ?? null,
        },
      );
    case "not_allowed":
      return copy(resolve(msg`${{ provider }} doesn’t lend to ${{ machine }} yet`), {
        fix: "settings",
        line: resolve(msg`Allow ${{ machine }} there, in Settings → Compute.`),
      });
    case "not_lent":
      return copy(resolve(msg`${{ provider }} lends nothing right now`), {
        line: resolve(msg("None there has Create without asking on.")),
      });
    case "copy":
      return copy(
        sandbox.continues
          ? resolve(msg("Couldn’t restore the files"))
          : baseRef === null
            ? resolve(msg("Couldn’t copy the project"))
            : resolve(msg`Couldn’t copy ${{ branch: baseRef }}`),
        { line: error },
      );
    case "agent":
      return copy(resolve(msg`${{ agent }} can’t run in a sandbox`), {
        line: resolve(msg("Only Codex and Claude can.")),
        canRetry: false,
      });
    case "agent_login":
      return copy(resolve(msg`${{ agent }} can’t run in a sandbox`), {
        line: resolve(
          msg("Its sign-in can’t go into a sandbox. Add an API key or a token to it in Settings."),
        ),
      });
    case "subfolder":
      return copy(resolve(msg("The sandbox wasn’t created")), {
        line: resolve(msg("Only a repository’s top folder can go into a sandbox yet.")),
      });
    default:
      return copy(resolve(msg("The sandbox wasn’t created")), {
        line: computePlaceReason(problem, runtimeMode, resolve),
      });
  }
}

/** Why there can be no new sandbox now, beside other places to run something. */
export function computeNewSandboxProblem(
  problem: ComputeStartProblem,
  { machine, runtimeMode }: { readonly machine: string; readonly runtimeMode: RuntimeMode },
  resolve: M,
): string {
  switch (problem.reason) {
    case "no_room":
    case "spending_cap":
    case "signed_out":
    case "not_running":
    case "no_answer":
    case "needs_setting": {
      const { title, line, command } = sandboxStartCopy(
        { phase: "failed", baseRef: null, error: null, sandbox: { problem } },
        { machine, agent: "", runtimeMode },
        resolve,
      );
      return `${title}. ${[line, command].filter((part) => part !== null).join(" ")}`.trim();
    }
    default:
      return computePlaceReason(problem, runtimeMode, resolve);
  }
}

export interface ComputeMoveNote {
  readonly kind: "moving" | "failed" | "moved";
  readonly title: string;
  readonly detail: string;
}

/**
 * How far a thread's move to another sandbox is, why it failed, or that it was moved. Null while the
 * sandbox isn't ready: `computeConnectionNote` says what happened to it.
 */
export function computeMoveNote(
  {
    binding,
    connection = "ready",
    move,
    continued,
    leftOut,
  }: Pick<ComputeBindingStatus, "binding" | "connection" | "move" | "continued" | "leftOut">,
  machine: string,
  resolve: M,
): ComputeMoveNote | null {
  if (binding === null || (binding.state !== "replacing" && connection !== "ready")) return null;
  if (move === undefined)
    return continued?.planned
      ? {
          kind: "moved",
          title: resolve(msg("Moved to another sandbox")),
          detail: continued.leftOut
            ? resolve(
                msg`Its files came along, except ${{ files: computeLeftOutNames(continued.leftOut, resolve) }}. Commands and terminals in the old one ended.`,
              )
            : resolve(msg("Its files came along. Commands and terminals in the old one ended.")),
        }
      : null;
  if (move.problem !== undefined)
    return {
      kind: "failed",
      title: resolve(msg("The thread wasn’t moved")),
      detail: moveProblem(move.problem, move.unsaved, leftOut, machine, resolve),
    };
  const moving = (detail: string): ComputeMoveNote => ({
    kind: "moving",
    title: resolve(msg("Moving to another sandbox")),
    detail,
  });
  switch (move.stage) {
    case "waiting":
      return moving(resolve(msg("It saves the files once no turn is running.")));
    case "creating":
      return moving(resolve(msg("Creating the new sandbox.")));
    case "copying":
      return moving(resolve(msg("Copying the files.")));
  }
}

function moveProblem(
  problem: ComputeStartProblem,
  unsaved: "approval" | "refs" | undefined,
  leftOut: ComputeLeftOut | undefined,
  machine: string,
  resolve: M,
): string {
  switch (problem.reason) {
    case "copy":
      return unsaved === "approval"
        ? leftOut
          ? resolve(msg`It would leave behind ${{ files: computeLeftOutNames(leftOut, resolve) }}.`)
          : resolve(msg("Everything is saved now. You can try again."))
        : unsaved === "refs"
          ? resolve(msg("Its other branches and stashes don’t all fit in a snapshot."))
          : resolve(msg("Its files couldn’t be copied."));
    case "no_answer":
      return resolve(msg("A sandbox didn’t answer."));
    case "other":
      return resolve(msg("It goes on in this sandbox."));
    default:
      return startProblemText(problem, machine, resolve);
  }
}

function startProblemText(problem: ComputeStartProblem, machine: string, resolve: M) {
  const { title, line, command } = sandboxStartCopy(
    { phase: "failed", baseRef: null, error: null, sandbox: { problem } },
    { machine, agent: resolve(msg("This agent")), runtimeMode: "full-access" },
    resolve,
  );
  return [title, [line, command].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
}

/** Whether the thread's next sandbox waits for higher limits, which an administrator can set. */
export const computeLimited = ({ cannotContinue }: Pick<ComputeBindingStatus, "cannotContinue">) =>
  cannotContinue?.reason === "limits_ended" ||
  cannotContinue?.reason === "spending_cap" ||
  cannotContinue?.reason === "no_room";

/** What a person who tries a failed move again gives up: the files it just named, if it did. */
export const computeMoveWithout = ({
  move,
  leftOut,
}: Pick<ComputeBindingStatus, "move" | "leftOut">) =>
  move?.unsaved === "approval" ? leftOut : move?.withoutFiles;

export const computeAdministratorLabel = (machine: string, resolve: M) =>
  resolve(msg`An administrator of ${{ machine }} can change this.`);

/** Where the sandboxes that take the room can’t be listed. */
export const computeUsedUpLabel = (sandboxes: number, resolve: M) =>
  resolve(
    msg`${plural(
      { sandboxes },
      {
        one: part`${{ sandboxes }} sandbox uses it all.`,
        other: part`${{ sandboxes }} sandboxes use it all.`,
      },
    )}`,
  );

/** The sandboxes that take up the room, longest idle first and the working ones last. */
export const computeRoomTakers = (
  seen: ComputeInventory | ComputeSandboxes,
): readonly ComputeSandboxItem[] =>
  computeSandboxItems(seen)
    .filter(({ target }) => !["stopped", "deleted"].includes(target.status))
    .sort(
      (a, b) =>
        (a.idleSinceMs ?? Number.POSITIVE_INFINITY) - (b.idleSinceMs ?? Number.POSITIVE_INFINITY),
    );

/** "Working", or how long nothing has run there. */
export function computeActivityLabel(
  { idleSinceMs, usedBy }: Pick<ComputeSandboxItem, "idleSinceMs" | "usedBy">,
  nowMs: number,
  resolve: M,
): string {
  if (usedBy !== undefined) return computeUsedByLabel(usedBy, resolve);
  if (idleSinceMs === undefined) return resolve(msg({ context: "sandbox activity" })`Working`);
  const minutes = Math.floor((nowMs - idleSinceMs) / 60_000);
  if (minutes < 1) return resolve(msg({ context: "sandbox activity" })`Idle`);
  return minutes < 60
    ? resolve(msg`Idle ${{ minutes }} min`)
    : resolve(msg`Idle ${{ hours: Math.floor(minutes / 60) }} h`);
}

/** Whether new sandboxes can be made at a provider: not at one switched off or being emptied. */
export const takesNew = ({ enabled, draining, off, capabilities }: ComputeAdapter) =>
  enabled && !draining && !off && capabilities.includes("create");

/** What a thread's new sandbox has to hold, as the server reads it from the project. */
export function sandboxWanted(
  settings: ServerSettings | null | undefined,
  thread: Pick<OrchestrationV2ThreadShell, "projectId" | "lineage"> | null,
) {
  return {
    size: settings
      ? resolveProjectSettings(settings, thread?.projectId ?? null).settings.sandboxSize
      : "standard",
    isTask: thread?.lineage.relationshipToParent === "subagent",
  } as const;
}

/** A new sandbox at one provider, which T3 makes without a grant. */
export interface NewSandbox {
  readonly key: string;
  /** Without its machine where only the server's offer is known. */
  readonly adapter: Pick<ComputeAdapter, "adapterId" | "provider" | "name"> &
    Partial<Pick<ComputeAdapter, "environmentId">>;
  readonly hourlyMicros: number;
  /** The most its start may cost, once the plan has none left. */
  readonly startMicros?: number;
  /** Absent where only the server knows. */
  readonly size?: Pick<ComputeResources, "cpuMillicores" | "memoryBytes">;
}

/** Whether what a person picked is one of `newSandboxes`. */
export const isNewSandbox = (key: string) => key.startsWith("new:");

/**
 * With the product T3 takes at each provider: the cheapest that holds what the thread wants. Who may
 * not read the inventory gets them from the server's offer for the thread.
 */
export const newSandboxes = (
  seen: ComputeInventory | ComputeThreadStart,
  { size, isTask }: ReturnType<typeof sandboxWanted>,
): readonly NewSandbox[] => {
  if (!("adapters" in seen))
    return (seen.problem ? [] : (seen.choices ?? [])).map((choice) => ({
      key: `new:${choice.adapterId}`,
      adapter: choice,
      // The server rounds the cost of the whole time up.
      hourlyMicros: Math.floor((choice.maxCostMicros * 3600) / choice.ttlSeconds),
      ...(choice.maxStartMicros && { startMicros: choice.maxStartMicros }),
      ...(choice.size && { size: choice.size }),
    }));
  const { adapters, budget, sizes } = seen;
  return (budget?.policy.createWithoutAsking ?? [])
    .flatMap((adapterId): NewSandbox[] => {
      const adapter = adapters.find((candidate) => candidate.adapterId === adapterId);
      const products = (budget?.policy.rates ?? [])
        .filter((rate) => rate.adapterId === adapterId)
        .map(({ product, hourlyMicros }) => ({
          hourlyMicros,
          fixed: sizes?.find((one) => one.adapterId === adapterId && one.product === product),
        }))
        .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
      const taken =
        products.find(({ fixed }) => !fixed || holdsSandboxSize(fixed, size)) ?? products[0];
      if (!adapter || !takesNew(adapter) || !taken) return [];
      const { hourlyMicros, fixed } = taken;
      const asked = isTask && size === "standard" ? undefined : SANDBOX_SIZES[size];
      const gets = sizes && (fixed ?? asked);
      const startMicros = budget?.providers?.find((one) => one.adapterId === adapterId)?.extraStarts
        ?.maxMicros;
      return [
        {
          key: `new:${adapterId}`,
          adapter,
          hourlyMicros,
          ...(startMicros && { startMicros }),
          ...(gets && { size: gets }),
        },
      ];
    })
    .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
};

type SwitchStatus = Pick<
  ComputeBindingStatus,
  "connection" | "savedAtMs" | "changedSinceSave" | "leftOut" | "oneWay" | "ended"
>;

/** What a switch to the machine means for the thread's sandbox, said before a person asks for it. */
export function computeSwitchCost(
  { connection, savedAtMs, changedSinceSave, leftOut, oneWay, ended }: SwitchStatus,
  machine: string,
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  const loses = connection === "stopped" && changedSinceSave;
  // The server saves a sandbox before the thread leaves it, and keeps the thread there if it can't.
  const waits =
    savedAtMs === undefined
      ? msg("The thread can switch once the sandbox answers. None of its files are saved so far.")
      : msg`The thread can switch once the sandbox answers. Its files are saved up to ${{ time: formatTime(savedAtMs) }}, later changes aren’t.`;
  if (connection === "unreachable")
    return [resolve(waits), oneWay ? resolve(NO_WAY_BACK) : null].filter(Boolean).join(" ");
  return [
    loses
      ? resolve(msg`The next message runs on ${{ machine }}.`)
      : resolve(
          msg`The next message runs on ${{ machine }}. The sandbox is saved for when the thread goes back.`,
        ),
    loses
      ? ended?.silentSinceMs !== undefined && savedAtMs !== undefined
        ? // It may still run, and have what is newer.
          resolve(msg`Its files are saved up to ${{ time: formatTime(savedAtMs) }}.`)
        : lostWork({ savedAtMs, leftOut }, formatTime, resolve)
      : null,
    oneWay ? resolve(NO_WAY_BACK) : null,
  ]
    .filter(Boolean)
    .join(" ");
}

const NO_WAY_BACK = msg("It can go back to a sandbox once Create without asking is on.");

function lostWork(
  {
    savedAtMs,
    leftOut,
  }: { readonly savedAtMs?: number | undefined; readonly leftOut?: ComputeLeftOut | undefined },
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  if (savedAtMs === undefined)
    return resolve(msg("Its sandbox ended before anything was saved, so its files are lost."));
  const saved = resolve(
    msg`Its sandbox ended and is saved up to ${{ time: formatTime(savedAtMs) }}. Later changes are lost.`,
  );
  return leftOut
    ? `${saved} ${resolve(msg`Lost: ${{ files: computeLeftOutNames(leftOut, resolve) }}`)}`
    : saved;
}

export interface ComputeSwitchNote {
  readonly kind: "waiting" | "failed" | "machine";
  readonly title: string;
  readonly detail: string;
}

/**
 * Where a thread that changes between its sandbox and the machine stands. Null on any other thread,
 * and while it moves on to a linked machine, whose own banner tells that.
 */
export function computeSwitchNote(
  {
    binding,
    switching,
    onMachine,
    oneWay,
  }: Pick<ComputeBindingStatus, "binding" | "switching" | "onMachine" | "oneWay">,
  machine: string,
  formatTime: (atMs: number) => string,
  resolve: M,
): ComputeSwitchNote | null {
  // What is said about its ended sandbox tells that a new one comes.
  if (binding && switching?.to === "sandbox") return null;
  if (switching && !switching.onwardTo) {
    if (switching.problem)
      return {
        kind: "failed",
        title:
          switching.to === "machine"
            ? resolve(msg`The thread didn’t switch to ${{ machine }}`)
            : onMachine
              ? resolve(msg("The thread didn’t go back to a sandbox"))
              : resolve(msg("The thread didn’t go to a sandbox")),
        detail: switching.problem.start
          ? `${startProblemText(switching.problem.start, machine, resolve)} · ${resolve(msg`Works on ${{ machine }}`)}`
          : switchProblem(switching.problem, resolve),
      };
    return switching.to === "machine"
      ? {
          kind: "waiting",
          title: resolve(msg`Works on ${{ machine }} from the next message`),
          detail: resolve(msg("Its sandbox is saved first, for when it goes back.")),
        }
      : !onMachine
        ? {
            kind: "waiting",
            title: resolve(msg("Works in a sandbox from the next message")),
            detail: resolve(msg("It gets a copy of the project there.")),
          }
        : {
            kind: "waiting",
            title: resolve(msg("Works in a sandbox again from the next message")),
            detail: resolve(msg`Commits made on ${{ machine }} come along.`),
          };
  }
  if (binding || !onMachine) return null;
  const { savedAtMs, uncommitted = 0, withheldCount = 0, commitsLeft, lost } = onMachine;
  const saved = lost
    ? `${resolve(msg("Not in a sandbox."))} ${lostWork({ savedAtMs, leftOut: lost.leftOut }, formatTime, resolve)}`
    : savedAtMs === undefined
      ? resolve(msg("Not in a sandbox."))
      : resolve(
          msg`Not in a sandbox. Its last one is saved from ${{ time: formatTime(savedAtMs) }}.`,
        );
  const kept = commitsLeft
    ? resolve(msg("Commits that didn’t fit in the project are back when it returns."))
    : uncommitted > 0
      ? resolve(
          msg`${plural({ count: uncommitted }, { one: part`${{ count: uncommitted }} uncommitted file is back when it returns.`, other: part`${{ count: uncommitted }} uncommitted files are back when it returns.` })}`,
        )
      : null;
  const withheld =
    withheldCount > 0
      ? resolve(
          msg`${plural({ count: withheldCount }, { one: part`${{ count: withheldCount }} file with credentials was not saved.`, other: part`${{ count: withheldCount }} files with credentials were not saved.` })}`,
        )
      : null;
  return {
    kind: "machine",
    title: resolve(msg`Works on ${{ machine: onMachine.name }}`),
    detail: [saved, kept, withheld, oneWay ? resolve(NO_WAY_BACK) : null].filter(Boolean).join(" "),
  };
}

function switchProblem(problem: ComputeSwitchProblem, resolve: M): string {
  const why = switchProblemReason(problem, resolve);
  return problem.jobsEnded
    ? `${why} ${resolve(msg("Its commands and services there have ended."))}`
    : why;
}

function switchProblemReason({ reason, children = [] }: ComputeSwitchProblem, resolve: M): string {
  switch (reason) {
    case "unsaved":
      return resolve(msg("Not everything in its sandbox could be saved, so it stays there."));
    case "no_answer":
      return resolve(msg("Its sandbox didn’t answer, so nothing could be saved."));
    case "denied":
      return resolve(msg("Its agent can do that only with full access."));
    case "children":
      return resolve(
        msg`Still at work in the same files: ${{ threads: children.join(", ") }}. What they change after the switch doesn’t come along.`,
      );
    case "one_way":
      return resolve(
        msg(
          "Some of its work is in no commit, and it could not go back for it while Create without asking is off.",
        ),
      );
    case "other":
      return resolve(msg("It goes on in its sandbox."));
  }
}
