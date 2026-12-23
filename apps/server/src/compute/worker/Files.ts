// oxlint-disable effecttsgo/node-builtin-import -- The guest and raw link require descriptor checks, O_NOFOLLOW and O_NONBLOCK.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { applyPatch, parsePatch } from "diff";
import { type ComputeFileOperation, type ComputeFileResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { digest, failure, isFailure, keepFolder, operationId } from "../Core.ts";

const limit = 1024 * 1024;
export { limit as readLimit };
export const listLimit = 4096;
const descriptorPaths = NodeFS.existsSync("/proc/self/fd");
const noFollow = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;

export const sensitiveName = (name: string) =>
  /^(?:\.git|\.claude(?:\.json)?|\.codex|\.gemini|\.antigravity|\.t3|\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.config|\.local|\.npmrc|\.netrc|\.git-credentials|\.gitconfig|\.env(?:\..*)?|\.bashrc|\.profile|\.zshrc|\.zprofile|\.zshenv|id_(?:rsa|dsa|ecdsa|ed25519).*|credentials(?:\..*)?|auth\.json|.*\.(?:key|pem|pfx|p12))$/i.test(
    name,
  );

/**
 * The parts of a path that T3 keeps back. A sandbox has the project's own Claude skills and commands
 * as text. Nothing else in `.claude` goes there, and no change to them leaves it.
 */
export const sensitiveParts = (path: string, inSandbox: boolean) =>
  path
    .split("/")
    .filter(
      (part, at, parts) =>
        sensitiveName(part) &&
        !(inSandbox && part === ".claude" && /^(?:skills|commands)$/.test(parts[at + 1] ?? "")),
    );

/** Credential-shaped names that usually hold documentation or source. */
export const reviewable =
  /^(?:\.env\.(?:example|sample|template|dist|defaults)|credentials\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|mdx?|html|css))$/i;

/** `jobRights`: the caller's own shell can reach these files, so refusing source protects nothing. */
const withheld = (path: string, jobRights: boolean) =>
  sensitiveParts(path, jobRights).some((part) => !(jobRights && reviewable.test(part)));

export const inside = (root: string, absolute: string) =>
  absolute === root || absolute.startsWith(root + NodePath.sep);
const denied = () => failure("denied", "roots");
/** Where file tools may go: the roots, and the folder beside a project that outlasts the sandbox. */
export const withKeep = (roots: readonly string[]) => [
  ...roots,
  ...roots.flatMap((root) => keepFolder(root) ?? []),
];
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export function resolvePath(
  roots: readonly string[],
  path: string,
  jobRights = false,
  cwd = roots[0],
) {
  if (
    !cwd ||
    !NodePath.isAbsolute(cwd) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.split("/").includes("..")
  )
    throw denied();
  const absolute = NodePath.resolve(cwd, path);
  if (
    !roots.some((root) => root !== "/" && inside(root, absolute)) ||
    /^\/(?:proc|dev|sys|run)(?:\/|$)/.test(absolute)
  )
    throw denied();
  if (withheld(absolute.replaceAll(NodePath.sep, "/"), jobRights))
    throw failure("denied", "withheld");
  return absolute;
}

export async function rootDirectory(roots: readonly string[], path: string, jobRights = false) {
  const absolute = resolvePath(roots, path, jobRights);
  if (
    (await NodeFSP.realpath(absolute)) !== absolute ||
    !(await NodeFSP.lstat(absolute)).isDirectory()
  )
    throw denied();
  return absolute;
}

// Pin the directory before touching a leaf. A symlink swapped into an ancestor must not redirect a write.
async function withLeaf<A>(absolute: string, fn: (leaf: string) => Promise<A>) {
  const dir = NodePath.dirname(absolute);
  const parent = await NodeFSP.open(dir, NodeFS.constants.O_DIRECTORY | noFollow);
  try {
    const path = descriptorPaths ? `/proc/self/fd/${parent.fd}` : dir;
    const [expected, seen] = await Promise.all([parent.stat(), NodeFSP.stat(dir)]);
    if (
      (await NodeFSP.realpath(path)) !== dir ||
      expected.dev !== seen.dev ||
      expected.ino !== seen.ino
    )
      throw denied();
    return await fn(NodePath.join(path, NodePath.basename(absolute)));
  } finally {
    await parent.close();
  }
}

async function readLeaf(path: string, jobRights: boolean, offset = 0, length = limit) {
  const fd = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | noFollow);
  try {
    const stats = await fd.stat();
    if (!stats.isFile() || (!jobRights && stats.nlink !== 1)) throw denied();
    const size = Math.min(length, Math.max(0, stats.size - offset));
    const bytes = Buffer.alloc(size);
    let used = 0;
    while (used < size) {
      const { bytesRead } = await fd.read(bytes, used, size - used, offset + used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    return {
      bytes: bytes.subarray(0, used),
      truncated: offset + used < stats.size,
      mode: stats.mode & 0o777,
    };
  } finally {
    await fd.close();
  }
}

async function previous(path: string, jobRights: boolean) {
  try {
    return await readLeaf(path, jobRights);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function update(
  absolute: string,
  bytes: Buffer | null,
  jobRights: boolean,
  expected?: string | null,
) {
  return withLeaf(absolute, async (leaf) => {
    const old = await previous(leaf, jobRights);
    if (old?.truncated || (expected !== undefined && expected !== (old ? digest(old.bytes) : null)))
      throw failure("request_conflict", "digest");
    if (bytes === null) return await NodeFSP.unlink(leaf);
    if (bytes.length > limit) throw failure("invalid_request", "quota");
    const temporary = leaf + "." + operationId();
    const fd = await NodeFSP.open(temporary, "wx", old?.mode ?? 0o600);
    try {
      await fd.writeFile(bytes);
      if (!old) {
        await NodeFSP.link(temporary, leaf);
      } else {
        const live = await readLeaf(leaf, jobRights);
        if (live.truncated || digest(live.bytes) !== digest(old.bytes))
          throw failure("request_conflict", "digest");
        await NodeFSP.rename(temporary, leaf);
      }
    } finally {
      await fd.close();
      await NodeFSP.unlink(temporary).catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
    }
  });
}

async function patch(roots: readonly string[], cwd: string, source: string, jobRights: boolean) {
  const patches = parsePatch(source);
  if (!patches.length || patches.length > 256) throw failure("invalid_request", "protocol");
  const edits = [];
  const seen = new Set<string>();
  for (const entry of patches) {
    const oldPath =
      entry.oldFileName === "/dev/null" ? null : entry.oldFileName?.replace(/^a\//, "");
    const newPath =
      entry.newFileName === "/dev/null" ? null : entry.newFileName?.replace(/^b\//, "");
    const path = oldPath ?? newPath;
    if (
      !path ||
      NodePath.isAbsolute(path) ||
      (oldPath && newPath && oldPath !== newPath) ||
      !entry.hunks.length
    )
      throw denied();
    const absolute = resolvePath(roots, path, jobRights, cwd);
    if (seen.has(absolute)) throw failure("invalid_request", "protocol");
    seen.add(absolute);
    const old = await withLeaf(absolute, (leaf) => previous(leaf, jobRights));
    if (old?.truncated || !!old !== !!oldPath) throw failure("request_conflict", "digest");
    const contents = applyPatch(old?.bytes.toString("utf8") ?? "", entry);
    if (contents === false || (!newPath && contents !== ""))
      throw failure("request_conflict", "digest");
    edits.push({
      absolute,
      expected: old ? digest(old.bytes) : null,
      bytes: newPath ? Buffer.from(contents) : null,
    });
  }
  const paths: string[] = [];
  for (const edit of edits) {
    try {
      await update(edit.absolute, edit.bytes, jobRights, edit.expected);
    } catch (error) {
      if (paths.length) throw failure("outcome_unknown", "workspace");
      throw error;
    }
    paths.push(edit.absolute);
  }
  return paths;
}

const readable = <A>(read: () => Promise<A>) => read().catch(() => null);

async function search(
  roots: readonly string[],
  op: Extract<ComputeFileOperation, { kind: "search" }>,
  jobRights: boolean,
): Promise<ComputeFileResult> {
  const start = await rootDirectory(roots, op.path, jobRights);
  const stack = [start];
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let count = 0;
  let bytesRemaining = 16 * limit;
  let truncated = false;
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    // Files come and go while other jobs work, so one that can't be read is left out.
    const entries = await readable(async () => {
      if ((await NodeFSP.realpath(current)) !== current) throw denied();
      return NodeFSP.opendir(current);
    });
    if (!entries) {
      truncated = true;
      continue;
    }
    for await (const entry of entries) {
      if (++count > 8192 || bytesRemaining <= 0 || matches.length >= 1024)
        return { kind: "matches", matches, truncated: true };
      if (withheld(entry.name, jobRights) || entry.isSymbolicLink()) continue;
      const file = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (
        !entry.isFile() ||
        (op.glob && !NodePath.matchesGlob(NodePath.relative(start, file), op.glob))
      )
        continue;
      const length = Math.min(256 * 1024, bytesRemaining);
      const blob = await readable(async () =>
        withLeaf(resolvePath(roots, file, jobRights), (leaf) =>
          readLeaf(leaf, jobRights, 0, length),
        ),
      );
      truncated ||= blob?.truncated ?? true;
      if (!blob) continue;
      bytesRemaining -= blob.bytes.length;
      if (blob.bytes.includes(0)) continue;
      const lines = blob.bytes.toString("utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        const at = line.indexOf(op.query);
        if (at === -1) continue;
        matches.push({
          path: file,
          line: index + 1,
          text: line.slice(Math.max(0, at - 512), Math.max(0, at - 512) + 4096),
        });
        if (matches.length >= 1024) return { kind: "matches", matches, truncated: true };
      }
    }
  }
  return { kind: "matches", matches, truncated };
}

async function run(
  roots: readonly string[],
  op: ComputeFileOperation,
  jobRights: boolean,
  attachments?: string,
): Promise<ComputeFileResult> {
  switch (op.kind) {
    case "read": {
      // A link is read as the file it names, which has to pass the same rules.
      const folders = attachments ? [...roots, attachments] : roots;
      const named = resolvePath(folders, op.path, jobRights);
      const absolute = resolvePath(folders, await NodeFSP.realpath(named), jobRights);
      const encoding = op.encoding ?? "utf8";
      const size = Math.min(op.length ?? limit, encoding === "base64" ? (limit * 3) / 4 : limit);
      const result = await withLeaf(absolute, (leaf) => readLeaf(leaf, jobRights, op.offset, size));
      return {
        kind: "content",
        content: result.bytes.toString(encoding),
        encoding,
        digest: digest(result.bytes),
        truncated: result.truncated,
      };
    }
    case "write": {
      if (
        op.encoding === "base64" &&
        !/^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$/.test(op.content)
      )
        throw failure("invalid_request", "protocol");
      const absolute = resolvePath(roots, op.path, jobRights);
      await update(absolute, Buffer.from(op.content, op.encoding), jobRights, op.expectedDigest);
      return { kind: "changed", paths: [absolute] };
    }
    case "list": {
      // As for a read, a linked folder has to pass the same rules.
      const named = await NodeFSP.realpath(resolvePath(roots, op.path, jobRights));
      const path = await rootDirectory(roots, named, jobRights);
      const entries: Array<{ path: string; type: "file" | "directory" | "symlink" }> = [];
      for await (const entry of await NodeFSP.opendir(path)) {
        if (withheld(entry.name, jobRights)) continue;
        if (entries.length >= listLimit) return { kind: "entries", entries, truncated: true };
        if (entry.isSymbolicLink() || entry.isFile() || entry.isDirectory())
          entries.push({
            path: NodePath.join(path, entry.name),
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "symlink",
          });
      }
      return { kind: "entries", entries, truncated: false };
    }
    case "search":
      return search(roots, op, jobRights);
    case "patch":
      return {
        kind: "changed",
        paths: await patch(
          roots,
          await rootDirectory(roots, op.cwd, jobRights),
          op.patch,
          jobRights,
        ),
      };
  }
}

/**
 * A hard link can give a file outside the roots a name inside them, so it is refused unless the
 * caller has `jobRights`: no more than whoever could have made the link.
 */
export const files = (
  roots: readonly string[],
  op: ComputeFileOperation,
  {
    jobRights = false,
    attachments,
  }: {
    readonly jobRights?: boolean;
    /** A folder beside the roots whose files can be read by name. */
    readonly attachments?: string;
  } = {},
) =>
  Effect.tryPromise({
    try: () => run(withKeep(roots), op, jobRights, attachments),
    catch: (error) =>
      isFailure(error) ? error : missing(error) ? failure("not_found", "workspace") : denied(),
  });
