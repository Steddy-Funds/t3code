// oxlint-disable effecttsgo/node-builtin-import -- Large files are streamed from Git into the content store.
import type { ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";

import { failure } from "../Core.ts";
import { exportBase } from "./Base.ts";
import type { Blobs } from "./Blobs.ts";
import { gitBlobs, gitLine, type GitOptions } from "./Git.ts";
import type { WorkspaceBase } from "./Manifest.ts";
import { contentPolicy, namePolicy, safeLink, validPath } from "./Policy.ts";
import { headEntries, unsupportedRoot, withheldPaths } from "./Tree.ts";

const commitOf = async (options: GitOptions, name: string) => {
  const commit = await gitLine(["rev-parse", "-q", "--verify", `${name}^{commit}`], {
    ...options,
    allow: [1, 128],
  });
  return commit || null;
};

/** Reads Git objects only. The checkout, its index and its config stay out of it. */
export async function importRevision(cwd: string, revision: string, blobs: Blobs, name?: string) {
  const options: GitOptions = { cwd };
  const commit = await commitOf(options, revision);
  if (!commit) throw failure("not_found", "workspace");
  const refName = `refs/heads/${name}`;
  if (name && (await gitLine(["check-ref-format", refName], { ...options, allow: [1] })) === null)
    throw failure("denied", "workspace");
  const branch =
    name ??
    (commit === (await commitOf(options, "HEAD"))
      ? await gitLine(["symbolic-ref", "-q", "--short", "HEAD"], { ...options, allow: [1] })
      : null);
  const base = await exportBase(options, commit, branch, blobs);
  const entries: ComputeSnapshotEntry[] = [];
  return { base, entries, withheld: withheldPaths((await headEntries(commit, options)).keys()) };
}

/** The name and email a commit in `cwd` would get, whichever config file sets them. */
export async function readAuthor(cwd: string) {
  const read = async (key: string) => {
    const options: GitOptions = { cwd, env: process.env, allow: [1] };
    const value = (await gitLine(["config", key], options))?.trim();
    return value && value.length <= 256 ? value : null;
  };
  const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}

/** A checkpoint is a commit of the whole worktree whose first parent was `HEAD` at the time. */
export async function importCheckpoint(cwd: string, ref: string, blobs: Blobs) {
  const options: GitOptions = { cwd };
  const checkpoint = await commitOf(options, ref);
  if (!checkpoint) throw failure("not_found", "workspace");
  const parent = await commitOf(options, `${checkpoint}^1`);
  const base: WorkspaceBase = parent
    ? (await importRevision(cwd, parent, blobs)).base
    : { git: true, branch: null, commit: null, shallow: [], pack: null };
  const before = parent ? await headEntries(parent, options) : new Map<string, never>();
  const after = await headEntries(checkpoint, options);
  const entries: ComputeSnapshotEntry[] = [];
  const add = (path: string, value: ComputeSnapshotEntry["value"], sizeBytes = 0) => {
    if (!validPath(path)) throw unsupportedRoot();
    if (value.kind === "symlink" && !safeLink(path, value.destination))
      throw failure("denied", "roots");
    // An import has no place to ask, so it stops rather than drop the file quietly.
    if (contentPolicy(path, { sizeBytes, tracked: before.has(path) }) === "exception")
      throw failure("approval_required", "workspace");
    entries.push({ root: 0, layer: "worktree", path, value, approval: "policy" });
  };
  const changed = new Map<string, string[]>();
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path);
    const now = after.get(path);
    if (old?.object === now?.object && old?.mode === now?.mode) continue;
    if (namePolicy(path) === "withheld") continue;
    if (old?.mode === "160000" || now?.mode === "160000") throw unsupportedRoot();
    if (now) changed.set(now.object, [...(changed.get(now.object) ?? []), path]);
    else add(path, { kind: "deleted" });
  }
  await gitBlobs([...changed.keys()], options, async (id, sizeBytes, content) => {
    const { digest } = await blobs.create((temporary) =>
      NodeFSP.writeFile(temporary, content, { mode: 0o600 }),
    );
    for (const path of changed.get(id) ?? []) {
      const mode = after.get(path)?.mode;
      if (mode === "120000") {
        const destination = (await blobs.read(digest)).toString("utf8");
        add(path, { kind: "symlink", destination });
        continue;
      }
      const executable = mode === "100755";
      add(path, { kind: "file", digest, sizeBytes, executable }, sizeBytes);
    }
  });
  return { base, entries, withheld: withheldPaths([...before.keys(), ...after.keys()]) };
}
