// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share synchronous path rules.
import type { ComputeLeftOut } from "@t3tools/contracts";
import * as NodePath from "node:path";

import { reviewable, sensitiveName } from "../worker/Files.ts";

/** `withheld` never leaves its host. `exception` leaves only when a user approves that exact content. */
export type PathPolicy = "policy" | "exception" | "withheld";

export type LeftReason = ComputeLeftOut["files"][number]["reason"];
/** Why a file is an `exception`. */
export type ExceptionReason = Exclude<LeftReason, "link" | "repository" | "unreadable">;

export const largeFile = 32 * 1024 * 1024;

export const validPath = (path: string) =>
  path !== "" &&
  path.length <= 4096 &&
  path.trim() !== "" &&
  !path.includes("\0") &&
  !path.includes("\\") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export function namePolicy(path: string): PathPolicy {
  const sensitive = path.split("/").filter(sensitiveName);
  if (!sensitive.length) return "policy";
  return sensitive.every((part) => reviewable.test(part)) ? "exception" : "withheld";
}

export function exceptionReason(
  path: string,
  file: { readonly sizeBytes: number; readonly hardLinked?: boolean; readonly tracked?: boolean },
): ExceptionReason | null {
  if (namePolicy(path) === "exception") return "name";
  if (file.hardLinked) return "hard_link";
  return file.sizeBytes > largeFile && !file.tracked ? "size" : null;
}

/**
 * A link stays inside its root whatever its other links point at: it climbs only at the start, no
 * further than its own depth, and never reaches a withheld name.
 */
export function safeLink(path: string, destination: string) {
  if (NodePath.posix.isAbsolute(destination) || destination.includes("\0")) return false;
  const parts = destination.split("/").filter((part) => part !== "" && part !== ".");
  const climbs = parts.findIndex((part) => part !== "..");
  const up = climbs === -1 ? parts.length : climbs;
  const rest = parts.slice(up);
  return up <= path.split("/").length - 1 && !rest.includes("..") && !rest.some(sensitiveName);
}
