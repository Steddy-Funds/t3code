// oxlint-disable effecttsgo/node-builtin-import -- Packs are streamed between Git and the content store.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure } from "../Core.ts";
import type { Blobs } from "./Blobs.ts";
import { git, gitText, gitTo, objectSizes, type GitOptions } from "./Git.ts";
import type { WorkspaceBase } from "./Manifest.ts";
import { namePolicy } from "./Policy.ts";
import { headEntries } from "./Tree.ts";

// Enough history for log, blame and local commits without shipping a whole repository.
const historyLimit = 100;

/** Git hides the parents of a shallow commit. The commit object still names them. */
async function isGrafted(id: string, options: GitOptions) {
  const commit = await git(["cat-file", "commit", id], options);
  return /^tree \w+\nparent /.test(commit?.toString("latin1") ?? "");
}

/**
 * Packs a commit with recent history. Files that only exist under withheld names stay behind, so a
 * committed credential never travels. Their names and IDs do, which keeps every commit ID intact.
 */
export async function exportBase(
  options: GitOptions,
  commit: string,
  branch: string | null,
  blobs: Blobs,
): Promise<WorkspaceBase> {
  const history = await gitText(
    ["log", "-z", `--max-count=${historyLimit}`, "--format=%H %P", commit],
    options,
  );
  const parents = new Map(
    (history ?? "")
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [id = "", ...rest] = line.trim().split(" ").filter(Boolean);
        return [id, rest] as const;
      }),
  );
  const shallow: string[] = [];
  for (const [id, before] of parents)
    if (
      before.length ? before.some((parent) => !parents.has(parent)) : await isGrafted(id, options)
    )
      shallow.push(id);
  const required = new Set<string>();
  for (const [path, { mode, object }] of await headEntries(commit, options))
    if (mode !== "160000" && namePolicy(path) !== "withheld") required.add(object);
  const listed = await gitText(
    ["rev-list", "--objects", "--missing=allow-any", `--max-count=${historyLimit}`, commit],
    options,
  );
  const objects: string[] = [];
  const hidden: string[] = [];
  for (const line of (listed ?? "").split("\n")) {
    const at = line.indexOf(" ");
    const id = at === -1 ? line : line.slice(0, at);
    if (!id) continue;
    const path = at === -1 ? "" : line.slice(at + 1);
    if (path && namePolicy(path) === "withheld" && !required.has(id)) {
      hidden.push(id);
      continue;
    }
    objects.push(id);
    required.delete(id);
  }
  if (required.size) throw failure("snapshot_mismatch", "workspace");
  // Git can't read a commit without the listing of every folder in it.
  for (const [id, size] of await objectSizes([], { ...options, input: `${hidden.join("\n")}\n` }))
    if (size < 0) objects.push(id);
  const pack = await blobs.create(async (temporary) => {
    await gitTo(
      ["pack-objects", "--stdout", "--threads=1", "--delta-base-offset", "-q"],
      { ...options, input: objects.join("\n") + "\n" },
      NodeFS.createWriteStream(temporary, { mode: 0o600 }),
    );
  });
  return { git: true, branch, commit, shallow, pack };
}

/** Rebuilds `HEAD` and its objects in an empty folder. The index and files are left to the caller. */
export async function importBase(directory: string, base: WorkspaceBase, blobs: Blobs) {
  const options: GitOptions = { cwd: directory };
  const { commit, branch, pack, shallow } = base;
  const format = commit?.length === 64 ? "sha256" : "sha1";
  await git(["init", "-q", "--template=", `--object-format=${format}`], options);
  if (branch) await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], options);
  if (!commit) return;
  if (!pack) throw failure("snapshot_mismatch", "protocol");
  await blobs.verify(pack.digest);
  await git(["index-pack", "--stdin", "--promisor"], {
    ...options,
    input: NodeFS.createReadStream(blobs.path(pack.digest)),
  });
  if (shallow.length)
    await NodeFSP.writeFile(NodePath.join(directory, ".git", "shallow"), shallow.join("\n") + "\n");
  await git(
    ["update-ref", "--no-deref", ...(branch ? [`refs/heads/${branch}`] : ["HEAD"]), commit],
    options,
  );
  // Marks the withheld objects as known to be elsewhere, so gc and fsck accept their absence.
  await git(["config", "core.repositoryFormatVersion", "1"], options);
  await git(["config", "extensions.partialClone", "withheld"], options);
  await git(["config", "remote.withheld.promisor", "true"], options);
}
