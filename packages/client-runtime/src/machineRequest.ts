import { type M, msg, part, plural } from "gt-i18n";
import {
  computeMachineLevel,
  type ComputeMachineRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { computeFailureOf, computeRequestError } from "./state/compute.ts";

export type MachineRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "machine_request" }
>;

export type MachineRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: the access is for the thread that asked. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | { readonly kind: "answered"; readonly allowed: boolean; readonly label: string };

export function machineRequestDisplay(
  { machineStatus, request, expiresAtMs }: MachineRequestItem,
  visibility: "local" | "inherited" | "synthetic",
  formatTime: (atMs: number) => string,
  resolve: M,
): MachineRequestDisplay {
  const machine = request.machineName;
  switch (machineStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "allowed":
      return {
        kind: "answered",
        allowed: true,
        label:
          expiresAtMs === undefined
            ? resolve(msg`Allowed on ${{ machine }}`)
            : resolve(msg`Allowed on ${{ machine }} until ${{ time: formatTime(expiresAtMs) }}`),
      };
    case "declined":
      return { kind: "answered", allowed: false, label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", allowed: false, label: resolve(msg("Closed")) };
  }
}

/**
 * Who asks for what on which machine and why, and what a yes gives. A machine chosen for the
 * thread's start waits here only when the start went wrong. `runs` comes after the folders.
 */
export function machineRequestCopy(
  request: ComputeMachineRequest,
  agent: string,
  resolve: M,
): {
  readonly title: string;
  readonly reason: string;
  readonly reach: string;
  readonly runs?: { readonly note: string; readonly command?: string; readonly after?: string };
} {
  const { deploy, machineName: machine } = request;
  if (deploy)
    return {
      title:
        deploy.command === undefined
          ? resolve(msg`${{ agent }} asks to put files on ${{ machine }}`)
          : resolve(msg`${{ agent }} asks to put files on ${{ machine }} and run a command there`),
      reason: request.reason,
      reach: resolve(msg("It can replace what is in this folder, as often as it needs:")),
      runs:
        deploy.command === undefined
          ? { note: resolve(msg("It can run nothing there.")) }
          : {
              note: resolve(
                msg`Each time, this command then runs in that folder. It runs as the user T3 Code runs as on ${{ machine }}, and it and what it starts reach everything that user can:`,
              ),
              command: deploy.command,
              after: resolve(
                msg(
                  "The agent can change what the command does through the files it puts there, and reads its output. What the command starts keeps running until you stop it.",
                ),
              ),
            },
    };
  const chosen = request.atStart && {
    title: resolve(msg`This thread was to start with access to ${{ machine }}`),
    reason: resolve(msg("It doesn’t have it. You can still allow it.")),
  };
  switch (computeMachineLevel(request)) {
    case "run":
      return {
        title: resolve(msg`${{ agent }} asks to run commands on ${{ machine }}`),
        reason: request.reason,
        ...chosen,
        reach: resolve(
          msg`Commands run as the user T3 Code runs as on ${{ machine }}, and reach everything that user can. They start in:`,
        ),
      };
    case "write":
      return {
        title: resolve(msg`${{ agent }} asks to change files on ${{ machine }}`),
        reason: request.reason,
        ...chosen,
        reach: resolve(msg("It can read and change these folders, and run nothing:")),
      };
    case "read":
      return {
        title: resolve(msg`${{ agent }} asks to read files on ${{ machine }}`),
        reason: request.reason,
        ...chosen,
        reach: resolve(msg("It can read these folders, change nothing and run nothing:")),
      };
  }
}

export function machineRequestAllowLabel({ durationMs }: ComputeMachineRequest, resolve: M) {
  const minutes = Math.max(1, Math.round(durationMs / 60_000));
  const hours = minutes / 60;
  const days = hours / 24;
  if (Number.isInteger(days))
    return resolve(
      msg`${plural({ days }, { one: part`Allow for ${{ days }} day`, other: part`Allow for ${{ days }} days` })}`,
    );
  if (Number.isInteger(hours))
    return resolve(
      msg`${plural({ hours }, { one: part`Allow for ${{ hours }} hour`, other: part`Allow for ${{ hours }} hours` })}`,
    );
  return resolve(
    msg`${plural({ minutes }, { one: part`Allow for ${{ minutes }} minute`, other: part`Allow for ${{ minutes }} minutes` })}`,
  );
}

/** For everyone who may only decline. `machine` is the server that holds the thread. */
export const machineRequestAdministratorLabel = (machine: string, resolve: M) =>
  resolve(msg`Only an administrator of ${{ machine }} can allow this.`);

export const machineRequestFailureMessage = (
  result: Parameters<typeof computeRequestError>[0],
  { deploy }: ComputeMachineRequest,
  resolve: M,
): string =>
  computeRequestError(result, resolve, (error) => {
    const failure = computeFailureOf(error);
    if (failure?.code === "request_conflict")
      return resolve(msg("This request is no longer open."));
    if (failure?.code === "denied" && failure.reason === "permission")
      return deploy
        ? resolve(msg("This thread's mode no longer allows this. Switch it back and try again."))
        : resolve(msg("This thread is no longer in Full access. Switch it back and try again."));
    return null;
  });
