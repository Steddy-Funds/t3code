// oxlint-disable effecttsgo/node-builtin-import -- A delivery needs exact modes, links, renames and inode numbers.
import {
  ComputeFailure,
  ComputeOperationId,
  ProjectId,
  ThreadId,
  type ComputeDigest,
  type ComputeJobId,
  type ComputeWorkerCommand,
  type ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Tar from "tar";

import { digest, failure, fingerprint, isFailure } from "./Core.ts";
import { foldedPath, inHome, validDeployFolder } from "./Policy.ts";
import { inside } from "./worker/Files.ts";
import type { CommandHold } from "./worker/Supervisor.ts";
import { isMissing, openBlobs, sizeLimit } from "./workspace/Blobs.ts";

const entryLimit = 200_000;
const DAY = 24 * 60 * 60_000;

/** What a delivery left at a path. A folder with another identity there is somebody else's. */
const Delivery = Schema.Struct({
  identity: Schema.String,
  content: Schema.String,
  /** The T3 server that sent it, and for whom. */
  by: Schema.Struct({ server: Schema.String, projectId: ProjectId, threadId: ThreadId }),
});
type Delivery = typeof Delivery.Type;
const Claim = Schema.Struct({
  folder: Schema.String,
  /** Two while one replaces the other, so that a crash between leaves neither unknown. */
  deliveries: Schema.Array(Delivery),
  /** Removed next time if a crash left it. */
  staging: Schema.NullOr(Schema.String),
  /** Where the last delivery is while the new one takes its place. */
  aside: Schema.NullOr(Schema.String),
  /** Folders kept beside it that no answer has named for sure. */
  kept: Schema.Array(Schema.String),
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

/** Puts a file or folder on the disk for good, so that a power cut can't take it. */
async function sync(path: string) {
  const file = await NodeFSP.open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** The same for all files below a folder. One at a time, 5,000 of them take half a minute. */
const syncAll = (folder: string) =>
  new Promise<void>((done) => {
    // A Mac's `sync` ignores the option. Its disk writes down the rest with the next single sync.
    NodeChildProcess.execFile("sync", ["-f", folder], { timeout: 5 * 60_000 }, () => done());
  }).then(() => sync(folder));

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
  const all = new Set<string>();
  for (const path of entries.keys())
    if (!ignored(path)) for (let at = path; at !== "."; at = NodePath.dirname(at)) all.add(at);
  await syncAll(folder);
  return all.size;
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
  return { digest: fingerprint(found), files: count, entries: found.length };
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

/** Refuses a path that leads through a link, or where this server can't write. */
async function checkParent(folder: string) {
  let existing = NodePath.dirname(folder);
  for (;;) {
    const real = await NodeFSP.realpath(existing).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (real !== null && real !== existing) throw failure("invalid_request", "roots");
    if (real !== null) return NodeFSP.access(existing, NodeFS.constants.W_OK);
    existing = NodePath.dirname(existing);
  }
}

/** Files that a failed extraction still writes can appear while this removes them. */
const remove = (path: string) =>
  NodeFSP.rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);

/**
 * Removes what a delivery replaced. It stays, and is returned, if anything in it changed or if it
 * came from elsewhere, where nobody knows that it was replaced.
 */
async function settle(aside: string, staging: string, last?: Delivery, made?: Delivery) {
  const same = last?.by.server === made?.by.server && last?.by.projectId === made?.by.projectId;
  if (!last || !same || (await contentOf(aside).catch(() => null))?.digest !== last.content)
    return aside;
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

interface Unpacked {
  readonly principal: ComputeDigest;
  readonly staging: string;
  readonly made: Delivery;
  readonly files: number;
}
/** By folder, what waits for its swap. A later delivery to that folder takes its place. */
const waiting = new Map<string, Unpacked>();
/** By folder, the approved command that runs there. */
const commands = new Map<string, ComputeJobId>();
const refuseWhileRunning = (folder: string) => {
  const jobId = commands.get(folder);
  if (jobId !== undefined)
    throw new ComputeFailure({
      code: "busy",
      reason: "job",
      operationId: ComputeOperationId.make(jobId),
    });
};
/** By state folder: puts right once what the last run of this server left. */
const starts = new Map<string, Promise<void>>();

type DeployCommand = Extract<ComputeWorkerCommand, { kind: "fetchBlob" | "stageBlob" | "deliver" }>;

export interface DeploySender {
  /** One thread's right to deploy here. */
  readonly principal: ComputeDigest;
  readonly server: string;
  readonly threadId: ThreadId;
}

/**
 * Takes files for this machine. It replaces only a folder that is empty or that it put there
 * itself, which it remembers in T3's own state and not in the folder, where anyone could claim so.
 */
export function deployHost(stateDir: string, home = NodeOS.homedir()) {
  const directory = NodePath.join(stateDir, "compute", "deploys");
  const staged = NodePath.join(directory, "staged");
  const claims = NodePath.join(directory, "folders");
  const claimPath = (folder: string) => NodePath.join(claims, `${digest(folder)}.json`);
  const claimOf = async (folder: string): Promise<Claim> => {
    try {
      return readClaim(await NodeFSP.readFile(claimPath(folder), "utf8"));
    } catch (error) {
      // One that can't be read says nothing, so the folder is somebody else's.
      if (isMissing(error) || !codeOf(error))
        return { folder, deliveries: [], staging: null, aside: null, kept: [] };
      throw error;
    }
  };
  const writeClaim = async (claim: Claim) => {
    const path = claimPath(claim.folder);
    await NodeFSP.mkdir(claims, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(`${path}.part`, JSON.stringify(claim), { mode: 0o600 });
    await sync(`${path}.part`);
    await NodeFSP.rename(`${path}.part`, path);
    await sync(claims);
  };

  /** Refuses a folder that can't be filled. It changes nothing, so it can come before the copy. */
  const check = async (folder: string, deliveries: readonly Delivery[]) => {
    await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
    // Often on the PATH, where a file runs as soon as someone types its name.
    const bin = NodePath.join(await NodeFSP.realpath(home).catch(() => home), "bin");
    if (
      inside(await NodeFSP.realpath(stateDir), folder) ||
      inside(foldedPath(bin), foldedPath(folder))
    )
      throw failure("invalid_request", "roots");
    await checkParent(folder);
    return replaceable(folder, deliveries);
  };

  /** Puts right what a crash left of the last delivery. */
  const recover = async (claim: Claim): Promise<Claim> => {
    const { folder, deliveries, staging, aside } = claim;
    const right = { ...claim, staging: null, aside: null };
    if (staging) await remove(staging);
    if (!aside || !staging || !(await found(aside))) return right;
    const there = await found(folder);
    if (!there) {
      await NodeFSP.rename(aside, folder);
      return right;
    }
    const [last, made] = deliveries;
    const kept =
      made?.identity === identityOf(there) ? await settle(aside, staging, last, made) : aside;
    return kept ? { ...right, kept: [...claim.kept, kept] } : right;
  };

  const unpackBeside = async (
    folder: string,
    archive: string,
    by: Delivery["by"],
    principal: ComputeDigest,
  ) => {
    waiting.delete(folder);
    const claim = await recover(await claimOf(folder));
    await check(folder, claim.deliveries);
    const parent = NodePath.dirname(folder);
    await NodeFSP.mkdir(parent, { recursive: true });
    const staging = NodePath.join(parent, `.t3-deploy-${NodeCrypto.randomUUID()}`);
    await writeClaim({ ...claim, staging });
    try {
      await NodeFSP.mkdir(staging, { mode: 0o755 });
      const sent = await unpack(archive, staging);
      const { digest: content, files, entries } = await contentOf(staging);
      // A disk that takes `Read.me` and `read.me` for one name keeps only the last of them.
      if (entries !== sent) throw failure("invalid_request", "workspace");
      const identity = identityOf(await NodeFSP.lstat(staging, { bigint: true }));
      waiting.set(folder, { principal, staging, files, made: { identity, content, by } });
    } catch (error) {
      await remove(staging);
      throw error;
    }
  };

  /** Takes what is in the folder now for what was delivered there. */
  const adopt = async (folder: string) => {
    const claim = await claimOf(folder);
    const stats = await found(folder);
    const last = stats && claim.deliveries.find(({ identity }) => identity === identityOf(stats));
    if (!last) return;
    const { digest: content } = await contentOf(folder);
    if (content !== last.content)
      await writeClaim({ ...claim, deliveries: [{ ...last, content }] });
  };

  const swap = async (folder: string, { staging, made, files }: Unpacked) => {
    try {
      const claim = await claimOf(folder);
      // Unpacking can take minutes, so what is there now decides.
      const last = await check(folder, claim.deliveries);
      const stamp = DateTime.formatIso(DateTime.nowUnsafe()).replace(/[:.]/g, "-");
      const aside = last && `${folder}.before-${stamp}`;
      await writeClaim({ ...claim, deliveries: last ? [last, made] : [made], staging, aside });
      if (aside) await NodeFSP.rename(folder, aside);
      try {
        await NodeFSP.rename(staging, folder);
      } catch (error) {
        if (aside)
          await NodeFSP.rename(aside, folder).catch(() => {
            // Whoever filled the path meanwhile is in the way of both. The claim still knows it.
            throw failure("outcome_unknown", "roots");
          });
        throw ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error))
          ? failure("busy", "roots")
          : error;
      }
      await sync(NodePath.dirname(folder)).catch(() => undefined);
      const changed = aside && (await settle(aside, staging, last, made).catch(() => aside));
      const kept: string[] = [];
      for (const path of changed ? [...claim.kept, changed] : claim.kept)
        if (await found(path).catch(() => true)) kept.push(path);
      await writeClaim({ folder, deliveries: [made], staging: null, aside: null, kept }).catch(
        () => undefined,
      );
      return { files, ...(kept.length > 0 && { kept }) };
    } finally {
      await remove(staging);
    }
  };

  const start = async () => {
    await remove(staged);
    for (const name of await NodeFSP.readdir(claims).catch(() => []))
      try {
        const claim = readClaim(await NodeFSP.readFile(NodePath.join(claims, name), "utf8"));
        // With neither there, their drive may not be mounted yet. The next delivery looks again.
        for (const path of [claim.staging, claim.aside])
          if (path && (await found(path))) {
            await writeClaim(await recover(claim));
            break;
          }
      } catch {
        // The next delivery to that folder tries again, and can say what is wrong.
      }
  };
  const started = starts.get(stateDir) ?? start();
  starts.set(stateDir, started);

  /** What a send that was given up left behind. */
  const clearOld = async (beforeMs: number) => {
    for (const name of await NodeFSP.readdir(staged).catch(() => [])) {
      const store = NodePath.join(staged, name);
      const stats = await NodeFSP.stat(store).catch(() => null);
      if (stats && stats.mtimeMs < beforeMs) await remove(store);
    }
  };

  const run = async (
    { principal, ...from }: DeploySender,
    named: string,
    command: DeployCommand,
    nowMs: number,
  ): Promise<ComputeWorkerResult> => {
    await started;
    const checks = command.kind === "deliver" && command.step === "check";
    const folder =
      checks && inHome(named) ? (await NodeFSP.realpath(home)) + named.slice(1) : named;
    if (!validDeployFolder(folder)) throw failure("invalid_request", "roots");
    const store = NodePath.join(staged, fingerprint([principal, folder]));
    if (command.kind === "fetchBlob") {
      const { digest: id, offset } = command;
      const { bytes, ...rest } = await (await openBlobs(store)).chunk(id, offset);
      return { kind: "blob", digest: id, offset, base64: bytes.toString("base64"), ...rest };
    }
    if (command.kind === "stageBlob") {
      const { digest: id, offset, base64, final } = command;
      const blobs = await openBlobs(store);
      await blobs.stage(id, offset, Buffer.from(base64, "base64"), final).catch(async (error) => {
        if (isFull(error)) await remove(store);
        throw error;
      });
      return { kind: "ack" };
    }
    const mine = () => {
      const unpacked = waiting.get(folder);
      if (unpacked?.principal !== principal) return null;
      waiting.delete(folder);
      return unpacked;
    };
    switch (command.step) {
      case "check": {
        await clearOld(nowMs - DAY);
        await check(folder, (await claimOf(folder)).deliveries);
        const running = commands.get(folder);
        return { kind: "folder", path: folder, ...(running !== undefined && { running }) };
      }
      case "unpack": {
        const { digest: id, projectId } = command;
        const blobs = await openBlobs(store);
        // Taken at once: a call repeated after a lost answer sends its own while this one works.
        const archive = `${blobs.path(id)}.${NodeCrypto.randomUUID()}`;
        await NodeFSP.rename(blobs.path(id), archive).catch((error: unknown) => {
          throw isMissing(error) ? failure("snapshot_mismatch", "digest") : error;
        });
        return inTurn(folder, async () => {
          try {
            refuseWhileRunning(folder);
            await unpackBeside(folder, archive, { ...from, projectId }, principal);
            return { kind: "ack" };
          } finally {
            await remove(archive);
          }
        });
      }
      case "swap":
        return inTurn(folder, async () => {
          refuseWhileRunning(folder);
          const unpacked = mine();
          if (!unpacked) throw failure("snapshot_mismatch", "workspace");
          return { kind: "delivered", ...(await swap(folder, unpacked)) };
        });
      case "discard":
        return inTurn(folder, async () => {
          const unpacked = mine();
          if (unpacked) await remove(unpacked.staging);
          await remove(store);
          const { named: heard = [] } = command;
          const claim = await claimOf(folder);
          const kept = claim.kept.filter((path) => !heard.includes(path));
          if (kept.length < claim.kept.length) await writeClaim({ ...claim, kept });
          return { kind: "ack" };
        });
    }
  };

  const hold = (folder: string, jobId: ComputeJobId): CommandHold => ({
    begin: Effect.tryPromise({
      try: () =>
        inTurn(folder, async () => {
          refuseWhileRunning(folder);
          commands.set(folder, jobId);
        }),
      catch: explained,
    }),
    // What a build writes is no change of the user's. One that had to be stopped can be an app
    // with data of theirs.
    end: (stopped) =>
      Effect.promise(() =>
        inTurn(folder, async () => {
          if (!stopped) await adopt(folder).catch(() => undefined);
          commands.delete(folder);
        }),
      ),
  });

  const request = Effect.fn("DeployHost.request")(function* (
    from: DeploySender,
    folder: string,
    command: DeployCommand,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () => run(from, folder, command, now),
      catch: explained,
    });
  });
  return { request, hold };
}
export type DeployHost = ReturnType<typeof deployHost>;
