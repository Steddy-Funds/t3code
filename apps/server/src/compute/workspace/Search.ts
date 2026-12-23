// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share this search.
import type { ComputeFileSearch, ComputeFoundFiles, ProjectEntry } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { rankPaths, withDirectoryAncestors } from "../../workspace/pathSearch.ts";
import { failure } from "../Core.ts";
import { inside } from "../worker/Files.ts";
import { git, type GitOptions } from "./Git.ts";
import { namePolicy } from "./Policy.ts";
import { withRepository } from "./Tree.ts";

/** `kindOf` is asked only about what is shown, and leaves out what it has no kind for. */
export async function searchPaths(
  files: readonly string[],
  { query, limit }: ComputeFileSearch,
  kindOf: (path: string) => Promise<ProjectEntry["kind"] | null>,
): Promise<ComputeFoundFiles> {
  const all = withDirectoryAncestors(files.map((path) => ({ path, kind: "file" })));
  const entries: ProjectEntry[] = [];
  for (const path of rankPaths(
    all.map((entry) => entry.path),
    query,
  )) {
    const kind = namePolicy(path) === "withheld" ? null : await kindOf(path);
    if (!kind) continue;
    if (entries.length === limit) return { entries, truncated: true };
    entries.push({ path, kind });
  }
  return { entries, truncated: false };
}

/** Runs in the sandbox, over what Git doesn't ignore. */
export async function searchWorkspace(repository: GitOptions, search: ComputeFileSearch) {
  const { cwd } = repository;
  const list = (options: GitOptions) =>
    git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      ...options,
      timeoutMs: 20_000,
      allow: [128],
    });
  const listed = (await list(repository)) ?? (await withRepository(repository, list));
  if (!listed) throw failure("unavailable", "workspace");
  // Another repository in it ends with a slash. A file in conflict is listed more than once.
  const names = listed
    .toString("utf8")
    .split("\0")
    .map((name) => name.replace(/\/$/, ""));
  const files = new Set(names.filter((name) => name !== ""));
  return searchPaths([...files], search, async (path) => {
    try {
      // The index still names a deleted file, and a link counts as what it leads to.
      const real = await NodeFSP.realpath(NodePath.join(cwd, path));
      if (!inside(cwd, real) || namePolicy(NodePath.relative(cwd, real)) === "withheld")
        return null;
      const stats = await NodeFSP.stat(real);
      return stats.isDirectory() ? "directory" : stats.isFile() ? "file" : null;
    } catch {
      return null;
    }
  });
}
