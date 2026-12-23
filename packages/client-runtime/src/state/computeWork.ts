import type {
  ComputeBindingStatus,
  ComputeCommitProblem,
  ComputeCommits,
  ComputeLeftOut,
  ComputeReturnResult,
  ComputeWork,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

import {
  computeFailureOf,
  computeLeftOutFile,
  computeLeftOutLabel,
  computeLeftOutNames,
  computeWithheldLabel,
} from "./compute.ts";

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

/** Where the list of commits stands, with the branch name and the commit message as typed so far. */
export function computeCommitsState(
  found: ComputeCommits | null,
  typed: string | null,
  { named, remote = null }: Partial<Pick<ComputeWork, "named" | "remote">>,
  typedMessage: string,
) {
  const branch = (typed ?? found?.branch ?? "").trim();
  const taken = found?.problems.some(({ rule }) => isTakenBranch(rule)) ?? false;
  const goes = (found?.uncommitted ?? 0) - (found?.leftOut?.count ?? 0);
  const message = goes > 0 ? typedMessage.trim() : "";
  return {
    branch,
    /** How many uncommitted files a message commits. */
    goes,
    /** What is uncommitted goes along as a commit with it, or stays behind without one. */
    message,
    /** The thread keeps the branch its first commits came out on. */
    fixed: found?.applied === true || (named === true && !taken),
    blocked:
      found === null ||
      branch === "" ||
      (found.problems.length > 0 && (!taken || branch === found.branch)),
    /** Nothing is left to bring or push. */
    settled:
      found !== null &&
      message === "" &&
      found.commits.length === 0 &&
      found.problems.length === 0 &&
      (found.pushed === true || remote === null || !found.applied),
  };
}

/** The uncommitted files that no message commits. */
export const computeCantCommitLabel = (leftOut: ComputeLeftOut, resolve: M) =>
  resolve(msg`Can’t be committed: ${{ files: computeLeftOutNames(leftOut, resolve) }}`);
/** The same files, once a message has committed the others. */
export const computeNotCommittedLabel = (leftOut: ComputeLeftOut, resolve: M) =>
  resolve(msg`Stayed in the sandbox: ${{ files: computeLeftOutNames(leftOut, resolve) }}`);

export type ComputeReturnRefusal =
  | Exclude<ComputeReturnResult, { readonly kind: "returned" }>
  /** `inFolder` if the thread's own worktree was the trouble. */
  | { readonly kind: "failed"; readonly inFolder: boolean };
type ComputeReturnClash = Extract<ComputeReturnResult, { readonly kind: "clash" }>;

/** A failure that can come again each time, or null for one that a person can wait out. */
export function computeReturnFailure(error: unknown): ComputeReturnRefusal | null {
  const failure = computeFailureOf(error);
  switch (failure?.code) {
    case undefined:
    case "busy":
    case "denied":
    case "stale_binding":
    case "request_conflict":
      return null;
    default:
      return { kind: "failed", inFolder: failure?.reason === "folder" };
  }
}

/**
 * Where a return with the sandbox's work stands, after the refusal of the last try. `unread` if the
 * commits could not be read, `denied` if this connection may only return without them.
 */
export function computeReturnState(
  read: ComputeCommits | null,
  refused: ComputeReturnRefusal | null,
  {
    unread,
    denied,
    connection,
  }: {
    readonly unread: boolean;
    readonly denied: boolean;
    readonly connection: ComputeBindingStatus["connection"] | undefined;
  },
) {
  const saved = read?.savedAtMs !== undefined;
  const ready = connection === "ready";
  const found = refused?.kind === "problems" ? refused.commits : read;
  const clash = refused?.kind === "clash" ? refused : null;
  const failed = refused?.kind === "failed" ? refused : null;
  const stuck = found !== null && found.problems.length > 0;
  const next: "see_why" | "read_again" | "try_again" | "return" = stuck
    ? "see_why"
    : found === null && unread
      ? "read_again"
      : (failed && !failed.inFolder) || clash?.inNewWorktree
        ? "try_again"
        : "return";
  return {
    found,
    clash,
    /** The way on, for the main button. It never loses work. */
    next,
    /** A new worktree is the way around what is in the thread's own. */
    newWorktree: clash !== null || failed?.inFolder === true,
    /** Offer to return without the work, with `computeReturnLoss`. Nobody has to stay. */
    canLeaveIt: next !== "return" || failed !== null || denied,
    /** Without a new save, which a sandbox that answers again can give. */
    fromLastSave: saved && (!ready || failed !== null),
    /** What was read is from before the sandbox stopped answering, or answered again. */
    outdated: read !== null && connection !== undefined && saved === ready,
  };
}

/** For a connection that may return a thread, but only without the sandbox's work. */
export const COMPUTE_RETURN_DENIED = msg(
  "This connection can’t change source control, so the sandbox’s work can’t come along.",
);

/** For a return that began from the last save, once the sandbox answers. */
export const COMPUTE_NEW_SAVE = msg(
  "The sandbox answers again, so its files are saved again first.",
);

/** Of a return without a new save. `time` is when the last one was. */
export const computeLastSaveLabel = (
  time: string,
  { changedSinceSave }: { readonly changedSinceSave?: boolean | undefined },
  resolve: M,
) =>
  changedSinceSave
    ? resolve(msg`From the last saved files (${{ time }}). Later changes are lost.`)
    : resolve(msg`From the last saved files (${{ time }})`);

/** For uncommitted files that a person leaves in the sandbox, before the return and after it. */
export const computeUncommittedLostLabel = (count: number, resolve: M) =>
  resolve(
    msg`${plural({ count }, { one: part`${{ count }} uncommitted file is lost when the sandbox stops.`, other: part`${{ count }} uncommitted files are lost when the sandbox stops.` })}`,
  );

/** What a return without the sandbox's work loses. */
export function computeReturnLoss(
  found: ComputeCommits | null,
  {
    leftOut,
    withheldCount = 0,
    withheld = [],
    savedAt,
    changedSinceSave,
  }: {
    readonly leftOut?: ComputeLeftOut | undefined;
    readonly withheldCount?: number | undefined;
    readonly withheld?: readonly string[] | undefined;
    /** When the files were saved that `found` was read from, as the reader's settings write it. */
    readonly savedAt?: string | undefined;
    readonly changedSinceSave?: boolean | undefined;
  },
  resolve: M,
): { readonly title: string; readonly lines: readonly string[] } {
  const others = [
    ...(leftOut ? [computeLeftOutLabel(leftOut, resolve)] : []),
    ...(withheldCount > 0 ? [computeWithheldLabel(withheldCount, withheld, resolve)] : []),
  ];
  const unseen = resolve(
    msg("Files Git ignores, other branches and stashes are lost when the sandbox stops."),
  );
  if (found === null)
    return {
      title: resolve(msg("If you leave without the sandbox’s work, it is lost")),
      lines: [resolve(msg("How much that is isn’t known.")), ...others, unseen],
    };
  const { commits, problems, uncommitted } = found;
  const counted = problems.find((problem) => problem.count !== undefined)?.count;
  const count = counted ?? commits.length;
  const unknown = count === 0 && problems.length > 0;
  const saved =
    savedAt === undefined ? [] : [computeLastSaveLabel(savedAt, { changedSinceSave }, resolve)];
  if (!unknown && count === 0 && uncommitted === 0 && others.length === 0)
    return {
      title: resolve(msg("The sandbox has no commits or changed files to lose")),
      lines: [...saved, unseen],
    };
  return {
    title: resolve(msg("If you leave without them, these are lost when the sandbox stops")),
    lines: [
      ...saved,
      ...(unknown ? [resolve(msg("Its commits. How many isn’t known."))] : []),
      ...(count > 0
        ? [
            resolve(
              msg`${plural({ count }, { one: part`${{ count }} commit`, other: part`${{ count }} commits` })}`,
            ),
          ]
        : []),
      ...(uncommitted > 0
        ? [
            resolve(
              msg`${plural({ count: uncommitted }, { one: part`${{ count: uncommitted }} uncommitted file`, other: part`${{ count: uncommitted }} uncommitted files` })}`,
            ),
          ]
        : []),
      ...others,
      unseen,
    ],
  };
}

export function computeReturnClashTitle(
  { diverged, count, inNewWorktree, branch, unfinished, thread }: ComputeReturnClash,
  resolve: M,
) {
  if (inNewWorktree)
    return resolve(
      msg`${plural({ count }, { one: part`${{ count }} file can’t go into a new worktree`, other: part`${{ count }} files can’t go into a new worktree` })}`,
    );
  if (thread) return resolve(msg`“${{ title: thread.title }}” is working in the thread’s worktree`);
  if (unfinished)
    return resolve(msg`git ${{ command: unfinished }} isn’t finished in the thread’s worktree`);
  if (branch) {
    const { now, before } = branch;
    if (now === null)
      return resolve(msg`The thread’s worktree is on no branch now. It was on ${{ before }}.`);
    return before === null
      ? resolve(msg`The thread’s worktree is on ${{ now }} now. It was on no branch.`)
      : resolve(msg`The thread’s worktree is on ${{ now }} now. It was on ${{ before }}.`);
  }
  return diverged
    ? resolve(msg("The thread’s worktree has commits the sandbox doesn’t have"))
    : resolve(
        msg`${plural({ count }, { one: part`${{ count }} file in the thread’s worktree is in the way`, other: part`${{ count }} files in the thread’s worktree are in the way` })}`,
      );
}

/** Where the thread goes on, what it finds there, and what of the person's files that replaces. */
export function computeReturnNote(
  { branch, commits, head, base, uncommitted, replaces }: ComputeCommits,
  { changes, inOwnWorktree }: { readonly changes: boolean; readonly inOwnWorktree: boolean },
  machine: string,
  resolve: M,
): string {
  const count = commits.length;
  const goesOn = resolve(msg`The thread continues on ${{ machine }}.`);
  if (inOwnWorktree) {
    const note =
      count > 0
        ? `${goesOn} ${resolve(
            msg`${plural({ count }, { one: part`${{ count }} commit comes along to the thread’s worktree.`, other: part`${{ count }} commits come along to the thread’s worktree.` })}`,
          )}`
        : resolve(msg`The thread continues in its worktree on ${{ machine }}.`);
    const replaced = (changes ? replaces?.either : replaces?.committed) ?? 0;
    if (replaced === 0) return note;
    return `${note} ${resolve(
      msg`${plural({ count: replaced }, { one: part`${{ count: replaced }} uncommitted file there is replaced by the thread’s version.`, other: part`${{ count: replaced }} uncommitted files there are replaced by the thread’s version.` })}`,
    )}`;
  }
  if (count > 0)
    return `${goesOn} ${resolve(
      msg`${plural({ count }, { one: part`${{ count }} commit comes along as ${{ branch }}, in a new worktree.`, other: part`${{ count }} commits come along as ${{ branch }}, in a new worktree.` })}`,
    )}`;
  if (head !== base) return resolve(msg`The thread continues on ${{ branch }}, in a new worktree.`);
  return changes && uncommitted > 0
    ? goesOn
    : resolve(msg`The thread continues with its files on ${{ machine }}.`);
}

/** The files that a return left in the sandbox, with the `uncommitted` ones a person left there. */
export function computeStayedNotice(
  { leftOut, withheldCount = 0 }: Extract<ComputeReturnResult, { readonly kind: "returned" }>,
  uncommitted: number,
  resolve: M,
): { readonly title: string; readonly detail: string } | null {
  const count = (leftOut?.count ?? 0) + withheldCount + uncommitted;
  if (count === 0) return null;
  return {
    title: resolve(
      msg`${plural({ count }, { one: part`${{ count }} file stayed in the sandbox`, other: part`${{ count }} files stayed in the sandbox` })}`,
    ),
    detail: [
      ...(uncommitted > 0 ? [computeUncommittedLostLabel(uncommitted, resolve)] : []),
      ...(leftOut?.files ?? []).map((file) => computeLeftOutFile(file, resolve)),
      ...(withheldCount > 0
        ? [
            resolve(
              msg`${plural({ count: withheldCount }, { one: part`${{ count: withheldCount }} file with credentials`, other: part`${{ count: withheldCount }} files with credentials` })}`,
            ),
          ]
        : []),
    ].join("\n"),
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
