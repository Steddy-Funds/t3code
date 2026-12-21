// oxlint-disable effecttsgo/node-builtin-import -- The guest and raw link require descriptor checks, O_NOFOLLOW and O_NONBLOCK.
import * as NodeFS from "node:fs";
import * as Fs from "node:fs/promises";
import * as Path from "node:path";
import { applyPatch, parsePatch } from "diff";
import {
  ComputeFailure,
  type ComputeFileOperation,
  type ComputeFileResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { digest, failure, operationId } from "../Core.ts";

const limit = 1024 * 1024;
const noFollow = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;

export const sensitiveName = (name: string) =>
  /^(?:\.git|\.claude(?:\.json)?|\.codex|\.gemini|\.antigravity|\.t3|\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.config|\.local|\.npmrc|\.netrc|\.git-credentials|\.gitconfig|\.env(?:\..*)?|\.bashrc|\.profile|\.zshrc|\.zprofile|\.zshenv|id_(?:rsa|dsa|ecdsa|ed25519).*|credentials(?:\..*)?|auth\.json|.*\.(?:key|pem|pfx|p12))$/i.test(
    name,
  );

export const inside = (root: string, absolute: string) =>
  absolute === root || absolute.startsWith(root + Path.sep);
const denied = () => failure("denied", "roots");
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export function resolvePath(roots: readonly string[], path: string, cwd = roots[0]) {
  if (
    !cwd ||
    !Path.isAbsolute(cwd) ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.split("/").includes("..")
  )
    throw denied();
  const absolute = Path.resolve(cwd, path);
  if (
    !roots.some((root) => root !== "/" && inside(root, absolute)) ||
    absolute.split(Path.sep).some(sensitiveName) ||
    /^\/(?:proc|dev|sys|run)(?:\/|$)/.test(absolute)
  )
    throw denied();
  return absolute;
}

export async function rootDirectory(roots: readonly string[], path: string) {
  const absolute = resolvePath(roots, path);
  if ((await Fs.realpath(absolute)) !== absolute || !(await Fs.lstat(absolute)).isDirectory())
    throw denied();
  return absolute;
}

// Pin the directory before touching a leaf. A symlink swapped into an ancestor must not redirect a write.
async function withLeaf<A>(absolute: string, fn: (leaf: string) => Promise<A>) {
  const dir = Path.dirname(absolute);
  const parent = await Fs.open(dir, NodeFS.constants.O_DIRECTORY | noFollow);
  try {
    const path = process.platform === "linux" ? `/proc/self/fd/${parent.fd}` : dir;
    const [expected, seen] = await Promise.all([parent.stat(), Fs.stat(dir)]);
    if ((await Fs.realpath(path)) !== dir || expected.dev !== seen.dev || expected.ino !== seen.ino)
      throw denied();
    return await fn(Path.join(path, Path.basename(absolute)));
  } finally {
    await parent.close();
  }
}

async function readLeaf(path: string, offset = 0, length = limit) {
  const fd = await Fs.open(path, NodeFS.constants.O_RDONLY | noFollow);
  try {
    const stats = await fd.stat();
    if (!stats.isFile() || stats.nlink !== 1) throw denied();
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

async function previous(path: string) {
  try {
    return await readLeaf(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function update(absolute: string, bytes: Buffer | null, expected?: string | null) {
  return withLeaf(absolute, async (leaf) => {
    const old = await previous(leaf);
    if (old?.truncated || (expected !== undefined && expected !== (old ? digest(old.bytes) : null)))
      throw failure("request_conflict", "digest");
    if (bytes === null) return await Fs.unlink(leaf);
    if (bytes.length > limit) throw failure("invalid_request", "quota");
    const temporary = leaf + "." + operationId();
    const fd = await Fs.open(temporary, "wx", old?.mode ?? 0o600);
    try {
      await fd.writeFile(bytes);
      if (!old) {
        await Fs.link(temporary, leaf);
      } else {
        const live = await readLeaf(leaf);
        if (live.truncated || digest(live.bytes) !== digest(old.bytes))
          throw failure("request_conflict", "digest");
        await Fs.rename(temporary, leaf);
      }
    } finally {
      await fd.close();
      await Fs.unlink(temporary).catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
    }
  });
}

async function patch(roots: readonly string[], cwd: string, source: string) {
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
      Path.isAbsolute(path) ||
      (oldPath && newPath && oldPath !== newPath) ||
      !entry.hunks.length
    )
      throw denied();
    const absolute = resolvePath(roots, path, cwd);
    if (seen.has(absolute)) throw failure("invalid_request", "protocol");
    seen.add(absolute);
    const old = await withLeaf(absolute, previous);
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
      await update(edit.absolute, edit.bytes, edit.expected);
    } catch (error) {
      if (paths.length) throw failure("outcome_unknown", "workspace");
      throw error;
    }
    paths.push(edit.absolute);
  }
  return paths;
}

async function search(
  roots: readonly string[],
  op: Extract<ComputeFileOperation, { kind: "search" }>,
): Promise<ComputeFileResult> {
  if (op.regex) throw failure("unsupported_surface", "protocol");
  const start = await rootDirectory(roots, op.path);
  const stack = [start];
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let count = 0;
  let bytesRemaining = 16 * limit;
  let truncated = false;
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    if ((await Fs.realpath(current)) !== current) throw denied();
    const dir = await Fs.opendir(current);
    for await (const entry of dir) {
      if (++count > 8192 || bytesRemaining <= 0 || matches.length >= 1024)
        return { kind: "matches", matches, truncated: true };
      if (sensitiveName(entry.name) || entry.isSymbolicLink()) continue;
      const file = resolvePath(roots, entry.name, current);
      if (entry.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (!entry.isFile() || (op.glob && !Path.matchesGlob(Path.relative(start, file), op.glob)))
        continue;
      const blob = await withLeaf(file, (leaf) =>
        readLeaf(leaf, 0, Math.min(256 * 1024, bytesRemaining)),
      );
      truncated ||= blob.truncated;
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

async function run(roots: readonly string[], op: ComputeFileOperation): Promise<ComputeFileResult> {
  switch (op.kind) {
    case "read": {
      const absolute = resolvePath(roots, op.path);
      const encoding = op.encoding ?? "utf8";
      const size = Math.min(op.length ?? limit, encoding === "base64" ? (limit * 3) / 4 : limit);
      const result = await withLeaf(absolute, (leaf) => readLeaf(leaf, op.offset, size));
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
      const absolute = resolvePath(roots, op.path);
      await update(absolute, Buffer.from(op.content, op.encoding), op.expectedDigest);
      return { kind: "changed", paths: [absolute] };
    }
    case "list": {
      const path = await rootDirectory(roots, op.path);
      const entries: Array<{ path: string; type: "file" | "directory" | "symlink" }> = [];
      for await (const entry of await Fs.opendir(path)) {
        if (sensitiveName(entry.name)) continue;
        if (entries.length >= 4096) return { kind: "entries", entries, truncated: true };
        if (entry.isSymbolicLink() || entry.isFile() || entry.isDirectory())
          entries.push({
            path: Path.join(path, entry.name),
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "symlink",
          });
      }
      return { kind: "entries", entries, truncated: false };
    }
    case "search":
      return search(roots, op);
    case "patch":
      return {
        kind: "changed",
        paths: await patch(roots, await rootDirectory(roots, op.cwd), op.patch),
      };
  }
}

export const files = (roots: readonly string[], op: ComputeFileOperation) =>
  Effect.tryPromise({
    try: () => run(roots, op),
    catch: (error) =>
      error instanceof ComputeFailure
        ? error
        : missing(error)
          ? failure("not_found", "workspace")
          : denied(),
  });
