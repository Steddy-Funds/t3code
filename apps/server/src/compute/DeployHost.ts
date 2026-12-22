// oxlint-disable effecttsgo/node-builtin-import -- A delivery needs exact modes, links, renames and inode numbers.
import type { ComputeDigest, ComputeWorkerCommand, ComputeWorkerResult } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Tar from "tar";

import { digest, failure, fingerprint, isFailure } from "./Core.ts";
import { inside } from "./worker/Files.ts";
import { isMissing, openBlobs, sizeLimit } from "./workspace/Blobs.ts";

const entryLimit = 200_000;
const DAY = 24 * 60 * 60_000;

/** What a delivery left at a path. A folder with another identity there is somebody else's. */
const Delivery = Schema.Struct({ identity: Schema.String, content: Schema.String });
type Delivery = typeof Delivery.Type;
const Claim = Schema.Struct({
  folder: Schema.String,
  /** Two while one replaces the other, so that a crash between leaves neither unknown. */
  deliveries: Schema.Array(Delivery),
  /** Removed next time if a crash left it. */
  staging: Schema.NullOr(Schema.String),
  /** Where the last delivery is while the new one takes its place. */
  aside: Schema.NullOr(Schema.String),
});
type Claim = typeof Claim.Type;
const readClaim = Schema.decodeUnknownSync(Schema.fromJsonString(Claim));

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";

const isFull = (error: unknown) => ["ENOSPC", "EDQUOT"].includes(codeOf(error));

function explained(error: unknown) {
  if (isFailure(error)) return error;
  if (isFull(error)) return failure("no_capacity", "quota");
  switch (codeOf(error)) {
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
  const entries = new Map<
    string,
    { readonly link?: string; readonly folder: boolean; readonly size: number }
  >();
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
      else entries.set(path, { folder, size, ...(link && { link }) });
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
  // On a disk that fills up, tar can end a file early and report success.
  for (const [path, { folder: isFolder, link, size }] of entries)
    if (!isFolder && !link && (await NodeFSP.lstat(NodePath.join(folder, path))).size !== size)
      throw failure("no_capacity", "quota");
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
  return [...entries].filter(([path, entry]) => !entry.folder && !ignored(path)).length;
}

// Finder leaves one in each folder that is looked at.
const ignored = (path: string) => NodePath.basename(path) === ".DS_Store";

/** Tells whether anyone changed something in a folder since, without reading its files. */
async function contentOf(folder: string) {
  const found: Array<readonly [path: string, what: string, mode: number]> = [];
  let count = 0;
  const walk = async (at: string) => {
    for (const name of (await NodeFSP.readdir(NodePath.join(folder, at))).sort()) {
      if (ignored(name)) continue;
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

const found = (path: string) =>
  NodeFSP.lstat(path, { bigint: true }).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });

/** With its birth, because a file system gives the number of a deleted folder to the next one. */
const identityOf = ({ ino, birthtimeNs }: NodeFS.BigIntStats) => `${ino}-${birthtimeNs}`;

/** The delivery a new one would replace, or null for a free path. Anyone's files are refused. */
async function replaceable(folder: string, deliveries: readonly Delivery[]) {
  const stats = await found(folder);
  if (!stats) return null;
  if (!stats.isDirectory()) throw failure("busy", "roots");
  const known = deliveries.find(({ identity }) => identity === identityOf(stats));
  if (!known && (await NodeFSP.readdir(folder)).length) throw failure("busy", "roots");
  return known ?? null;
}

/** Refuses a path that leads through a link, so that the folder is where its name says. */
async function checkParent(folder: string) {
  let existing = NodePath.dirname(folder);
  for (;;) {
    const real = await NodeFSP.realpath(existing).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (real !== null && real !== existing) throw failure("invalid_request", "roots");
    if (real !== null) return;
    existing = NodePath.dirname(existing);
  }
}

/** Files that a failed extraction still writes can appear while this removes them. */
const remove = (path: string) =>
  NodeFSP.rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);

/** Removes what a delivery replaced, or keeps it beside the folder if anything in it changed. */
async function settle(aside: string, content: string | undefined, staging: string) {
  const now = await contentOf(aside).catch(() => null);
  if (now?.digest !== content) return aside;
  // Under the name that is removed next time, so that a crash leaves no half of it as if kept.
  await NodeFSP.rename(aside, staging);
  await remove(staging);
  return undefined;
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

type DeployCommand = Extract<ComputeWorkerCommand, { kind: "fetchBlob" | "stageBlob" | "deliver" }>;

/**
 * Takes files for this machine. It replaces only a folder that is empty or that it put there
 * itself, which it remembers in T3's own state and not in the folder, where anyone could claim so.
 */
export function deployHost(stateDir: string) {
  const directory = NodePath.join(stateDir, "compute", "deploys");
  const staged = NodePath.join(directory, "staged");
  const claimPath = (folder: string) =>
    NodePath.join(directory, "folders", `${digest(folder)}.json`);
  const claimOf = async (folder: string): Promise<Claim> => {
    try {
      return readClaim(await NodeFSP.readFile(claimPath(folder), "utf8"));
    } catch (error) {
      if (isMissing(error)) return { folder, deliveries: [], staging: null, aside: null };
      throw error;
    }
  };
  const writeClaim = async (claim: Claim) => {
    const path = claimPath(claim.folder);
    await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(`${path}.part`, JSON.stringify(claim), { mode: 0o600 });
    await NodeFSP.rename(`${path}.part`, path);
  };

  /** Refuses a folder that can't be filled. It changes nothing, so it can come before the copy. */
  const check = async (folder: string, deliveries: readonly Delivery[]) => {
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    if (inside(await NodeFSP.realpath(stateDir), folder)) throw failure("invalid_request", "roots");
    await checkParent(folder);
    return replaceable(folder, deliveries);
  };

  /** Puts right what a crash left of the last delivery. Returns where it keeps changed files. */
  const recover = async ({ folder, deliveries, staging, aside }: Claim) => {
    if (staging) await remove(staging);
    if (!aside || !staging || !(await found(aside))) return undefined;
    const there = await found(folder);
    if (!there) await NodeFSP.rename(aside, folder);
    else if (deliveries.at(-1)?.identity === identityOf(there))
      return settle(aside, deliveries[0]?.content, staging);
    return undefined;
  };

  const deliver = async (folder: string, archive: string) => {
    const before = await claimOf(folder);
    const { deliveries } = before;
    let kept = await recover(before);
    await check(folder, deliveries);
    const parent = NodePath.dirname(folder);
    await NodeFSP.mkdir(parent, { recursive: true });
    const staging = NodePath.join(parent, `.t3-deploy-${NodeCrypto.randomUUID()}`);
    await writeClaim({ folder, deliveries, staging, aside: null });
    try {
      await NodeFSP.mkdir(staging, { mode: 0o755 });
      const sent = await unpack(archive, staging);
      const { digest: content, files } = await contentOf(staging);
      // A disk that takes `Read.me` and `read.me` for one file keeps only the last of them.
      if (files !== sent) throw failure("invalid_request", "workspace");
      const made = {
        identity: identityOf(await NodeFSP.lstat(staging, { bigint: true })),
        content,
      };
      // Unpacking can take minutes, so what is there now decides.
      const last = await check(folder, deliveries);
      const stamp = DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-");
      const aside = last && `${folder}.before-${stamp}`;
      await writeClaim({ folder, deliveries: last ? [last, made] : [made], staging, aside });
      if (aside) await NodeFSP.rename(folder, aside);
      try {
        await NodeFSP.rename(staging, folder);
      } catch (error) {
        if (aside) await NodeFSP.rename(aside, folder);
        throw ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error))
          ? failure("busy", "roots")
          : error;
      }
      if (aside) kept = (await settle(aside, last.content, staging).catch(() => aside)) ?? kept;
      await writeClaim({ folder, deliveries: [made], staging, aside: null }).catch(() => undefined);
      return { files, ...(kept && { kept }) };
    } finally {
      await remove(staging);
    }
  };

  /** What a send that was given up left behind. */
  const clearOld = async (beforeMs: number) => {
    for (const name of await NodeFSP.readdir(staged).catch(() => [])) {
      const store = NodePath.join(staged, name);
      const stats = await NodeFSP.stat(store).catch(() => null);
      if (stats && stats.mtimeMs < beforeMs) await remove(store);
    }
  };

  const run = async (
    principal: ComputeDigest,
    folder: string,
    command: DeployCommand,
    nowMs: number,
  ): Promise<ComputeWorkerResult> => {
    if (command.kind === "fetchBlob") {
      await clearOld(nowMs - DAY);
      await check(folder, (await claimOf(folder)).deliveries);
    }
    const store = NodePath.join(staged, fingerprint([principal, folder]));
    const blobs = await openBlobs(store);
    const { digest: id } = command;
    switch (command.kind) {
      case "fetchBlob": {
        const { offset } = command;
        const { bytes, ...rest } = await blobs.chunk(id, offset);
        return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), ...rest };
      }
      case "stageBlob": {
        const { offset, base64, final } = command;
        await blobs.stage(id, offset, Buffer.from(base64, "base64"), final).catch(async (error) => {
          if (isFull(error)) await remove(store);
          throw error;
        });
        return { kind: "ack" };
      }
      case "deliver": {
        // Taken at once: a call repeated after a lost answer sends its own while this one works.
        const archive = `${blobs.path(id)}.${NodeCrypto.randomUUID()}`;
        await NodeFSP.rename(blobs.path(id), archive).catch((error: unknown) => {
          throw isMissing(error) ? failure("snapshot_mismatch", "digest") : error;
        });
        return inTurn(folder, async () => {
          try {
            return { kind: "delivered", ...(await deliver(folder, archive)) };
          } finally {
            await remove(archive);
          }
        });
      }
    }
  };

  return Effect.fn("DeployHost.request")(function* (
    principal: ComputeDigest,
    folder: string,
    command: DeployCommand,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () => run(principal, folder, command, now),
      catch: explained,
    });
  });
}
export type DeployHost = ReturnType<typeof deployHost>;
