import { failure } from "../Core.ts";
import { readFrames, runTo, type JobUser } from "./Git.ts";

export interface FileStats {
  readonly signature: string;
  readonly changedAtMs: number;
  readonly readAtMs: number;
  readonly hardLinked: boolean;
}

export type Found =
  | { readonly kind: "missing" | "same" | "busy" | "denied" | "special" }
  | { readonly kind: "directory"; readonly empty: boolean }
  | ({ readonly kind: "symlink"; readonly destination: string } & FileStats)
  | ({ readonly kind: "large"; readonly size: number } & FileStats)
  | ({ readonly kind: "file"; readonly size: number; readonly executable: boolean } & FileStats);

export interface FileRequest {
  readonly path: string;
  /** Answers `same` instead of sending content when the file still has this signature. */
  readonly known?: string | undefined;
  /** Answers `large` instead of sending content when the file has more bytes. */
  readonly limit?: number | undefined;
}

// Runs as the job's user. A sandbox may let a job link a file only root can read into its own
// folder, so no path in a root is ever opened with the supervisor's rights.
const script = `
"use strict";
const fs = require("node:fs"), path = require("node:path");
const root = process.argv[1];
const write = (data) => {
  for (let at = 0; at < data.length; ) at += fs.writeSync(1, data, at);
};
const send = (header) => write(Buffer.from(JSON.stringify(header) + "\\n"));
const sign = (s) => [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(":");
const linked = fs.existsSync("/proc/self/fd");
const parents = new Map();
const real = (folder) => {
  if (!parents.has(folder)) {
    let found = null;
    try { found = fs.realpathSync(folder); } catch (error) {
      // What is in a folder of another user is there, and must not count as deleted.
      if (error.code === "EACCES") throw error;
    }
    parents.set(folder, found === folder);
  }
  return parents.get(folder);
};
const chunk = Buffer.alloc(1 << 18);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const read = (file, known, limit) => {
  if (!real(path.dirname(file))) return send({ kind: "missing" });
  const readAtMs = Date.now();
  const stats = fs.lstatSync(file, { bigint: true });
  if (stats.isDirectory())
    return send({ kind: "directory", empty: fs.readdirSync(file).length === 0 });
  const signature = sign(stats);
  if (signature === known) return send({ kind: "same" });
  const base = { signature, readAtMs, changedAtMs: Number(stats.ctimeMs) };
  if (stats.isSymbolicLink())
    return send({ ...base, kind: "symlink", destination: fs.readlinkSync(file), hardLinked: false });
  if (!stats.isFile()) return send({ kind: "special" });
  const hardLinked = stats.nlink > 1n;
  if (stats.size > limit) return send({ ...base, kind: "large", size: Number(stats.size), hardLinked });
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    // The descriptor must be the file that was checked, not one swapped in under the same name.
    if (
      sign(fs.fstatSync(fd, { bigint: true })) !== signature ||
      (linked && fs.readlinkSync("/proc/self/fd/" + fd) !== file)
    )
      return send({ kind: "busy" });
    const size = Number(stats.size);
    const executable = (stats.mode & 0o100n) !== 0n;
    send({ ...base, kind: "file", size, executable, hardLinked });
    let whole = true;
    for (let left = size; left > 0; ) {
      let count = 0;
      if (whole) try { count = fs.readSync(fd, chunk, 0, Math.min(left, chunk.length), null); } catch {}
      if (!count) {
        whole = false;
        count = Math.min(left, chunk.length);
        chunk.fill(0, 0, count);
      }
      write(chunk.subarray(0, count));
      left -= count;
    }
    whole = whole && sign(fs.fstatSync(fd, { bigint: true })) === signature;
    write(Buffer.from(whole ? "+" : "-"));
  } finally {
    fs.closeSync(fd);
  }
};
const kinds = { ENOENT: "missing", ENOTDIR: "missing", ELOOP: "busy", EACCES: "denied", EPERM: "denied" };
for (const { path: name, known, limit } of JSON.parse(fs.readFileSync(0, "utf8"))) {
  try {
    read(path.join(root, name), known, limit);
  } catch (error) {
    if (!Object.hasOwn(kinds, error.code)) throw error;
    send({ kind: kinds[error.code] });
  }
}
`;

/**
 * Reads files below `root` with the job user's rights, in order. `use` must consume `content`,
 * which fails as busy when the file changed while it was read.
 */
export async function readFiles<Request extends FileRequest>(
  root: string,
  user: JobUser | undefined,
  requests: readonly Request[],
  use: (request: Request, found: Found, content: AsyncIterable<Buffer>) => Promise<void>,
) {
  if (!requests.length) return;
  const input = JSON.stringify(requests.map(({ path, known, limit }) => ({ path, known, limit })));
  await readFrames(
    (output) => runTo(process.execPath, ["-e", script, root], { cwd: "/", user, input }, output),
    async ({ line, content, byte }) => {
      const checked = async function* (size: number) {
        yield* content(size);
        if ((await byte()) !== 43) throw failure("busy", "workspace");
      };
      const nothing = async function* () {};
      for (const request of requests) {
        const found = JSON.parse(await line()) as Found;
        if (found.kind === "busy") throw failure("busy", "workspace");
        if (found.kind === "special") throw failure("unsupported_surface", "workspace");
        await use(request, found, found.kind === "file" ? checked(found.size) : nothing());
      }
    },
  );
}
