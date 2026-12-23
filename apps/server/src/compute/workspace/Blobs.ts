// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share one content store.
import type { ComputeDigest, ComputeWorkspaceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { digest, failure } from "../Core.ts";

export const sizeLimit = 2 * 1024 ** 3;
/** Raw bytes per frame: base64 of this stays within COMPUTE_CHUNK_MAX_BASE64. */
export const chunkBytes = 192 * 1024;
/** Small blobs in one. Both sides hold a few of these in memory, and a cut line costs no more. */
export const joinedLimit = { count: 2_000, bytes: 8 * 1024 ** 2 };

export interface Blobs {
  readonly path: (id: ComputeDigest) => string;
  readonly size: (id: ComputeDigest) => Promise<number | null>;
  /** Whether it is here. If so, it counts as new again for `retain`. */
  readonly renew: (id: ComputeDigest) => Promise<boolean>;
  readonly put: (bytes: Uint8Array) => Promise<ComputeDigest>;
  /** Publishes what `write` produced. A different expected digest is a changed source. */
  readonly create: (
    write: (path: string) => Promise<void>,
    expected?: ComputeDigest,
  ) => Promise<{ digest: ComputeDigest; sizeBytes: number }>;
  /** Reads and verifies the whole blob. */
  readonly read: (id: ComputeDigest) => Promise<Buffer>;
  readonly verify: (id: ComputeDigest) => Promise<void>;
  /** Cuts a blob into blobs of these sizes. Only `synced` ones are safe from a crash of the machine. */
  readonly split: (id: ComputeDigest, sizes: readonly number[], how?: "synced") => Promise<void>;
  /** One blob of the small ones among `ids`, as far as it has room. The size of any other is null. */
  readonly join: (
    ids: readonly ComputeDigest[],
  ) => Promise<{ digest: ComputeDigest; sizes: Array<number | null> }>;
  readonly stream: (id: ComputeDigest) => AsyncIterable<Buffer>;
  readonly chunk: (
    id: ComputeDigest,
    offset: number,
  ) => Promise<{ bytes: Buffer; final: boolean; total: number }>;
  /** Chunks may come in any order, but the final one last: it checks the whole. */
  readonly stage: (
    id: ComputeDigest,
    offset: number,
    bytes: Uint8Array,
    final: boolean,
  ) => Promise<void>;
  /** Removes everything else, or only what is older than `beforeMs`. What `besidePack` names stays with its pack. */
  readonly retain: (ids: ReadonlySet<ComputeDigest>, beforeMs?: number) => Promise<void>;
}

/** Made from a pack once, since a large one takes many seconds: the ids of what it holds, and its index. */
export const besidePack = (pack: string) => ({ ids: `${pack}.ids`, index: `${pack}.idx` });

/** Neither name may be written to afterwards. */
export const linkFile = (from: string, to: string) =>
  NodeFSP.link(from, to).catch(async (error: unknown) => {
    if (isMissing(error)) throw error;
    // Not every file system has links.
    await NodeFSP.copyFile(from, `${to}.part`);
    await NodeFSP.rename(`${to}.part`, to);
  });

export const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export async function hashFile(path: string): Promise<ComputeDigest> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function readChunk(path: string, total: number, offset: number) {
  const bytes = Buffer.alloc(Math.min(chunkBytes, total - offset));
  const file = await NodeFSP.open(path, "r");
  try {
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    if (bytesRead !== bytes.length) throw failure("snapshot_mismatch", "digest");
  } finally {
    await file.close();
  }
  return { bytes, final: offset + bytes.length === total };
}

/** Writes one part of a file at its place, and with `end` cuts the file off there. */
export async function writeChunk(path: string, offset: number, bytes: Uint8Array, end?: number) {
  const { O_CREAT, O_WRONLY } = NodeFS.constants;
  const file = await NodeFSP.open(path, O_CREAT | O_WRONLY, 0o600);
  try {
    for (let at = 0; at < bytes.length;)
      at += (await file.write(bytes, at, bytes.length - at, offset + at)).bytesWritten;
    if (end !== undefined) await file.truncate(end);
  } finally {
    await file.close();
  }
}

/** Where a workspace keeps its content, within the worker's own folder. */
export const workspaceFolder = (id: ComputeWorkspaceId) => NodePath.join("workspaces", digest(id));
const partialOf = (path: string) => `${path}.part`;
/** The file that `stage` fills until its final chunk, within the worker's own folder. */
export const partialPath = (id: ComputeWorkspaceId, blob: ComputeDigest) =>
  partialOf(NodePath.join(workspaceFolder(id), "blobs", blob));

/** A caller that gave up leaves its write running, so a retry waits for it here. */
const stages = new Map<string, Promise<void>>();

/** Content-addressed files, visible only once complete and verified. */
export async function openBlobs(directory: string): Promise<Blobs> {
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const path = (id: ComputeDigest) => NodePath.join(directory, id);
  const publish = async (temporary: string, id: ComputeDigest) => {
    const file = await NodeFSP.open(temporary, "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    await NodeFSP.rename(temporary, path(id));
  };
  const size = async (id: ComputeDigest) => {
    try {
      return (await NodeFSP.stat(path(id))).size;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };
  const renew = async (id: ComputeDigest) => {
    try {
      const now = DateTime.toDateUtc(DateTime.nowUnsafe());
      await NodeFSP.utimes(path(id), now, now);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  };
  const verify = async (id: ComputeDigest) => {
    if ((await size(id)) === null || (await hashFile(path(id))) !== id)
      throw failure("snapshot_mismatch", "digest");
  };
  const create: Blobs["create"] = async (write, expected) => {
    const temporary = NodePath.join(directory, `${NodeCrypto.randomUUID()}.part`);
    try {
      await write(temporary);
      const id = await hashFile(temporary);
      if (expected !== undefined && id !== expected) throw failure("busy", "workspace");
      const { size: sizeBytes } = await NodeFSP.stat(temporary);
      await publish(temporary, id);
      return { digest: id, sizeBytes };
    } finally {
      await NodeFSP.rm(temporary, { force: true });
    }
  };
  const stage: Blobs["stage"] = async (id, offset, bytes, final) => {
    if ((await size(id)) !== null) return;
    const end = offset + bytes.length;
    if (end > sizeLimit) throw failure("invalid_request", "quota");
    const partial = partialOf(path(id));
    await writeChunk(partial, offset, bytes, final ? end : undefined);
    if (!final) return;
    if ((await hashFile(partial)) !== id) {
      await NodeFSP.rm(partial, { force: true });
      throw failure("snapshot_mismatch", "digest");
    }
    await publish(partial, id);
  };
  const read = async (id: ComputeDigest) => {
    const bytes = (await size(id)) === null ? null : await NodeFSP.readFile(path(id));
    if (!bytes || digest(bytes) !== id) throw failure("snapshot_mismatch", "digest");
    return bytes;
  };
  const put: Blobs["put"] = async (bytes) => {
    const id = digest(bytes);
    if (!(await renew(id)))
      await create((temporary) => NodeFSP.writeFile(temporary, bytes, { mode: 0o600 }), id);
    return id;
  };
  return {
    path,
    size,
    renew,
    read,
    verify,
    create,
    split: async (id, sizes, how) => {
      const whole = await read(id);
      let end = 0;
      const pieces = sizes.map((length) => whole.subarray(end, (end += length)));
      if (end !== whole.length) throw failure("invalid_request", "digest");
      const write = async (piece: Buffer) => {
        const temporary = NodePath.join(directory, `${NodeCrypto.randomUUID()}.part`);
        await NodeFSP.writeFile(temporary, piece, { mode: 0o600 });
        // Synced, thousands of small files each wait for the disk.
        if (how === "synced") await publish(temporary, digest(piece));
        else await NodeFSP.rename(temporary, path(digest(piece)));
      };
      for (let at = 0; at < pieces.length; at += 16)
        await Promise.all(pieces.slice(at, at + 16).map(write));
    },
    join: async (ids) => {
      const pieces: Buffer[] = [];
      const sizes: Array<number | null> = [];
      let left = joinedLimit.bytes;
      for (const id of ids) {
        const length = await size(id);
        const fits = length !== null && length <= Math.min(chunkBytes, left);
        sizes.push(fits ? length : null);
        if (!fits) continue;
        pieces.push(await read(id));
        left -= length;
      }
      return { digest: await put(Buffer.concat(pieces)), sizes };
    },
    stream: (id) => NodeFS.createReadStream(path(id)),
    put,
    chunk: async (id, offset) => {
      const total = await size(id);
      if (total === null || offset > total) throw failure("not_found", "digest");
      return { ...(await readChunk(path(id), total, offset)), total };
    },
    stage: (id, ...chunk) => {
      const key = path(id);
      const next = (stages.get(key) ?? Promise.resolve()).then(() => stage(id, ...chunk));
      const settled = next
        .catch(() => undefined)
        .then(() => {
          if (stages.get(key) === settled) stages.delete(key);
        });
      stages.set(key, settled);
      return next;
    },
    retain: async (ids, beforeMs = Infinity) => {
      for (const name of await NodeFSP.readdir(directory)) {
        if (ids.has(name.replace(/\.id[sx]$/, ""))) continue;
        const file = NodePath.join(directory, name);
        const stats = await NodeFSP.stat(file).catch(() => null);
        if (stats && stats.mtimeMs < beforeMs) await NodeFSP.rm(file, { force: true });
      }
    },
  };
}
