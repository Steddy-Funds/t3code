// oxlint-disable effecttsgo/node-builtin-import -- Content is streamed from a child that has only the job's rights.
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { runTo, type JobUser } from "./Git.ts";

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
  | ({ readonly kind: "file"; readonly size: number; readonly executable: boolean } & FileStats);

export interface FileRequest {
  readonly path: string;
  /** Answers `same` instead of sending content when the file still has this signature. */
  readonly known?: string | undefined;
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
    try { found = fs.realpathSync(folder); } catch {}
    parents.set(folder, found === folder);
  }
  return parents.get(folder);
};
const chunk = Buffer.alloc(1 << 18);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const read = (file, known) => {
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
    send({ ...base, kind: "file", size, executable, hardLinked: stats.nlink > 1n });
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
for (const { path: name, known } of JSON.parse(fs.readFileSync(0, "utf8"))) {
  try {
    read(path.join(root, name), known);
  } catch (error) {
    if (!Object.hasOwn(kinds, error.code)) throw error;
    send({ kind: kinds[error.code] });
  }
}
`;

const headerLimit = 64 * 1024;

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
  const input = JSON.stringify(requests.map(({ path, known }) => ({ path, known })));
  const output = new NodeStream.PassThrough();
  const consume = async () => {
    const source = output[Symbol.asyncIterator]();
    let rest: Buffer = Buffer.alloc(0);
    const more = async () => {
      const next = await source.next();
      if (next.done) throw failure("unavailable", "workspace");
      return next.value as Buffer;
    };
    const header = async (): Promise<Found> => {
      let end = rest.indexOf(10);
      while (end === -1) {
        if (rest.length > headerLimit) throw failure("unavailable", "protocol");
        rest = Buffer.concat([rest, await more()]);
        end = rest.indexOf(10);
      }
      const line = rest.toString("utf8", 0, end);
      rest = rest.subarray(end + 1);
      return JSON.parse(line) as Found;
    };
    const content = async function* (size: number) {
      for (let left = size; left > 0;) {
        const bytes = rest.length ? rest : await more();
        const part = bytes.subarray(0, left);
        rest = bytes.subarray(part.length);
        left -= part.length;
        yield part;
      }
      if (!rest.length) rest = await more();
      const whole = rest[0] === 43;
      rest = rest.subarray(1);
      if (!whole) throw failure("busy", "workspace");
    };
    const nothing = async function* () {};
    for (const request of requests) {
      const found = await header();
      if (found.kind === "busy") throw failure("busy", "workspace");
      if (found.kind === "denied") throw failure("denied", "roots");
      if (found.kind === "special") throw failure("unsupported_surface", "workspace");
      await use(request, found, found.kind === "file" ? content(found.size) : nothing());
    }
  };
  const run = runTo(process.execPath, ["-e", script, root], { cwd: "/", user, input }, output);
  await Promise.all([
    run,
    consume().catch((error: unknown) => {
      output.destroy();
      throw error;
    }),
  ]);
}
