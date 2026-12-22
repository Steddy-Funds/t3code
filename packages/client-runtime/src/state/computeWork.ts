import type { ComputeCommitProblem, ComputeCommits, ComputeWork } from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

export const shortCommit = (id: string) => id.slice(0, 7);

/** The commits are fine then. Only the branch can't take them. */
const isTakenBranch = (rule: ComputeCommitProblem["rule"]) =>
  rule === "diverged" || rule === "checked_out";

export const COMMIT_PROMPT = "Commit your changes.";
export const pullRequestPrompt = (branch: string) => `Open a pull request for \`${branch}\`.`;

/** Asks the agent to change its commits so that all of them can leave the sandbox. */
function fixCommitsPrompt({ base, problems }: Pick<ComputeCommits, "base" | "problems">): string {
  const again = problems.find(({ rule }) => rule === "history" || rule === "invalid_object");
  if (again) {
    const start = again.rule === "history" ? again.commit : base;
    // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt sent to the agent
    return `Your commits can't leave the sandbox as they are. Run \`git reset --soft ${start}\` and commit the work again with normal Git commands.`;
  }
  if (problems.some(({ rule }) => rule === "too_many")) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt sent to the agent
    return `At most 100 commits can leave the sandbox at once. Squash yours, for example with \`git rebase -i ${base}\`.`;
  }
  return [
    "These changes can't leave the sandbox:",
    ...problems.map(
      ({ rule, commit, path }) =>
        `- ${path === undefined ? "a file" : JSON.stringify(path)} in commit ${shortCommit(commit)} (${rule.replaceAll("_", " ")})`,
    ),
    "Take them out of those commits themselves, for example with fixup commits and `git rebase -i --autosquash`. A later commit on top does not help.",
  ].join("\n");
}

/** `github.com`, of a remote given as `host/owner/repository`. A remote on disk is named by its folder. */
export const gitHost = (remote: string) => {
  const parts = remote.split("/").filter(Boolean);
  return (/^([/.~]|[a-z]:|file:)/i.test(remote) ? parts.at(-1) : parts[0]) ?? remote;
};

/** What opens the list of commits, or null while the sandbox has none to bring out. */
export function computeWorkLabel(
  { newCommits: count, branch, branchState, remote }: ComputeWork,
  resolve: M,
): string | null {
  if (count === 0)
    return remote !== null && branchState === "here" ? resolve(msg`Push ${{ branch }}…`) : null;
  return remote === null
    ? resolve(
        msg`${plural({ count }, { one: part`Get ${{ count }} commit…`, other: part`Get ${{ count }} commits…` })}`,
      )
    : resolve(
        msg`${plural({ count }, { one: part`Push ${{ count }} commit…`, other: part`Push ${{ count }} commits…` })}`,
      );
}

/** Where the list of commits stands, with the branch name as typed so far. */
export function computeCommitsState(
  found: ComputeCommits | null,
  typed: string | null,
  { named, remote = null }: Partial<Pick<ComputeWork, "named" | "remote">>,
) {
  const branch = (typed ?? found?.branch ?? "").trim();
  const taken = found?.problems.some(({ rule }) => isTakenBranch(rule)) ?? false;
  return {
    branch,
    /** The thread keeps the branch its first commits came out on. */
    fixed: found?.applied === true || (named === true && !taken),
    blocked:
      found === null ||
      branch === "" ||
      (found.problems.length > 0 && (!taken || branch === found.branch)),
    /** Nothing is left to bring or push. */
    settled:
      found !== null &&
      found.commits.length === 0 &&
      found.problems.length === 0 &&
      (found.pushed === true || remote === null || !found.applied),
  };
}

export interface ComputeCommitsNotice {
  readonly tone: "warning" | "info";
  readonly title: string;
  readonly lines: readonly string[];
  /** The Git server's own words. */
  readonly output?: string;
  /** What the agent can be asked to do about it. */
  readonly ask?: { readonly label: string; readonly prompt: string };
  readonly signedOut?: true;
}

/** Why the commits can't go as they are, or go to another branch, with the way on. */
export function computeCommitsNotice(
  found: ComputeCommits,
  remote: string | null,
  machine: string,
  resolve: M,
): ComputeCommitsNotice | null {
  const [problem] = found.problems;
  if (problem) return problemNotice(problem, found, resolve);
  if (found.pushProblem) {
    const { kind, message } = found.pushProblem;
    const git = remote === null ? "Git" : gitHost(remote);
    return {
      tone: "warning",
      title:
        kind === "refused"
          ? resolve(msg`${{ git }} refused the push`)
          : kind === "signed_out"
            ? resolve(msg`${{ machine }} can’t sign in to ${{ git }}`)
            : resolve(msg`${{ machine }} can’t reach ${{ git }}`),
      lines: [resolve(msg`The branch is on ${{ machine }}.`)],
      ...(kind === "refused" ? { output: message } : {}),
      ...(kind === "signed_out" ? { signedOut: true } : {}),
    };
  }
  if (!found.instead) return null;
  return {
    tone: "info",
    title:
      found.instead.reason === "diverged"
        ? resolve(msg("These commits replace ones already brought"))
        : resolve(msg("The thread’s branch is checked out")),
    lines: [
      resolve(
        msg`The earlier branch stays as it is. These commits go to ${{ branch: found.branch }}.`,
      ),
    ],
  };
}

function problemNotice(
  { rule, path, commit, count, savedValue, savedValueRetired }: ComputeCommitProblem,
  found: ComputeCommits,
  resolve: M,
): ComputeCommitsNotice {
  const file = path ?? resolve(msg("A file"));
  const inCommit = resolve(msg`It is in commit ${{ commit: shortCommit(commit) }}.`);
  const held = savedValueRetired
    ? resolve(msg`It holds ${{ name: savedValue }}, a saved value that was removed or replaced.`)
    : resolve(msg`It holds the saved value ${{ name: savedValue }}.`);
  const [title, detail, label] = (() => {
    switch (rule) {
      case "diverged":
        return [
          resolve(msg`${{ branch: found.branch }} has other commits`),
          resolve(msg("Choose another name.")),
        ];
      case "checked_out":
        return [
          resolve(msg`${{ branch: found.branch }} is checked out`),
          resolve(msg("Choose another name.")),
        ];
      case "too_many":
        return [
          count === undefined
            ? resolve(msg("More than 100 commits"))
            : resolve(msg`${{ count }} commits`),
          resolve(msg("At most 100 go at once.")),
          resolve(msg("Ask the agent to squash them")),
        ];
      case "submodule":
        return [
          resolve(msg("Submodule changes can’t be brought here")),
          file,
          resolve(msg("Ask the agent to undo it")),
        ];
      case "lfs_pointer":
        return [
          resolve(msg("New LFS files can’t be brought here")),
          file,
          resolve(msg("Ask the agent to undo it")),
        ];
      case "history":
      case "invalid_object":
        return [
          resolve(msg("These commits can’t be brought here")),
          rule === "history"
            ? resolve(msg("They no longer build on the commit the sandbox started from."))
            : resolve(msg("Git’s own check refuses them.")),
          resolve(msg("Ask the agent to make them again")),
        ];
      default:
        return [
          resolve(msg`${{ file }} can’t leave the sandbox`),
          savedValue ? `${held} ${inCommit}` : inCommit,
          resolve(msg("Ask the agent to take it out")),
        ];
    }
  })();
  const more = isTakenBranch(rule) ? 0 : found.problems.length - 1;
  return {
    tone: "warning",
    title,
    lines: [
      detail,
      ...(more > 0
        ? [
            resolve(
              msg`${plural({ count: more }, { one: part`And ${{ count: more }} more like it.`, other: part`And ${{ count: more }} more like it.` })}`,
            ),
          ]
        : []),
    ],
    ...(label === undefined ? {} : { ask: { label, prompt: fixCommitsPrompt(found) } }),
  };
}
