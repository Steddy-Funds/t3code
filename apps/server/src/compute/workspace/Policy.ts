// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share synchronous path rules.
import type { ComputeLeftOut, ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodePath from "node:path";

import { reviewable, sensitiveParts } from "../worker/Files.ts";

/** `withheld` never leaves its host. `exception` leaves only when a user approves that exact content. */
export type PathPolicy = "policy" | "exception" | "withheld";

export type LeftReason = ComputeLeftOut["files"][number]["reason"];
/** Why a file is an `exception`. */
export type ExceptionReason = Exclude<LeftReason, "link" | "repository">;

export const largeFile = 32 * 1024 * 1024;

export const validPath = (path: string) =>
  path !== "" &&
  path.length <= 4096 &&
  path.trim() !== "" &&
  !path.includes("\0") &&
  !path.includes("\\") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

function policyOf(path: string, inSandbox: boolean): PathPolicy {
  const sensitive = sensitiveParts(path, inSandbox);
  if (!sensitive.length) return "policy";
  return sensitive.every((part) => reviewable.test(part)) ? "exception" : "withheld";
}

/** For whatever comes to this machine from a sandbox, or is read here. */
export const namePolicy = (path: string) => policyOf(path, false);

/** For whatever goes into a sandbox, or from one to the next. */
export const sandboxPolicy = (path: string) => policyOf(path, true);

/** A sandbox filled before T3 let the file in can still lack its content. */
export const mayLack = (path: string) => namePolicy(path) !== sandboxPolicy(path);

export function exceptionReason(
  path: string,
  file: { readonly sizeBytes: number; readonly hardLinked?: boolean; readonly tracked?: boolean },
): ExceptionReason | null {
  if (sandboxPolicy(path) === "exception") return "name";
  if (file.hardLinked) return "hard_link";
  return file.sizeBytes > largeFile && !file.tracked ? "size" : null;
}

/**
 * A link stays inside its root whatever its other links point at: it climbs only at the start, no
 * further than its own depth, and never reaches a withheld name.
 */
export function safeLink(path: string, destination: string, inSandbox = false) {
  if (NodePath.posix.isAbsolute(destination) || destination.includes("\0")) return false;
  const parts = destination.split("/").filter((part) => part !== "" && part !== ".");
  const climbs = parts.findIndex((part) => part !== "..");
  const up = climbs === -1 ? parts.length : climbs;
  const rest = parts.slice(up);
  const folder = path.split("/").slice(0, -1);
  if (up > folder.length || rest.includes("..")) return false;
  // From inside `.claude/skills`, `../settings.json` names a withheld file without saying so.
  const target = [...folder.slice(0, folder.length - up), ...rest].join("/");
  return (
    !sensitiveParts(rest.join("/"), inSandbox).length && policyOf(target, inSandbox) !== "withheld"
  );
}

/** A save has the project's own skills and commands. None of its changes to them comes to this machine. */
export const staysInSandbox = ({ path, value }: Pick<ComputeSnapshotEntry, "path" | "value">) =>
  namePolicy(path) === "withheld" ||
  (value.kind === "symlink" && !safeLink(path, value.destination));

/** Names such a file. The reason is one that an app from before the flag can read. */
export const ownTool = (path: string) => ({
  root: 0,
  path,
  reason: "size" as const,
  projectSkill: true as const,
});
