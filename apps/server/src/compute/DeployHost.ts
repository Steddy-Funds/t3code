// oxlint-disable effecttsgo/node-builtin-import -- A delivery needs exact modes, links, renames and inode numbers.
import type { ComputeDigest, ComputeWorkerCommand, ComputeWorkerResult } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Tar from "tar";

import { digest, failure, fingerprint, isFailure } from "./Core.ts";
import { inside } from "./worker/Files.ts";
import { isMissing, openBlobs, sizeLimit } from "./workspace/Blobs.ts";

/** One for both ways in, from this server's threads and from a linked one's. */
export const deploysDirectory = ({ stateDir }: { readonly stateDir: string }) =>
  NodePath.join(stateDir, "compute", "deploys");

const entryLimit = 200_000;
const DAY = 24 * 60 * 60_000;

/** What a delivery left at a path. A folder with another inode there is somebody else's. */
const Delivery = Schema.Struct({ inode: Schema.String, content: Schema.String });
type Delivery = typeof Delivery.Type;
const Claim = Schema.Struct({
  folder: Schema.String,
  /** Two while one replaces the other, so that a crash between leaves neither unknown. */
  deliveries: Schema.Array(Delivery),
  /** Removed next time if a crash left it. */
  staging: Schema.NullOr(Schema.String),
});
type Claim = typeof Claim.Type;
const readClaim = Schema.decodeUnknownSync(Schema.fromJsonString(Claim));

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";

function explained(error: unknown) {
  if (isFailure(error)) return error;
  switch (codeOf(error)) {
    case "ENOSPC":
    case "EDQUOT":
      return failure("no_capacity", "quota");
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return failure("denied", "storage");
    case "ENOTDIR":
    case "ENAMETOOLONG":
      return failure("invalid_request", "roots");
    default:
      return failure("unavailable", "storage");
  }
}

const unsafe = () => failure("denied", "workspace");
const files = new Set(["File", "OldFile", "ContiguousFile"]);

/** An entry's path below the folder, or empty for the folder itself. */
const below = (path: string) => (path === "." ? "" : path.replace(/^\.\//, "").replace(/\/$/, ""));

/** Everything in an archive, or a refusal of all of it: nothing may land outside the folder. */
async function inspect(file: string) {
  const entries = new Map<string, { readonly link?: string; readonly folder: boolean }>();
  let bytes = 0;
  let problem: ReturnType<typeof failure> | undefined;
  await Tar.list({
    file,
    strict: true,
    onReadEntry: ({ path: name, type, size, linkpath }) => {
      if (problem) return;
      const path = below(name);
      const folder = type === "Directory";
      const link = type === "SymbolicLink" ? linkpath : undefined;
      if (!path && folder) return;
      bytes += size;
      if (entries.size >= entryLimit || bytes > sizeLimit)
        problem = failure("invalid_request", "quota");
      else if (
        (!folder && !link && !files.has(type)) ||
        /[\\\0]/.test(path) ||
        path.split("/").some((part) => part === "" || part === "." || part === "..") ||
        entries.has(path)
      )
        problem = unsafe();
      else entries.set(path, { folder, ...(link && { link }) });
    },
  });
  if (problem) throw problem;
  for (const path of entries.keys())
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
      if (entries.get(path.slice(0, at))?.folder === false) throw unsafe();
  return entries;
}

async function unpack(file: string, folder: string) {
  const entries = await inspect(file);
  await Tar.extract({
    file,
    cwd: folder,
    strict: true,
    preserveOwner: false,
    filter: (name, entry) => {
      const found = entries.get(below(name));
      if (!found || found.link || !("header" in entry)) return false;
      // No setuid, and no folder that its owner can't replace later.
      entry.mode = ((entry.mode ?? 0o644) & 0o777) | (found.folder ? 0o700 : 0);
      return true;
    },
  });
  // Links come last, so no file is ever written through one.
  const links = [...entries].flatMap(([path, { link }]) => (link ? [{ path, link }] : []));
  for (const { path, link } of links) {
    const at = NodePath.join(folder, path);
    await NodeFSP.mkdir(NodePath.dirname(at), { recursive: true });
    if ((await NodeFSP.realpath(NodePath.dirname(at))) !== NodePath.dirname(at)) throw unsafe();
    await NodeFSP.symlink(link, at);
  }
  for (const { path } of links) {
    const real = await NodeFSP.realpath(NodePath.join(folder, path)).catch(() => null);
    if (!real || !inside(folder, real)) throw unsafe();
  }
}

/** Tells whether anyone changed something in a folder since, without reading its files. */
async function contentOf(folder: string) {
  const found: Array<readonly [path: string, what: string, mode: number]> = [];
  let count = 0;
  const walk = async (at: string) => {
    for (const name of (await NodeFSP.readdir(NodePath.join(folder, at))).sort()) {
      // Finder leaves one in each folder that is looked at.
      if (name === ".DS_Store") continue;
      const path = at ? `${at}/${name}` : name;
      const absolute = NodePath.join(folder, path);
      const stats = await NodeFSP.lstat(absolute);
      const what = stats.isDirectory()
        ? "folder"
        : stats.isSymbolicLink()
          ? `link ${await NodeFSP.readlink(absolute)}`
          : `file ${stats.size} ${stats.mtimeMs}`;
      found.push([path, what, stats.mode & 0o777]);
      if (stats.isDirectory()) await walk(path);
      else count++;
    }
  };
  await walk("");
  return { digest: fingerprint(found), files: count };
}

const inodeOf = async (path: string) =>
  String((await NodeFSP.lstat(path, { bigint: true })).ino);

/** The delivery a new one would replace, or null for a free path. Anyone's files are refused. */
async function replaceable(folder: string, deliveries: readonly Delivery[]) {
  const stats = await NodeFSP.lstat(folder).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stats) return null;
  if (!stats.isDirectory()) throw failure("busy", "roots");
  const inode = await inodeOf(folder);
  const known = deliveries.find((delivery) => delivery.inode === inode);
  if (!known && (await NodeFSP.readdir(folder)).length) throw failure("busy", "roots");
  return known ?? null;
}

/** Refuses a path that leads through a link, so that the folder is where its name says. */
async function openParent(folder: string) {
  const parent = NodePath.dirname(folder);
  let existing = parent;
  for (;;) {
    const real = await NodeFSP.realpath(existing).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (real !== null && real !== existing) throw failure("invalid_request", "roots");
    if (real !== null) break;
    existing = NodePath.dirname(existing);
  }
  await NodeFSP.mkdir(parent, { recursive: true });
  if ((await NodeFSP.realpath(parent)) !== parent) throw failure("invalid_request", "roots");
}

/** By folder, for every caller in this process. A caller that gave up leaves its work running. */
const running = new Map<string, Promise<unknown>>();
function inTurn<A>(folder: string, run: () => Promise<A>): Promise<A> {
  const next = (running.get(folder) ?? Promise.resolve()).then(run, run);
  const settled = next
    .catch(() => undefined)
    .then(() => {
      if (running.get(folder) === settled) running.delete(folder);
    });
  running.set(folder, settled);
  return next;
}

type DeployCommand = Extract<
  ComputeWorkerCommand,
  { kind: "fetchBlob" | "stageBlob" | "deliver" }
>;

/**
 * Takes files for this machine. It replaces only a folder that is empty or that it put there
 * itself, which it remembers in `directory` and not in the folder, where anyone could claim so.
 */
export function deployHost(directory: string) {
  const staged = NodePath.join(directory, "staged");
  const claimPath = (folder: string) =>
    NodePath.join(directory, "folders", `${digest(folder)}.json`);
  const claimOf = async (folder: string) => {
    try {
      return readClaim(await NodeFSP.readFile(claimPath(folder), "utf8"));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };
  const writeClaim = async (claim: Claim) => {
    const path = claimPath(claim.folder);
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(`${path}.part`, JSON.stringify(claim), { mode: 0o600 });
    await NodeFSP.rename(`${path}.part`, path);
  };

  const deliver = async (folder: string, archive: string) => {
    const claim = await claimOf(folder);
    const known = claim?.deliveries ?? [];
    if (claim?.staging) await NodeFSP.rm(claim.staging, { recursive: true, force: true });
    await openParent(folder);
    await replaceable(folder, known);
    const staging = NodePath.join(
      NodePath.dirname(folder),
      `.t3-deploy-${NodeCrypto.randomUUID()}`,
    );
    await writeClaim({ folder, deliveries: known, staging });
    try {
      await NodeFSP.mkdir(staging, { mode: 0o755 });
      await unpack(archive, staging);
      const { digest: content, files } = await contentOf(staging);
      const made = { inode: await inodeOf(staging), content };
      // Unpacking can take minutes, so what is there now decides.
      await openParent(folder);
      const last = await replaceable(folder, known);
      await writeClaim({ folder, deliveries: last ? [last, made] : [made], staging });
      const stamp = DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-");
      const aside = `${folder}.before-${stamp}`;
      if (last) await NodeFSP.rename(folder, aside);
      try {
        await NodeFSP.rename(staging, folder);
      } catch (error) {
        if (last) await NodeFSP.rename(aside, folder);
        throw ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error))
          ? failure("busy", "roots")
          : error;
      }
      await writeClaim({ folder, deliveries: [made], staging: null }).catch(() => undefined);
      if (!last) return { files };
      const now = await contentOf(aside).catch(() => null);
      if (now?.digest !== last.content) return { files, kept: aside };
      await NodeFSP.rm(aside, { recursive: true, force: true }).catch(() => undefined);
      return { files };
    } finally {
      await NodeFSP.rm(staging, { recursive: true, force: true });
    }
  };

  /** What a send that was given up left behind. */
  const clearOld = async (beforeMs: number) => {
    for (const name of await NodeFSP.readdir(staged).catch(() => [])) {
      const store = NodePath.join(staged, name);
      const stats = await NodeFSP.stat(store).catch(() => null);
      if (stats && stats.mtimeMs < beforeMs)
        await NodeFSP.rm(store, { recursive: true, force: true });
    }
  };

  const run = async (
    principal: ComputeDigest,
    command: DeployCommand,
    nowMs: number,
  ): Promise<ComputeWorkerResult> => {
    if (command.kind === "fetchBlob") await clearOld(nowMs - DAY);
    const blobs = await openBlobs(NodePath.join(staged, principal));
    const { digest: id } = command;
    switch (command.kind) {
      case "fetchBlob": {
        const { offset } = command;
        const { bytes, ...rest } = await blobs.chunk(id, offset);
        return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), ...rest };
      }
      case "stageBlob": {
        const { offset, base64, final } = command;
        await blobs.stage(id, offset, Buffer.from(base64, "base64"), final);
        return { kind: "ack" };
      }
      case "deliver":
        return inTurn(command.folder, async () => {
          if ((await blobs.size(id)) === null) throw failure("snapshot_mismatch", "digest");
          const delivered = await deliver(command.folder, blobs.path(id));
          await NodeFSP.rm(blobs.path(id), { force: true });
          return { kind: "delivered", ...delivered };
        });
    }
  };

  return Effect.fn("DeployHost.request")(function* (
    principal: ComputeDigest,
    command: DeployCommand,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () => run(principal, command, now),
      catch: explained,
    });
  });
}
export type DeployHost = ReturnType<typeof deployHost>;
