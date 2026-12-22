import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { computeErrorMessage } from "@t3tools/client-runtime/state/compute";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCommitProblem,
  ComputeCommits,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { GitBranchIcon, GitCommitHorizontalIcon, UploadIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  computeAdminAtom,
  computeEnvironment,
  computeReturnAtom,
  openSandboxDialog,
  sandboxDialog,
  useSandboxHostName,
  useThreadCompute,
} from "~/state/compute";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { useThreadDisplayedPullRequest } from "../ThreadStatusIndicators";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  COMMIT_PROMPT,
  gitHost,
  fixCommitsPrompt,
  isTakenBranch,
  pullRequestPrompt,
  shortCommit,
} from "./sandbox.logic";
import { SandboxView } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

/** What a sandboxed thread has to bring out, where other threads commit and push. */
export function SandboxWork({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const allowed = useAtomValue(
    computeEnvironment.bringCommits.permissionAtom(threadRef.environmentId),
  );
  const commits = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const work = useThreadCompute(threadRef)?.work;
  if (!work) return null;
  const { newCommits: count, uncommitted, branch, branchState, remote } = work;
  if (count > 0 || (remote !== null && branchState === "here"))
    return (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="row"
        disabled={!allowed}
        onClick={() => openSandboxDialog(threadRef, "commits")}
      >
        <UploadIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>
          {count === 0
            ? gt`Push ${{ branch }}…`
            : remote === null
              ? gt`${plural({ count }, { one: part`Get ${{ count }} commit…`, other: part`Get ${{ count }} commits…` })}`
              : gt`${plural({ count }, { one: part`Push ${{ count }} commit…`, other: part`Push ${{ count }} commits…` })}`}
        </span>
      </ThreadDetailsControl>
    );
  return (
    <>
      {branchState === "none" ? null : (
        <WorkRow
          icon={<GitBranchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />}
          action={
            branchState === "pushed" ? (
              <AskForPullRequest threadRef={threadRef} branch={branch} />
            ) : null
          }
        >
          <SharedTooltipTrigger label={branch} render={<span />}>
            <Var>{branch}</Var>
          </SharedTooltipTrigger>
        </WorkRow>
      )}
      {uncommitted === 0 ? null : (
        <WorkRow
          icon={<GitCommitHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />}
          action={
            commits ? (
              <Button
                variant="outline"
                size="xs"
                disabled={!allowed}
                onClick={() => openSandboxDialog(threadRef, "commits")}
              >
                <T>Commit…</T>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="xs"
                onClick={() => writeHandoffToComposer(threadRef, { prompt: COMMIT_PROMPT })}
              >
                <T>Ask the agent to commit</T>
              </Button>
            )
          }
        >
          {gt`${plural({ count: uncommitted }, { one: part`${{ count: uncommitted }} uncommitted file`, other: part`${{ count: uncommitted }} uncommitted files` })}`}
        </WorkRow>
      )}
    </>
  );
}

function WorkRow({
  icon,
  action,
  children,
}: {
  readonly icon: ReactNode;
  readonly action: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1 text-xs">
      <span className="flex min-w-0 max-w-full grow items-center gap-1.5 whitespace-nowrap">
        {icon}
        <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 text-ellipsis")}>
          {children}
        </span>
      </span>
      {action}
    </div>
  );
}

function AskForPullRequest({
  threadRef,
  branch,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly branch: string;
}) {
  const thread = useQuietThreadShell(threadRef);
  const { number } = useThreadDisplayedPullRequest(
    threadRef.environmentId,
    thread,
    null,
    undefined,
  );
  // An open pull request has its own row.
  return number === undefined ? (
    <Button
      variant="outline"
      size="xs"
      onClick={() => writeHandoffToComposer(threadRef, { prompt: pullRequestPrompt(branch) })}
    >
      <T>Ask for a pull request</T>
    </Button>
  ) : null;
}

/** Lists the sandbox's new commits and brings them to a branch of the project. */
export function SandboxCommits({
  threadRef,
  status: { work },
  binding,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const format = useClientSettings((settings) => settings.timestampFormat);
  const allowed = useAtomValue(computeEnvironment.bringCommits.permissionAtom(environmentId));
  const commits = useAtomValue(computeReturnAtom(environmentId));
  const bringCommits = useAtomCommand(computeEnvironment.bringCommits, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const query = useEnvironmentQuery(
    computeEnvironment.commits({
      environmentId,
      input: { threadId, bindingRevision: binding.revision },
    }),
  );
  const [refused, setRefused] = useState<ComputeCommits | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const [typedMessage, setTypedMessage] = useState("");
  const announce = useAnnounceBranch(threadRef);

  const found = refused ?? query.data;
  const branch = (typed ?? found?.branch ?? "").trim();
  const remote = work?.remote ?? null;
  const count = found?.commits.length ?? 0;
  const taken = found?.problems.some(({ rule }) => isTakenBranch(rule)) ?? false;
  const blocked =
    found === null || (found.problems.length > 0 && (!taken || branch === found.branch));
  const message = found?.uncommitted ? typedMessage.trim() : "";
  const settled =
    found !== null &&
    message === "" &&
    count === 0 &&
    found.problems.length === 0 &&
    (found.pushed === true || remote === null || !found.applied);

  const ask = (prompt: string) => {
    writeHandoffToComposer(threadRef, { prompt });
    onClose();
  };
  const bring = async (push: boolean) => {
    if (found === null) return;
    const request = appAtomRegistry.get(sandboxDialog.atom);
    setPushing(push);
    const result = await send(
      bringCommits({
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          branch,
          expectedHead: found.head,
          push,
          ...(message && { message }),
        },
      }),
    );
    // Closing the dialog lets the request go on, so its end is told in a notice then.
    const closed = appAtomRegistry.get(sandboxDialog.atom) !== request;
    if (result._tag === "Failure") {
      if (!closed) {
        setRefused(null);
        query.refresh();
      } else if (!isAtomCommandInterrupted(result))
        announce.failed(branch, push, computeErrorMessage(squashAtomCommandFailure(result), m));
    } else if (result.value.problems.length > 0 || result.value.pushProblem) {
      setRefused(result.value);
      if (closed) announce.failed(branch, push, result.value.pushProblem?.message);
    } else {
      announce.done(result.value.branch, push);
      onClose();
    }
  };

  const title =
    count === 0
      ? gt`Commits from the sandbox`
      : gt`${plural({ count }, { one: part`${{ count }} commit from the sandbox`, other: part`${{ count }} commits from the sandbox` })}`;

  if (found === null)
    return (
      <SandboxView
        title={title}
        error={null}
        footer={
          <>
            <Button variant="outline" size="sm" onClick={onClose}>
              <T>Cancel</T>
            </Button>
            {query.error === null ? null : (
              <Button size="sm" onClick={query.refresh}>
                <T>Try again</T>
              </Button>
            )}
          </>
        }
      >
        {query.error === null ? (
          <div role="status" aria-label={gt`Loading commits`} className="flex flex-col gap-2">
            <Skeleton className="h-5" />
            <Skeleton className="h-5" />
            <Skeleton className="h-5" />
          </div>
        ) : (
          <Alert variant="error">
            <AlertTitle>
              <T>Couldn’t read the commits</T>
            </AlertTitle>
            <AlertDescription>{query.error}</AlertDescription>
          </Alert>
        )}
      </SandboxView>
    );

  return (
    <SandboxView
      title={title}
      error={error}
      footer={
        settled ? (
          <Button size="sm" onClick={onClose}>
            <T context="button that closes the dialog">Close</T>
          </Button>
        ) : (
          <>
            <Button variant="outline" size="sm" onClick={onClose}>
              {found.applied ? <T context="button that closes the dialog">Close</T> : <T>Cancel</T>}
            </Button>
            {found.applied && message === "" ? null : (
              <Button
                variant={remote === null ? "default" : "outline"}
                size="sm"
                disabled={!allowed || pending || blocked || branch === ""}
                onClick={() => void bring(false)}
              >
                {pending && !pushing ? (
                  <>
                    <Spinner size="xs" />
                    <T context="commits, from a sandbox to a machine">Bringing</T>
                  </>
                ) : message ? (
                  gt`Commit and bring to ${{ machine }}`
                ) : (
                  gt`Bring to ${{ machine }}`
                )}
              </Button>
            )}
            {remote === null ? null : (
              <Button
                size="sm"
                disabled={!allowed || pending || blocked || branch === ""}
                onClick={() => void bring(true)}
              >
                {pending && pushing ? (
                  <>
                    <Spinner size="xs" />
                    <T context="commits, to a Git server">Pushing</T>
                  </>
                ) : found.pushProblem ? (
                  <T>Try again</T>
                ) : message ? (
                  gt`Commit and push to ${{ git: gitHost(remote) }}`
                ) : (
                  gt`Push to ${{ git: gitHost(remote) }}`
                )}
              </Button>
            )}
          </>
        )
      }
    >
      <Refusal
        found={found}
        remote={remote}
        threadRef={threadRef}
        machine={machine}
        ask={ask}
        onClose={onClose}
      />
      {found.savedAtMs === undefined ? null : (
        <p className="text-muted-foreground">
          {gt`From the last saved files (${{ time: formatDayAwareTimestamp(new Date(found.savedAtMs).toISOString(), format, undefined, undefined, m) }})`}
        </p>
      )}
      {settled ? (
        <p>
          {found.pushed
            ? gt`Everything is pushed.`
            : found.applied
              ? gt`Everything is on ${{ machine }}.`
              : gt`The sandbox has no new commits.`}
        </p>
      ) : (
        <label className="flex items-center gap-3">
          <T context="noun, a Git branch">Branch</T>
          <Input
            font="mono"
            size="sm"
            value={typed ?? found.branch}
            // The thread keeps the branch its first commits came out on.
            readOnly={pending || found.applied || (work?.named === true && !taken)}
            onChange={(event) => setTyped(event.currentTarget.value)}
          />
        </label>
      )}
      {count === 0 ? null : (
        <ul
          className="flex max-h-64 flex-col overflow-y-auto rounded-lg border"
          aria-label={gt`Commits`}
        >
          {found.commits.map(({ id, subject, files }) => (
            <li
              key={id}
              className="flex min-h-8 shrink-0 items-center gap-3 border-b px-3 text-xs last:border-b-0"
            >
              <span className="font-mono text-muted-foreground">{shortCommit(id)}</span>
              <span className="min-w-0 flex-1 truncate">
                <Var>{subject}</Var>
              </span>
              <span className="shrink-0 text-muted-foreground">
                {gt`${plural({ count: files }, { one: part`${{ count: files }} file`, other: part`${{ count: files }} files` })}`}
              </span>
            </li>
          ))}
        </ul>
      )}
      {found.uncommitted === 0 ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="min-w-0 flex-1">
              {message
                ? gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file goes along as a commit`, other: part`${{ count: found.uncommitted }} uncommitted files go along as one commit` })}`
                : gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`}
            </span>
            <Button variant="outline" size="xs" onClick={() => ask(COMMIT_PROMPT)}>
              <T>Ask the agent to commit</T>
            </Button>
          </div>
          {blocked || !commits ? null : (
            <Input
              size="sm"
              aria-label={gt`Commit message`}
              placeholder={gt`Commit message`}
              value={typedMessage}
              readOnly={pending}
              onChange={(event) => setTypedMessage(event.currentTarget.value)}
            />
          )}
        </div>
      )}
      {settled || remote === null ? null : (
        <p className="text-muted-foreground text-xs">
          <T>Git hooks don’t run.</T>
        </p>
      )}
    </SandboxView>
  );
}

/** Tells how bringing the commits ended, also after the dialog closed. */
function useAnnounceBranch(threadRef: ScopedThreadRef) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const projectId = useQuietThreadShell(threadRef)?.projectId;
  const openThread = useNewThreadHandler();
  return {
    failed: (branch: string, push: boolean, description: string | undefined) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: push ? gt`Couldn’t push ${{ branch }}` : gt`Couldn’t bring ${{ branch }}`,
          description,
        }),
      );
    },
    done: (branch: string, push: boolean) => {
      const actionProps = push
        ? {
            children: gt`Ask for a pull request`,
            onClick: () => writeHandoffToComposer(threadRef, { prompt: pullRequestPrompt(branch) }),
          }
        : projectId && {
            children: gt`Open in a worktree`,
            onClick: () =>
              void openThread(scopeProjectRef(environmentId, projectId), {
                branch,
                envMode: "worktree",
              }),
          };
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: push ? gt`Pushed ${{ branch }}` : gt`${{ branch }} is on ${{ machine }}`,
          ...(actionProps ? { actionProps } : {}),
          data: { hideCopyButton: true },
        }),
      );
    },
  };
}

/** Why the commits can't go as they are, with the way on. */
function Refusal({
  found,
  remote,
  threadRef,
  machine,
  ask,
  onClose,
}: {
  readonly found: ComputeCommits;
  readonly remote: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly machine: string;
  readonly ask: (prompt: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [problem] = found.problems;
  if (problem) return <ProblemNote problem={problem} found={found} ask={ask} />;
  if (found.pushProblem) {
    const { kind, message } = found.pushProblem;
    const git = remote === null ? "Git" : gitHost(remote);
    return (
      <Alert variant="warning">
        <AlertTitle>
          {kind === "refused"
            ? gt`${{ git }} refused the push`
            : kind === "signed_out"
              ? gt`${{ machine }} can’t sign in to ${{ git }}`
              : gt`${{ machine }} can’t reach ${{ git }}`}
        </AlertTitle>
        <AlertDescription>
          {kind === "refused" ? (
            <span className="max-h-32 overflow-y-auto whitespace-pre-wrap font-mono text-xs wrap-anywhere">
              {message}
            </span>
          ) : null}
          <span>{gt`The branch is on ${{ machine }}.`}</span>
        </AlertDescription>
        {kind === "signed_out" ? <OpenGitSettings threadRef={threadRef} onClose={onClose} /> : null}
      </Alert>
    );
  }
  if (!found.instead) return null;
  return (
    <Alert variant="info">
      <AlertTitle>
        {found.instead.reason === "diverged"
          ? gt`These commits replace ones already brought`
          : gt`The thread’s branch is checked out`}
      </AlertTitle>
      <AlertDescription>
        {gt`The earlier branch stays as it is. These commits go to ${{ branch: found.branch }}.`}
      </AlertDescription>
    </Alert>
  );
}

function ProblemNote({
  problem: { rule, path, commit, count },
  found,
  ask,
}: {
  readonly problem: ComputeCommitProblem;
  readonly found: ComputeCommits;
  readonly ask: (prompt: string) => void;
}) {
  const gt = useGT();
  const file = path ?? gt`A file`;
  const inCommit = gt`It is in commit ${{ commit: shortCommit(commit) }}.`;
  const [title, detail, request] = (() => {
    switch (rule) {
      case "diverged":
        return [gt`${{ branch: found.branch }} has other commits`, gt`Choose another name.`];
      case "checked_out":
        return [gt`${{ branch: found.branch }} is checked out`, gt`Choose another name.`];
      case "too_many":
        return [
          count === undefined ? gt`More than 100 commits` : gt`${{ count }} commits`,
          gt`At most 100 go at once.`,
          gt`Ask the agent to squash them`,
        ];
      case "submodule":
        return [gt`Submodule changes can’t be brought here`, file, gt`Ask the agent to undo it`];
      case "lfs_pointer":
        return [gt`New LFS files can’t be brought here`, file, gt`Ask the agent to undo it`];
      case "history":
      case "invalid_object":
        return [
          gt`These commits can’t be brought here`,
          rule === "history"
            ? gt`They no longer build on the commit the sandbox started from.`
            : gt`Git’s own check refuses them.`,
          gt`Ask the agent to make them again`,
        ];
      default:
        return [
          gt`${{ file }} can’t leave the sandbox`,
          inCommit,
          gt`Ask the agent to take it out`,
        ];
    }
  })();
  const more = isTakenBranch(rule) ? 0 : found.problems.length - 1;
  return (
    <Alert variant="warning">
      <AlertTitle className="wrap-anywhere">{title}</AlertTitle>
      <AlertDescription>
        <span className="wrap-anywhere">{detail}</span>
        {more > 0 ? (
          <span>
            {gt`${plural({ count: more }, { one: part`And ${{ count: more }} more like it.`, other: part`And ${{ count: more }} more like it.` })}`}
          </span>
        ) : null}
      </AlertDescription>
      {request ? (
        <AlertAction>
          <Button variant="outline" size="xs" onClick={() => ask(fixCommitsPrompt(found))}>
            {request}
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

function OpenGitSettings({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const view = useOwnerWindow();
  return useAtomValue(computeAdminAtom(threadRef.environmentId)) ? (
    <Link
      to="/settings/source-control"
      className="underline"
      onClick={() => {
        if (view !== window) void window.desktopBridge?.revealWindow();
        onClose();
      }}
    >
      <T>Open Settings</T>
    </Link>
  ) : null;
}
