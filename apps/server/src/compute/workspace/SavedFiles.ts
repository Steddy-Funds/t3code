// oxlint-disable effecttsgo/node-builtin-import -- Packs are linked between the content store and a scratch repository.
import type {
  ComputeChanges,
  ComputeFile,
  ComputeFiles,
  ComputeFileSearch,
  ComputeSnapshotEntry,
  ComputeSnapshotManifest,
} from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { withDirectoryAncestors } from "../../workspace/pathSearch.ts";
import { digest, failure } from "../Core.ts";
import { listLimit, readLimit } from "../worker/Files.ts";
import type { Blobs } from "./Blobs.ts";
import { treeChanges } from "./Changes.ts";
import {
  bytesOf,
  git,
  gitBlobs,
  gitLine,
  gitRecords,
  gitUntil,
  indexPack,
  type GitOptions,
} from "./Git.ts";
import { packsOf, readBase, sortEntries } from "./Manifest.ts";
import { namePolicy, validPath } from "./Policy.ts";
import { applyIndex } from "./Restore.ts";
import { searchPaths } from "./Search.ts";

interface Save {
  readonly repository: GitOptions;
  readonly commit: string | null;
  /** What each changed file has now, staged or not. */
  readonly latest: ReadonlyMap<string, ComputeSnapshotEntry>;
  readonly blobs: Blobs;
}

/**
 * A snapshot in a repository of its own, which holds only what the sandbox sent: asked for any
 * other object, such as a file that was kept back, it has none.
 */
export async function openSave(
  scratch: string,
  { bases, entries }: ComputeSnapshotManifest,
  blobs: Blobs,
): Promise<Save> {
  const [saved, ...others] = bases;
  if (!saved || others.length) throw failure("unsupported_surface", "roots");
  const base = readBase(await blobs.read(saved.treeDigest));
  const { commit } = base;
  const format = commit?.length === 64 ? "sha256" : "sha1";
  const repository = { cwd: scratch };
  await git(["init", "-q", "--bare", "--template=", `--object-format=${format}`], repository);
  const folder = NodePath.join(scratch, "objects", "pack");
  await NodeFSP.mkdir(folder, { recursive: true });
  for (const { digest } of commit ? packsOf(base) : []) {
    const pack = blobs.path(digest);
    const index = await indexPack(pack, format);
    // The pack comes first: Git looks for one beside each index.
    await NodeFSP.link(pack, NodePath.join(folder, `pack-${digest}.pack`));
    await NodeFSP.link(index, NodePath.join(folder, `pack-${digest}.idx`));
  }
  if (base.shallow.length)
    await NodeFSP.writeFile(NodePath.join(scratch, "shallow"), `${base.shallow.join("\n")}\n`);
  // Of a file with both layers, the worktree's comes last.
  const latest = new Map(sortEntries(entries).map((entry) => [entry.path, entry]));
  return { repository, commit, latest, blobs };
}

const writeTree = async (
  { repository, commit, blobs }: Save,
  entries: readonly ComputeSnapshotEntry[],
) => {
  await applyIndex(repository, { commit }, entries, blobs);
  const tree = await gitLine(["write-tree", "--missing-ok"], repository);
  if (!tree) throw failure("snapshot_mismatch", "workspace");
  return tree;
};

const checked = (path: string) => {
  if (!validPath(path)) throw failure("denied", "roots");
  if (namePolicy(path) === "withheld") throw failure("denied", "withheld");
  return path;
};

// A name may start with a colon.
const listTree = ["--literal-pathspecs", "ls-tree", "-z", "--full-tree"];

type Kind = ComputeFiles["entries"][number]["kind"];

export async function savedFiles(save: Save, path: string): Promise<ComputeFiles> {
  const prefix = path === "" ? "" : `${checked(path)}/`;
  const changed = [...save.latest.values()];
  // Without what was deleted, so that no folder shows that lost its last file.
  const deleted = changed.filter(({ value }) => value.kind === "deleted");
  const tree = await writeTree(save, deleted);
  const found = new Map<string, Kind>();
  const listed = [...listTree, tree, ...(prefix ? ["--", prefix] : [])];
  for (const record of await gitRecords(listed, save.repository)) {
    const [, mode, type, name = ""] = /^(\d+) (\w+) \w+\t(.*)$/s.exec(record) ?? [];
    const kind = type !== "blob" ? "directory" : mode === "120000" ? "symlink" : "file";
    found.set(name.slice(prefix.length), kind);
  }
  for (const { path: file, value } of changed) {
    if (value.kind === "deleted" || !file.startsWith(prefix)) continue;
    const [name = "", ...below] = file.slice(prefix.length).split("/");
    found.set(name, below.length ? "directory" : value.kind);
  }
  if (prefix && !found.size) throw failure("not_found", "workspace");
  const entries = [...found]
    .filter(([name]) => namePolicy(name) !== "withheld")
    .map(([name, kind]) => ({ name, kind }));
  return { entries: entries.slice(0, listLimit), truncated: entries.length > listLimit };
}

type SavedPaths = ReadonlyMap<string, "file" | "directory" | { readonly link: string }>;

/** Everything a save has, with where each link points. */
export async function savedPaths({ repository, commit, latest }: Save): Promise<SavedPaths> {
  const found = new Map<string, "file" | "directory" | { readonly link: string }>();
  const links: Array<readonly [path: string, id: string]> = [];
  for (const record of commit ? await gitRecords([...listTree, "-r", commit], repository) : []) {
    const [, mode, type, id = "", path = ""] = /^(\d+) (\w+) (\w+)\t(.*)$/s.exec(record) ?? [];
    if (latest.has(path) || namePolicy(path) === "withheld") continue;
    if (mode === "120000") links.push([path, id]);
    else found.set(path, type === "blob" ? "file" : "directory");
  }
  const destinations = new Map<string, string>();
  const ids = [...new Set(links.map(([, id]) => id))];
  await gitBlobs(ids, repository, async (id, _size, content) => {
    destinations.set(id, (await bytesOf(content)).toString("utf8"));
  });
  for (const [path, id] of links) found.set(path, { link: destinations.get(id) ?? "" });
  for (const [path, { value }] of latest)
    if (value.kind === "file") found.set(path, "file");
    else if (value.kind === "symlink") found.set(path, { link: value.destination });
  return found;
}

/** Finds what `searchWorkspace` finds in the sandbox. */
export function searchSaved(paths: SavedPaths, search: ComputeFileSearch) {
  const files = [...paths.keys()];
  const folders = new Set(
    withDirectoryAncestors(files.map((path) => ({ path, kind: "file" }))).flatMap(
      ({ path, kind }) => (kind === "directory" ? [path] : []),
    ),
  );
  return searchPaths(files, search, async (path) => {
    const left = path.split("/");
    const at: string[] = [];
    let hops = 0;
    // As a real path is found: any folder on the way can be a link too.
    for (let part = left.shift(); part !== undefined; part = left.shift()) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (at.pop() === undefined) return null;
        continue;
      }
      const found = paths.get([...at, part].join("/"));
      if (typeof found !== "object") at.push(part);
      else if (NodePath.posix.isAbsolute(found.link) || ++hops > 40) return null;
      else left.unshift(...found.link.split("/"));
    }
    const real = at.join("/");
    const found = paths.get(real);
    if (typeof found === "string") return found;
    return real === "" || folders.has(real) ? "directory" : null;
  });
}

/** The start of a file, or where a link points. */
async function read({ repository, commit, latest, blobs }: Save, path: string) {
  const value = latest.get(path)?.value;
  if (value?.kind === "symlink") return { link: value.destination };
  if (value?.kind === "file") {
    const file = await NodeFSP.open(blobs.path(value.digest), "r");
    try {
      const bytes = Buffer.alloc(Math.min(readLimit, value.sizeBytes));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return { bytes: bytes.subarray(0, bytesRead), truncated: value.sizeBytes > readLimit };
    } finally {
      await file.close();
    }
  }
  const [record] =
    commit && !value ? await gitRecords([...listTree, commit, "--", path], repository) : [];
  const [, mode, id] = /^(\d+) blob (\w+)\t/.exec(record ?? "") ?? [];
  if (!id) throw failure("not_found", "workspace");
  const chunks: Buffer[] = [];
  let size = 0;
  await gitUntil(["cat-file", "blob", id], repository, (bytes) => {
    chunks.push(bytes);
    size += bytes.length;
    return size <= readLimit;
  });
  const bytes = Buffer.concat(chunks).subarray(0, readLimit);
  if (mode === "120000") return { link: bytes.toString("utf8") };
  return { bytes, truncated: size > readLimit };
}

export async function savedFile(save: Save, path: string): Promise<ComputeFile> {
  let at = checked(path);
  // As in the sandbox, a link is read as the file it names, under the same rules.
  for (let hops = 0; hops < 10; hops++) {
    const { link, bytes, truncated = false } = await read(save, at);
    if (bytes) return { content: bytes.toString("utf8"), digest: digest(bytes), truncated };
    if (NodePath.posix.isAbsolute(link)) break;
    at = checked(NodePath.posix.join(NodePath.posix.dirname(at), link));
  }
  throw failure("denied", "roots");
}

export async function savedChanges(save: Save, from?: string): Promise<ComputeChanges> {
  const start = from ?? save.commit;
  if (!start) throw failure("unsupported_surface", "workspace");
  const tree = await writeTree(save, [...save.latest.values()]);
  return treeChanges(save.repository, start, tree);
}
