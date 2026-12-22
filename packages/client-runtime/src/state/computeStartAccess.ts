import {
  type ComputeMachineLevel,
  ComputeStartAccess,
  type ComputeStartMachines,
  type ComputeStartPlace,
  type ComputeStartProblem,
  type EnvironmentId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { type M, msg, part, plural } from "gt-i18n";

import { computePlaceReason } from "./computeStart.ts";

const HOUR_MS = 3_600_000;
const DURATIONS_MS = [1, 4, 8, 24, 72, 168].map((hours) => hours * HOUR_MS);
export const COMPUTE_ACCESS_LEVELS: readonly ComputeMachineLevel[] = ["read", "write", "run"];

export interface ComputeAccessChoice {
  readonly machines: ComputeStartMachines["machines"];
  readonly longestMs: number;
  /** What was chosen for this thread, whether or not it can have it. */
  readonly chosen: ComputeStartAccess | undefined;
  /** Why it starts without any. One no longer linked is asked for in a card. */
  readonly problem: ComputeStartProblem | "unlinked" | "several" | undefined;
  /** What is sent with the first message. */
  readonly given: ComputeStartAccess | undefined;
}

/**
 * The machine a new thread is given at its start, or null where there is none to choose. `offer` is
 * null without the right to give one, on an older server and until the server answers.
 */
export function computeAccessChoice({
  environmentId,
  place,
  offer,
  several = false,
  ...draft
}: {
  readonly environmentId: EnvironmentId;
  readonly place: ComputeStartPlace | undefined;
  readonly offer: ComputeStartMachines | null;
  readonly chosen: ComputeStartAccess | undefined;
  /** Several models are asked at once, each in a thread of its own. */
  readonly several?: boolean;
}): ComputeAccessChoice | null {
  // A thread that runs on the machine itself needs no access to it.
  const chosen =
    place === "machine" && draft.chosen?.environmentId === environmentId ? undefined : draft.chosen;
  const machines = (offer?.machines ?? []).filter(
    (machine) => place === "sandbox" || machine.environmentId !== environmentId,
  );
  if (machines.length === 0 && !chosen) return null;
  const linked = offer?.machines.some((machine) => machine.environmentId === chosen?.environmentId);
  const problem = several
    ? "several"
    : (offer?.problem ?? (chosen && linked === false ? "unlinked" : undefined));
  return {
    machines,
    longestMs: offer?.longestMs ?? chosen?.durationMs ?? HOUR_MS,
    chosen,
    problem,
    given: problem && problem !== "unlinked" ? undefined : chosen,
  };
}

/** Said beside where the thread runs: what it is given and where, or that it gets none and why. */
export function computeAccessLabel(
  { chosen, problem }: Pick<ComputeAccessChoice, "chosen" | "problem">,
  machine: string,
  runtimeMode: RuntimeMode,
  resolve: M,
): string {
  const none = resolve(msg("No machine access"));
  if (problem === "unlinked") return resolve(msg`${{ machine }} is no longer linked`);
  if (problem === "several") return `${none} · ${resolve(msg("Only with one model"))}`;
  if (problem) return `${none} · ${computePlaceReason(problem, runtimeMode, resolve)}`;
  return chosen
    ? `${resolve(msg`Access to ${{ machine }}`)} · ${computeAccessLevelLabel(chosen.level, resolve)}`
    : none;
}

export function computeAccessLevelLabel(level: ComputeMachineLevel, resolve: M): string {
  switch (level) {
    case "read":
      return resolve(msg("Read files"));
    case "write":
      return resolve(msg("Read and change files"));
    case "run":
      return resolve(msg("Run commands"));
  }
}

/** How far a level reaches. Only `run` reaches past the folders. */
export const computeAccessReach = (level: ComputeMachineLevel, machine: string, resolve: M) =>
  level === "run"
    ? resolve(
        msg`Commands run as the user T3 Code runs as on ${{ machine }} and can read, change or delete anything that user can. The folders below do not limit them. Threads this one starts with full access get the same.`,
      )
    : resolve(msg("This cannot run any command."));

export function computeAccessDurationLabel(durationMs: number, resolve: M): string {
  const hours = Math.max(1, Math.round(durationMs / HOUR_MS));
  const days = hours / 24;
  return Number.isInteger(days)
    ? resolve(
        msg`${plural({ days }, { one: part`${{ days }} day`, other: part`${{ days }} days` })}`,
      )
    : resolve(
        msg`${plural({ hours }, { one: part`${{ hours }} hour`, other: part`${{ hours }} hours` })}`,
      );
}

/** What the label leaves out of what the thread is given, a line each. */
export const computeAccessDetail = (
  { chosen, problem }: Pick<ComputeAccessChoice, "chosen" | "problem">,
  resolve: M,
): readonly string[] =>
  chosen && !problem
    ? [
        ...chosen.folders,
        resolve(
          msg`For ${{ duration: computeAccessDurationLabel(chosen.durationMs, resolve) }} from the start`,
        ),
      ]
    : [];

/** What a person fills in. Nothing of it counts until they say so. */
export interface ComputeAccessDraft {
  readonly environmentId: EnvironmentId | undefined;
  readonly level: ComputeMachineLevel;
  /** One a line, as typed; null while they are the machine's own. */
  readonly folders: string | null;
  readonly durationMs: number;
}

export const computeAccessDurations = ({
  longestMs,
}: Pick<ComputeAccessChoice, "longestMs">): readonly number[] => {
  const offered = DURATIONS_MS.filter((duration) => duration <= longestMs);
  return offered.length > 0 ? offered : [longestMs];
};

export function computeAccessDraft(choice: ComputeAccessChoice): ComputeAccessDraft {
  const { chosen, machines } = choice;
  const durations = computeAccessDurations(choice);
  const longest = (atMostMs: number) =>
    durations.findLast((duration) => duration <= atMostMs) ?? durations[0]!;
  return chosen
    ? {
        ...chosen,
        folders: chosen.folders.join("\n"),
        durationMs: longest(chosen.durationMs),
      }
    : {
        environmentId: machines[0]?.environmentId,
        level: "read",
        folders: null,
        durationMs: longest(8 * HOUR_MS),
      };
}

export const computeAccessFolders = (
  { machines }: Pick<ComputeAccessChoice, "machines">,
  { environmentId, folders }: Pick<ComputeAccessDraft, "environmentId" | "folders">,
): string =>
  folders ?? machines.find((machine) => machine.environmentId === environmentId)?.folder ?? "";

const isStartAccess = Schema.is(ComputeStartAccess);

/** What the draft gives, or null while it names no machine or no full path. */
export function computeAccessOf(
  choice: Pick<ComputeAccessChoice, "machines">,
  draft: ComputeAccessDraft,
): ComputeStartAccess | null {
  const lines = computeAccessFolders(choice, draft)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const access = {
    ...draft,
    folders: [...new Set(lines.map((line) => line.replace(/\/+$/, "") || line))],
  };
  return isStartAccess(access) && access.folders.every((folder) => folder.startsWith("/"))
    ? access
    : null;
}
