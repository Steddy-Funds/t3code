// oxlint-disable effecttsgo/node-builtin-import -- This runs in the standalone guest beside the supervisor.
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { historyLimit, present } from "./Base.ts";
import { git, gitRecords, gitText, runTo, type GitOptions } from "./Git.ts";
import type { WorkspaceBase } from "./Manifest.ts";
import { sandboxPolicy } from "./Policy.ts";
import { readFiles } from "./Reader.ts";
import { headEntries, indexEntries, type RootState } from "./Tree.ts";

/** In `.git`: what a snapshot has, and what Git writes there by itself. */
const usualFiles =
  /^\.git\/(?:HEAD|ORIG_HEAD|FETCH_HEAD|COMMIT_EDITMSG|config|description|index|packed-refs|shallow|gc\.log|branches|info|info\/refs|hooks|hooks\/[^/]+\.sample|(?:logs|objects|refs)(?:\/.*)?)$/s;
/** The two of `core` hide new files from Git, so no snapshot has them. */
const usualSettings =
  /^(?:core\.(?!ignorecase$|excludesfile$)|(?:extensions|user|branch|remote\.withheld)\.)/;
const savedRefs = /^refs\/(?:heads\/|stash$)/;

const isWithheld = (path: string) => sandboxPolicy(path) === "withheld";

async function checkFiles(options: GitOptions, { commit, git, withheld }: RootState) {
  if (!withheld.length) return true;
  const head = commit ? await headEntries(commit, options) : null;
  const index = git ? await indexEntries(options) : null;
  const asCommitted = withheld.every((path) => {
    const [before, now] = [head?.get(path), index?.get(path)];
    return now?.skipped && now.object === before?.object && now.mode === before.mode;
  });
  let here = 0;
  if (asCommitted)
    await readFiles(
      options.cwd,
      options.user,
      // Only whether it is there matters, not what is in it.
      withheld.map((path) => ({ path, limit: -1 })),
      async (_request, { kind }) => {
        if (kind !== "missing") here++;
      },
    );
  return asCommitted && !here;
}

async function find({ cwd, user }: GitOptions, args: readonly string[]) {
  const chunks: Buffer[] = [];
  const output = new NodeStream.Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  await runTo("find", ["-P", ...args], { cwd, user }, output);
  return Buffer.concat(chunks).toString("utf8").split("\0").filter(Boolean);
}

const gitFiles = (options: GitOptions) =>
  find(options, [".git", "-mindepth", "1", "-maxdepth", "2", "-print0"]);

/** What Git passes over without a word: folders closed to it, and repositories in tracked folders. */
async function checkPassedOver(options: GitOptions, { git: tracked }: RootState) {
  const closed = ["-type", "d", "(", "!", "-readable", "-o", "!", "-executable", ")"];
  const hits = ["(", ...closed, "-o", "-path", "./*/.git", ")", "-prune", "-printf", "%P\\0"];
  const found = await find(options, [".", ...hits]);
  if (!found.length || !tracked) return !found.length;
  const input = found.join("\0") + "\0";
  // It fails for a path in a submodule.
  const ignored = await git(["check-ignore", "-z", "--stdin"], {
    ...options,
    input,
    allow: [1, 128],
  });
  return ignored?.toString("utf8") === input;
}

/** Every commit made since `start`, also one no branch has any more, and the files in them. */
async function checkCommits(
  options: GitOptions,
  { commit }: RootState,
  base: WorkspaceBase,
  start: string | null,
) {
  const list = async (...args: string[]) =>
    ((await gitText(["rev-list", ...args], options)) ?? "").split("\n").filter(Boolean);
  const without = (ids: string[]) => (ids.length ? ["--not", ...ids] : []);
  const head = commit ? [commit] : [];
  const beside = (base.beside?.refs ?? []).map((ref) => ref.commit);
  const before = without(await present([start], options));
  const made = await list("--reflog", "--branches", ...head, ...beside, ...before);
  if (!made.length) return true;
  const saved = new Set([
    ...(commit ? await list(`--max-count=${historyLimit}`, commit) : []),
    ...(beside.length
      ? await list(...beside, ...without(await present([commit, start], options)))
      : []),
  ]);
  if (!made.every((id) => saved.has(id))) return false;
  const changed = [
    "log",
    "-z",
    "--format=",
    "--name-only",
    "-c",
    "--no-renames",
    "--diff-filter=d",
  ];
  const paths = await gitRecords([...changed, ...head, ...beside, ...before], options);
  return !paths.some((path) => isWithheld(path.trimStart()));
}

/**
 * Refuses unless `base` and a snapshot's entries have everything in a folder that Git doesn't ignore
 * and the commit it began with doesn't have. Whatever it doesn't know counts as not saved.
 */
export async function checkWhole(
  options: GitOptions,
  state: RootState,
  base: WorkspaceBase | undefined,
  start: string | null,
) {
  const whole =
    base &&
    !base.beside?.left &&
    (await checkFiles(options, state)) &&
    (await checkPassedOver(options, state)) &&
    (!state.git ||
      ((await gitFiles(options)).every((path) => usualFiles.test(path)) &&
        (await gitRecords(["config", "--local", "--name-only", "-z", "--list"], options)).every(
          (name) => usualSettings.test(name),
        ) &&
        ((await gitText(["for-each-ref", "--format=%(refname)"], options)) ?? "")
          .split("\n")
          .every((name) => !name || savedRefs.test(name)) &&
        (await checkCommits(options, state, base, start))));
  if (!whole) throw failure("unsupported_surface", "workspace");
}
