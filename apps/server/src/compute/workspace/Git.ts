// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share one Git runner.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import { failure } from "../Core.ts";
import { besidePack, linkFile } from "./Blobs.ts";

export interface JobUser {
  readonly uid: number;
  readonly gid: number;
  /** As in `JobAccount`. */
  readonly home?: string;
  /** As in `JobAccount`. */
  readonly temporary?: string | null;
}

export interface GitOptions {
  readonly cwd: string;
  /** The guest supervisor may be privileged, so repository config must run as its owner. */
  readonly user?: JobUser | undefined;
  readonly input?: string | Uint8Array | NodeStream.Readable;
  readonly gitDir?: string;
  /** Replaces the empty environment. Only where a user's own Git settings have to count. */
  readonly env?: NodeJS.ProcessEnv;
  /** Exit codes returned as null instead of failing. */
  readonly allow?: readonly number[];
  readonly timeoutMs?: number;
  readonly onWarning?: (line: string) => void;
  /** Ends the process. */
  readonly signal?: AbortSignal;
}

const outputLimit = 1024 ** 3;

// Nothing is inherited: no credential helper, hook, filesystem monitor, pager or lazy fetch.
const environment = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin",
  HOME: "/nonexistent",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * Enters a folder that jobs can swap for a link, with only the rights of whoever runs this. Started
 * in `/`: a process that root starts in a folder got there with root's rights, and keeps it.
 */
export const inFolder = (
  folder: string,
  command: readonly [string, ...string[]],
): [string, ...string[]] => [
  "sh",
  "-c",
  // No caller allows this code, so it never reads as an answer of the command.
  'cd -- "$0" && [ "$(pwd -P)" = "$0" ] || exit 126; exec "$@"',
  folder,
  ...command,
];

type RunOptions = Omit<GitOptions, "gitDir">;

export async function runTo(
  command: string,
  args: readonly string[],
  {
    cwd,
    user,
    input,
    env = environment,
    allow = [],
    timeoutMs = 10 * 60_000,
    onWarning,
    signal,
  }: RunOptions,
  output: NodeStream.Writable,
): Promise<number> {
  const [file, ...rest] = user ? inFolder(cwd, [command, ...args]) : [command, ...args];
  const child = NodeChildProcess.spawn(file, rest, {
    cwd: user ? "/" : cwd,
    env,
    stdio: "pipe",
    timeout: timeoutMs,
    // A job can stop a child of its own user, and a stopped process never sees SIGTERM.
    killSignal: "SIGKILL",
    ...(signal && { signal }),
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  if (onWarning) NodeReadline.createInterface({ input: child.stderr }).on("line", onWarning);
  else child.stderr.resume();
  const exit = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? -1));
  });
  const feed = NodeStreamPromises.pipeline(
    input instanceof NodeStream.Readable ? input : NodeStream.Readable.from([input ?? ""]),
    child.stdin,
  ).catch(() => undefined);
  const [code] = await Promise.all([exit, NodeStreamPromises.pipeline(child.stdout, output), feed]);
  if (code !== 0 && !allow.includes(code)) throw failure("unavailable", "workspace");
  return code;
}

function gitTo(
  args: readonly string[],
  options: GitOptions,
  output: NodeStream.Writable,
): Promise<number> {
  const { cwd, gitDir } = options;
  return runTo(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.allow=never",
      "-c",
      `safe.directory=${cwd}`,
      ...(gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${cwd}`] : []),
      ...args,
    ],
    options,
    output,
  );
}

export async function git(args: readonly string[], options: GitOptions): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  const code = await gitTo(
    args,
    options,
    new NodeStream.Writable({
      write(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        chunks.push(chunk);
        done(size > outputLimit ? failure("invalid_request", "quota") : null);
      },
    }),
  );
  return code === 0 ? Buffer.concat(chunks) : null;
}

/** The same repository with another index. */
export const withIndex = (options: GitOptions, index: string): GitOptions => ({
  ...options,
  env: { ...environment, GIT_INDEX_FILE: index },
});

/** Commits it makes have this date, so that the same content makes the same commit. */
export const withDate = (options: GitOptions, date: string): GitOptions => ({
  ...options,
  env: { ...environment, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
});

/** Passes on the output until `take` has enough of it. */
export async function gitUntil(
  args: readonly string[],
  options: GitOptions,
  take: (bytes: Buffer) => boolean,
) {
  let enough = false;
  const output = new NodeStream.Writable({
    write(chunk: Buffer, _encoding, done) {
      enough = !take(chunk);
      done(enough ? failure("busy") : null);
    },
  });
  try {
    await gitTo(args, options, output);
  } catch (error) {
    if (!enough) throw error;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function gitText(args: readonly string[], options: GitOptions) {
  const output = await git(args, options);
  if (output === null) return null;
  try {
    return utf8.decode(output);
  } catch {
    throw failure("unsupported_surface", "workspace");
  }
}

export const gitLine = async (args: readonly string[], options: GitOptions) =>
  (await gitText(args, options))?.trimEnd() ?? null;

export const gitRecords = async (args: readonly string[], options: GitOptions) =>
  ((await gitText(args, options)) ?? "").split("\0").filter((record) => record !== "");

/** Sizes of the blobs that exist, and -1 for each other object. */
export const objectSizes = async (args: readonly string[], options: GitOptions) => {
  const format = "--batch-check=%(objectname) %(objecttype) %(objectsize)";
  const sizes = new Map<string, number>();
  for (const line of ((await gitText(["cat-file", format, ...args], options)) ?? "").split("\n")) {
    const [id, type, size] = line.split(" ");
    // A missing object has no size.
    if (id && size) sizes.set(id, type === "blob" ? Number(size) : -1);
  }
  return sizes;
};

/** Which of these files are here. In a repository known to lack some, `cat-file` fails on the first. */
export const presentFiles = async (ids: readonly string[], options: GitOptions) => {
  if (!ids.length) return new Set<string>();
  const args = [
    "rev-list",
    "--objects",
    "--no-walk",
    "--ignore-missing",
    "--missing=allow-any",
    "--stdin",
  ];
  const found = await gitText(args, { ...options, input: `${ids.join("\n")}\n` });
  return new Set((found ?? "").split("\n").map((line) => line.trimEnd()));
};

interface Frames {
  readonly line: () => Promise<string>;
  /** Must be read to its end before the next call. */
  readonly content: (size: number) => AsyncGenerator<Buffer>;
  readonly byte: () => Promise<number | undefined>;
}

const lineLimit = 64 * 1024;

/** Reads a child's output as lines and counted bytes, holding only what has not been used yet. */
export async function readFrames(
  run: (output: NodeStream.Writable) => Promise<unknown>,
  use: (frames: Frames) => Promise<void>,
) {
  const output = new NodeStream.PassThrough();
  const source = output[Symbol.asyncIterator]();
  let rest: Buffer = Buffer.alloc(0);
  const more = async () => {
    const next = await source.next();
    if (next.done) throw failure("unavailable", "workspace");
    return next.value as Buffer;
  };
  const frames: Frames = {
    line: async () => {
      let end = rest.indexOf(10);
      while (end === -1) {
        if (rest.length > lineLimit) throw failure("unavailable", "protocol");
        rest = Buffer.concat([rest, await more()]);
        end = rest.indexOf(10);
      }
      const line = rest.toString("utf8", 0, end);
      rest = rest.subarray(end + 1);
      return line;
    },
    content: async function* (size) {
      for (let left = size; left > 0;) {
        const bytes = rest.length ? rest : await more();
        const part = bytes.subarray(0, left);
        rest = bytes.subarray(part.length);
        left -= part.length;
        yield part;
      }
    },
    byte: async () => {
      if (!rest.length) rest = await more();
      const [byte] = rest;
      rest = rest.subarray(1);
      return byte;
    },
  };
  await Promise.all([
    run(output),
    use(frames).catch((error: unknown) => {
      output.destroy();
      throw error;
    }),
  ]);
}

export async function bytesOf(content: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const bytes of content) chunks.push(bytes);
  return Buffer.concat(chunks);
}

/** Streams blobs by ID, in order. `use` must consume `content`. A missing object fails. */
export async function gitBlobs(
  ids: readonly string[],
  options: GitOptions,
  use: (id: string, size: number, content: AsyncIterable<Buffer>) => Promise<void>,
) {
  if (!ids.length) return;
  await readFrames(
    (output) => gitTo(["cat-file", "--batch"], { ...options, input: ids.join("\n") }, output),
    async ({ line, content, byte }) => {
      for (const id of ids) {
        const header = /^([0-9a-f]+) blob (\d+)$/.exec(await line());
        if (header?.[1] !== id) throw failure("snapshot_mismatch", "digest");
        const size = Number(header[2]);
        await use(id, size, content(size));
        await byte();
      }
    },
  );
}

/**
 * Indexes a pack outside any repository. A large one takes many seconds to go through, so the index
 * stays beside it, as `besidePack` names it.
 */
export async function indexPack(pack: string, objectFormat: "sha1" | "sha256") {
  const { index } = besidePack(pack);
  if (NodeFS.existsSync(index)) return index;
  const made = `${pack}.${NodeCrypto.randomUUID()}.idx`;
  const args = ["index-pack", `--object-format=${objectFormat}`, "-o", made, pack];
  await git(["-c", "pack.writeReverseIndex=false", ...args], { cwd: NodePath.dirname(pack) });
  await NodeFSP.rename(made, index);
  return index;
}

export async function keepIds(pack: string, ids: Iterable<string>) {
  const made = `${pack}.${NodeCrypto.randomUUID()}.ids`;
  await NodeFSP.writeFile(made, [...ids].join("\n"), { mode: 0o600 });
  await NodeFSP.rename(made, besidePack(pack).ids);
}

export async function keptIds(pack: string) {
  const ids = await NodeFSP.readFile(besidePack(pack).ids, "utf8").catch(() => null);
  return ids === null ? null : new Set(ids.split("\n").filter(Boolean));
}

/** The ids of what a pack outside any repository holds. */
export async function packedObjects(pack: string, objectFormat: "sha1" | "sha256") {
  const kept = await keptIds(pack);
  if (kept) return kept;
  const options = { cwd: NodePath.dirname(pack) };
  const format = `--object-format=${objectFormat}`;
  const index = await indexPack(pack, objectFormat);
  const input = NodeFS.createReadStream(index);
  const listed = await gitText(["show-index", format], { ...options, input });
  return new Set((listed ?? "").split("\n").flatMap((line) => line.split(" ", 2)[1] ?? []));
}

/** Adds a pack to the repository in `directory`. Its index is made the first time only. */
export async function addPack(directory: string, pack: string) {
  const folder = NodePath.join(directory, ".git", "objects", "pack");
  const { index } = besidePack(pack);
  if (!NodeFS.existsSync(index)) {
    const input = NodeFS.createReadStream(pack);
    const made = await gitLine(["index-pack", "--stdin", "--promisor"], { cwd: directory, input });
    await linkFile(NodePath.join(folder, `pack-${made?.split("\t")[1]}.idx`), index);
    return;
  }
  // An index ends with the checksum of its pack, which names both, and then its own.
  const format = await gitLine(["rev-parse", "--show-object-format"], { cwd: directory });
  const length = format === "sha256" ? 32 : 20;
  const name = (await NodeFSP.readFile(index)).subarray(-2 * length, -length).toString("hex");
  const at = NodePath.join(folder, `pack-${name}`);
  await NodeFSP.writeFile(`${at}.promisor`, "");
  await linkFile(pack, `${at}.pack`);
  await linkFile(index, `${at}.idx`);
}

/** Writes the objects with these ids to `file` as one pack. */
export async function packObjects(ids: readonly string[], options: GitOptions, file: string) {
  await gitTo(
    ["pack-objects", "--stdout", "--threads=1", "--delta-base-offset", "-q"],
    { ...options, input: `${ids.join("\n")}\n` },
    NodeFS.createWriteStream(file, { mode: 0o600 }),
  );
}
