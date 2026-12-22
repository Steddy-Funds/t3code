import type { ComputeCommits, ComputeWork, GitCommandFailureReason } from "@t3tools/contracts";
import { normalizeGitRemoteUrl, sanitizeBranchFragment } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";

import { GitVcsDriver, RepositoryHooks } from "../../vcs/GitVcsDriver.ts";
import { classifyGitFailure } from "../../vcs/GitVcsDriverCore.ts";
import { failure } from "../Core.ts";

type PushProblem = NonNullable<ComputeCommits["pushProblem"]>;

const problems: Partial<Record<GitCommandFailureReason, PushProblem>> = {
  authentication_failed: {
    kind: "signed_out",
    message:
      "The remote did not accept this machine's Git login. The user has to sign in to it there.",
  },
  host_key_unverified: {
    kind: "unreachable",
    message:
      "This machine does not know the remote's SSH host key yet. The user has to connect to it once and accept the key.",
  },
  remote_unreachable: {
    kind: "unreachable",
    message: "The remote could not be reached, or this machine's login cannot see the repository.",
  },
  push_rejected_non_fast_forward: {
    kind: "refused",
    message:
      "The remote's branch has commits that are not in this one, and T3 never overwrites them.",
  },
};

/** The remote's own words, which say what to change. Everything else Git prints can hold a login. */
function remoteWords(stderr: string) {
  const lines = stderr
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split(/[\r\n]+/)
    .flatMap((line) => {
      const said =
        /^remote: +(\S.*)$/.exec(line)?.[1] ?? /\[remote rejected\].*? \((.+)\)$/.exec(line)?.[1];
      return said ? [said.trim()] : [];
    });
  return [...new Set(lines)].join("\n").slice(0, 2_000);
}

function pushProblem(stderr: string): PushProblem {
  const reason = classifyGitFailure(stderr);
  const known = reason && problems[reason];
  if (known) return known;
  const said = remoteWords(stderr);
  return {
    kind: "refused",
    message: said ? `The remote refused the push:\n${said}` : "Git could not push the branch.",
  };
}

/** Null for words without a letter or digit that a branch name takes, such as Japanese ones. */
const branchWords = (words: string) => {
  const name = sanitizeBranchFragment(words.replace(/^t3\//, "")).replaceAll("/", "-");
  // What the shared cleaner answers when nothing is left.
  if (name === "update" && !/update/i.test(words)) return null;
  return name.slice(0, 48).replace(/-+$/, "");
};

/** The project's side of a thread's branch: its name, where it is and how it gets to the remote. */
export const makePublish = Effect.gen(function* () {
  const driver = yield* GitVcsDriver;
  const run = (cwd: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation: "ComputeWorkspaces.publish", cwd, args }).pipe(
      Effect.map(({ stdout }) => stdout.split("\n").filter(Boolean)),
      Effect.mapError(() => failure("unavailable", "storage")),
    );
  const target = (cwd: string, branch: string) =>
    driver
      .resolvePushTarget(cwd, { branch, hasUpstream: false })
      .pipe(Effect.orElseSucceed(() => null));

  /** `t3/` and a readable name no branch here or on a remote has yet. */
  const freeName = Effect.fn("ComputeWorkspaces.freeName")(function* (
    cwd: string,
    wanted: string,
    title: string,
  ) {
    const name = `t3/${branchWords(wanted) ?? branchWords(title) ?? "work"}`;
    const refs = yield* run(cwd, [
      "for-each-ref",
      "--format=%(refname)",
      ...["refs/heads", "refs/remotes/*"].flatMap((at) => [`${at}/${name}`, `${at}/${name}-*`]),
    ]);
    const taken = (branch: string) =>
      refs.some((ref) => {
        const found = ref.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, "");
        return found === branch || found.startsWith(`${branch}/`);
      });
    let free = name;
    for (let at = 2; taken(free); at++) free = `${name}-${at}`;
    return free;
  });

  const branch = Effect.fn("ComputeWorkspaces.branch")(function* (cwd: string, name: string) {
    const to = yield* target(cwd, name);
    const local = `refs/heads/${name}`;
    const tracking = to && `refs/remotes/${to.remoteName}/${to.branchName}`;
    const refs = new Map(
      (yield* run(cwd, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        local,
        ...(tracking ? [tracking] : []),
      ])).map((line) => line.split(" ", 2) as [string, string]),
    );
    const tip = refs.get(local);
    const [url] = to
      ? yield* run(cwd, ["remote", "get-url", "--push", to.remoteName]).pipe(
          Effect.orElseSucceed(() => []),
        )
      : [];
    const branchState: ComputeWork["branchState"] = !tip
      ? "none"
      : tracking && refs.get(tracking) === tip
        ? "pushed"
        : "here";
    return { branchState, remote: url ? normalizeGitRemoteUrl(url).slice(0, 256) : null };
  });

  /** Sends exactly `head`, with this machine's login and without the project's own hooks. */
  const push = Effect.fn("ComputeWorkspaces.push")(
    function* (
      cwd: string,
      { branch: name, head }: Pick<ComputeCommits, "branch" | "head">,
    ): Effect.fn.Return<Pick<ComputeCommits, "pushed" | "pushProblem">> {
      const to = yield* target(cwd, name);
      if (!to) {
        const message = "The project has no Git remote to push to. The commits are on the branch.";
        return { pushed: false, pushProblem: { kind: "refused", message } };
      }
      const { remoteName, branchName } = to;
      const refspec = `${head}:refs/heads/${branchName}`;
      const problem = yield* driver
        .execute({
          operation: "ComputeWorkspaces.push",
          cwd,
          args: ["push", "--no-follow-tags", "--recurse-submodules=no", "--", remoteName, refspec],
          env: { LANGUAGE: "C" },
          allowNonZeroExit: true,
          timeoutMs: 5 * 60_000,
          pushes: true,
        })
        .pipe(
          Effect.map(({ exitCode, stderr }) => (exitCode === 0 ? null : pushProblem(stderr))),
          Effect.catch(() => {
            const message = "The push did not finish in time or could not start. Try it again.";
            return Effect.succeed<PushProblem>({ kind: "unreachable", message });
          }),
        );
      if (problem) return { pushed: false, pushProblem: problem };
      // Only for the user's own pulls. The commits are out either way.
      yield* driver
        .setBranchUpstream({ cwd, branch: name, remoteName, remoteBranch: branchName })
        .pipe(Effect.ignore);
      return { pushed: true };
    },
    Effect.provideService(RepositoryHooks, { _tag: "none" }),
  );

  return { freeName, branch, push };
});
