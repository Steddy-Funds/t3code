import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { computeRequestError } from "@t3tools/client-runtime/state/compute";
import {
  COMMIT_PROMPT,
  type ComputeCommitsNotice,
  computeCantCommitLabel,
  computeCommitsNotice,
  computeCommitsState,
  computeNotCommittedLabel,
  computeWorkLabel,
  gitHost,
  pullRequestPrompt,
  shortCommit,
} from "@t3tools/client-runtime/state/compute-work";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCommits,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { GitBranchIcon, GitCommitHorizontalIcon, UploadIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useState } from "react";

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
import { SandboxFiles, SandboxView } from "./SandboxView";
import { StopLookingFor } from "./StopLookingFor";
import { useSandboxRequest } from "./useSandboxRequest";

const SandboxCommit = lazy(() =>
  import("./SandboxCommit").then((module) => ({ default: module.SandboxCommit })),
);

/** What a sandboxed thread has to bring out, where other threads commit and push. */
export function SandboxWork({
  threadRef,
  onLeave,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Closes what the rows stand in, before one of them opens something else. */
  readonly onLeave?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(
    computeEnvironment.bringCommits.permissionAtom(threadRef.environmentId),
  );
  const commits = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const work = useThreadCompute(threadRef)?.work;
  if (!work) return null;
  const { uncommitted, branch, branchState } = work;
  const failed = work.pushFailed
    ?.filter((name) => name !== branch)
    .map((name) => (
      <WorkRow
        key={name}
        icon={<GitBranchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />}
        action={null}
      >
        <SharedTooltipTrigger
          onlyWhenTruncated={(span) => span.parentElement}
          label={name}
          render={<span />}
        >
          {gt`Couldn’t push ${{ branch: name }}`}
        </SharedTooltipTrigger>
      </WorkRow>
    ));
  const label = computeWorkLabel(work, m);
  if (label !== null)
    return (
      <>
        {failed}
        <Button
          size="sm"
          className="w-full"
          disabled={!allowed}
          onClick={() => {
            onLeave?.();
            openSandboxDialog(threadRef, "commits");
          }}
        >
          <UploadIcon aria-hidden />
          <span className="min-w-0 truncate">{label}</span>
        </Button>
      </>
    );
  return (
    <>
      {failed}
      {branchState === "none" ? null : (
        <WorkRow
          icon={<GitBranchIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />}
          action={
            branchState === "pushed" ? (
              <AskForPullRequest threadRef={threadRef} branch={branch} onLeave={onLeave} />
            ) : null
          }
        >
          <SharedTooltipTrigger
            onlyWhenTruncated={(span) => span.parentElement}
            label={branch}
            render={<span />}
          >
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
                onClick={() => {
                  onLeave?.();
                  openSandboxDialog(threadRef, "commits");
                }}
              >
                <T>Commit…</T>
              </Button>
            ) : (
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  onLeave?.();
                  writeHandoffToComposer(threadRef, { prompt: COMMIT_PROMPT });
                }}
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
    <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1">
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
  onLeave,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly branch: string;
  readonly onLeave: (() => void) | undefined;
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
      onClick={() => {
        onLeave?.();
        writeHandoffToComposer(threadRef, { prompt: pullRequestPrompt(branch) });
      }}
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
  const [opened, setOpened] = useState<ComputeCommits["commits"][number] | null>(null);
  const [typedMessage, setTypedMessage] = useState("");
  const announce = useAnnounceBranch(threadRef);

  const found = refused ?? query.data;
  const remote = work?.remote ?? null;
  const count = found?.commits.length ?? 0;
  const { branch, fixed, blocked, settled, goes, message } = computeCommitsState(
    found,
    typed,
    work ?? {},
    typedMessage,
  );
  const listed = new Set(found?.commits.map(({ id }) => id));
  const brought = new Set(found?.brought?.map(({ id }) => id));
  const rows = [
    ...(found?.commits ?? []).map((commit) => ({
      commit,
      here: found?.applied === true || brought.has(commit.id),
    })),
    ...(found?.brought ?? [])
      .filter(({ id }) => !listed.has(id))
      .map((commit) => ({ commit, here: true })),
  ];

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
      } else if (isAtomCommandOutcomeUnknown(result))
        announce.unknown(computeRequestError(result, m));
      else announce.failed(branch, push, computeRequestError(result, m));
    } else if (result.value.problems.length > 0 || result.value.pushProblem) {
      setRefused(result.value);
      if (closed) announce.failed(branch, push, result.value.pushProblem?.message);
    } else {
      const { branch: at, leftOut } = result.value;
      announce.done(
        at,
        push,
        message && leftOut ? computeNotCommittedLabel(leftOut, m) : undefined,
      );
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

  const notice = computeCommitsNotice(found, remote, machine, m);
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
                disabled={!allowed || pending || blocked}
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
                disabled={!allowed || pending || blocked}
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
      {notice ? <Notice notice={notice} threadRef={threadRef} ask={ask} onClose={onClose} /> : null}
      <StopLookingFor
        threadRef={threadRef}
        found={found.problems}
        onDone={() => {
          setRefused(null);
          query.refresh();
        }}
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
            readOnly={pending || fixed}
            onChange={(event) => setTyped(event.currentTarget.value)}
          />
        </label>
      )}
      {rows.length === 0 ? null : (
        <ul
          className="flex max-h-64 flex-col overflow-y-auto rounded-lg border"
          aria-label={gt`Commits`}
        >
          {rows.map(({ commit, here }) => (
            <li key={commit.id} className="shrink-0 border-b last:border-b-0">
              <button
                type="button"
                disabled={pending}
                className="flex min-h-8 w-full items-center gap-3 px-3 text-left text-xs -outline-offset-2 enabled:hover:bg-accent"
                onClick={() => setOpened(commit)}
              >
                <span className="font-mono text-muted-foreground">{shortCommit(commit.id)}</span>
                <span className="min-w-0 flex-1 truncate">
                  <Var>{commit.subject}</Var>
                </span>
                {here ? (
                  <span className="max-w-40 shrink-0 truncate text-muted-foreground">
                    {gt`On ${{ machine }}`}
                  </span>
                ) : null}
                {commit.merge ? null : (
                  <span className="shrink-0 text-muted-foreground">
                    {gt`${plural({ count: commit.files }, { one: part`${{ count: commit.files }} file`, other: part`${{ count: commit.files }} files` })}`}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {opened === null ? null : (
        <Suspense>
          <SandboxCommit
            threadRef={threadRef}
            binding={binding}
            commit={opened}
            onBack={() => setOpened(null)}
          />
        </Suspense>
      )}
      {found.uncommitted === 0 ? null : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <span className="min-w-0 flex-1">
              {message
                ? gt`${plural({ count: goes }, { one: part`${{ count: goes }} uncommitted file goes along as a commit`, other: part`${{ count: goes }} uncommitted files go along as one commit` })}`
                : gt`${plural({ count: found.uncommitted }, { one: part`${{ count: found.uncommitted }} uncommitted file stays in the sandbox`, other: part`${{ count: found.uncommitted }} uncommitted files stay in the sandbox` })}`}
            </span>
            {goes > 0 ? (
              <Button variant="outline" size="xs" onClick={() => ask(COMMIT_PROMPT)}>
                <T>Ask the agent to commit</T>
              </Button>
            ) : null}
          </div>
          {found.leftOut ? (
            <p className="text-warning-foreground wrap-anywhere">
              {computeCantCommitLabel(found.leftOut, m)}
            </p>
          ) : null}
          {blocked || !commits || goes === 0 ? null : (
            <Input
              size="sm"
              aria-label={gt`Commit message`}
              placeholder={gt`Commit message`}
              value={typedMessage}
              readOnly={pending}
              onChange={(event) => setTypedMessage(event.currentTarget.value)}
            />
          )}
          {blocked || !commits || !found.uncommittedFiles ? null : (
            <SandboxFiles files={found.uncommittedFiles} count={goes} />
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
    unknown: (description: string) => {
      toastManager.add(
        stackedThreadToast({ type: "warning", title: gt`Commits from the sandbox`, description }),
      );
    },
    done: (branch: string, push: boolean, description: string | undefined) => {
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
          description,
          ...(actionProps ? { actionProps } : {}),
          data: { hideCopyButton: true },
        }),
      );
    },
  };
}

/** Why the commits can't go as they are, with the way on. */
function Notice({
  notice: { tone, title, lines, output, ask: request, signedOut },
  threadRef,
  ask,
  onClose,
}: {
  readonly notice: ComputeCommitsNotice;
  readonly threadRef: ScopedThreadRef;
  readonly ask: (prompt: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <Alert variant={tone}>
      <AlertTitle className="wrap-anywhere">{title}</AlertTitle>
      <AlertDescription>
        {output === undefined ? null : (
          <span className="max-h-32 overflow-y-auto whitespace-pre-wrap font-mono text-xs wrap-anywhere">
            {output}
          </span>
        )}
        {lines.map((line) => (
          <span key={line} className="wrap-anywhere">
            {line}
          </span>
        ))}
      </AlertDescription>
      {signedOut ? <OpenGitSettings threadRef={threadRef} onClose={onClose} /> : null}
      {request ? (
        <AlertAction>
          <Button variant="outline" size="xs" onClick={() => ask(request.prompt)}>
            {request.label}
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
