// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share synchronous path rules.
import * as NodePath from "node:path";

import { sensitiveName } from "../worker/Files.ts";

/** `withheld` never leaves its host. `exception` leaves only when a user approves that exact content. */
export type PathPolicy = "policy" | "exception" | "withheld";

// Credential-shaped names that usually hold documentation or source.
const reviewable =
  /^(?:\.env\.(?:example|sample|template|dist|defaults)|credentials\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|mdx?|html|css))$/i;
const largeFile = 32 * 1024 * 1024;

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

export function contentPolicy(
  path: string,
  file: { readonly sizeBytes: number; readonly hardLinked?: boolean; readonly tracked?: boolean },
): PathPolicy {
  const policy = namePolicy(path);
  if (policy !== "policy") return policy;
  return file.hardLinked || (file.sizeBytes > largeFile && !file.tracked) ? "exception" : "policy";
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
