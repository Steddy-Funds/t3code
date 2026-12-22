// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share one Git runner.
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import { failure } from "../Core.ts";

export interface JobUser {
  readonly uid: number;
  readonly gid: number;
}

export interface GitOptions {
  readonly cwd: string;
  /** The guest supervisor may be privileged, so repository config must run as its owner. */
  readonly user?: JobUser | undefined;
  readonly input?: string | Uint8Array | NodeStream.Readable;
  readonly gitDir?: string;
  /** Replaces the empty environment. Only for asking a user's own Git about their settings. */
  readonly env?: NodeJS.ProcessEnv;
  /** Exit codes returned as null instead of failing. */
  readonly allow?: readonly number[];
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

type RunOptions = Pick<GitOptions, "cwd" | "user" | "input" | "env" | "allow">;

export async function runTo(
  command: string,
  args: readonly string[],
  { cwd, user, input, env = environment, allow = [] }: RunOptions,
  output: NodeStream.Writable,
): Promise<number> {
  const child = NodeChildProcess.spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 10 * 60_000,
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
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

export function gitTo(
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

/** Reads blobs by ID, in order. A missing object fails. */
export async function gitBlobs(
  ids: readonly string[],
  options: GitOptions,
  use: (id: string, bytes: Buffer) => Promise<void>,
) {
  for (let start = 0; start < ids.length; start += 256) {
    const batch = ids.slice(start, start + 256);
    const output = await git(["cat-file", "--batch"], { ...options, input: batch.join("\n") });
    let at = 0;
    for (const id of batch) {
      const line = output?.indexOf(10, at) ?? -1;
      const header = /^([0-9a-f]+) blob (\d+)$/.exec(output?.toString("latin1", at, line) ?? "");
      if (!output || line < 0 || !header || header[1] !== id)
        throw failure("snapshot_mismatch", "digest");
      const size = Number(header[2]);
      await use(id, output.subarray(line + 1, line + 1 + size));
      at = line + 1 + size + 1;
    }
  }
}
