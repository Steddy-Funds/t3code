import { useAtomValue } from "@effect/atom-react";
import { stripInlineContextReferences } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type ComputeRunRow,
  computeRunEnd,
  computeRunEndLabel,
  computeRunFilesRemoved,
  computeRunReason,
  computeRunRows,
  computeRunTitle,
  type StartedThread,
  threadRun,
} from "@t3tools/client-runtime/state/compute-run";
import type {
  ComputeRunAttempt,
  EnvironmentId,
  ModelSelection,
  RunId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { computeEnvironment, runDialog } from "~/state/compute";
import { useQuietThreadProjection, useThreadShell } from "~/state/entities";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { buildThreadRouteParams } from "~/threadRoutes";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { DialogWindow } from "../DialogWindow";
import { useAssetLink } from "../files/useFileDownload";
import { downloadMedia, readMediaBlob } from "../media/mediaContent";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { useSandboxTime } from "./SandboxStatus";
import { Fact, SandboxView } from "./SandboxView";

const END_VARIANTS = {
  done: "success",
  failed: "error",
  stopped: "secondary",
  not_started: "warning",
  running: "info",
  unknown: "secondary",
} as const;

export function RunDialogHost() {
  const request = useAtomValue(runDialog.atom);
  if (!request?.step) return null;
  const close = () => runDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <RunDialog threadRef={request.threadRef} runId={request.step} onClose={close} />
    </DialogWindow>
  );
}

function RunDialog({
  threadRef,
  runId,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly runId: RunId;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const formatTime = useSandboxTime();
  const query = useEnvironmentQuery(
    computeEnvironment.run({ environmentId, input: { threadId, runId } }),
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const run = projection ? threadRun(projection, runId) : null;
  const model = useModelName(environmentId, run?.modelSelection);
  const [last, ...earlier] = query.data?.attempts ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <SandboxView
          title={last ? computeRunTitle(last, formatTime, m) : gt`Run details`}
          error={query.error}
          footer={
            <>
              {query.error === null ? null : (
                <Button variant="outline" size="sm" onClick={query.refresh}>
                  <T>Try again</T>
                </Button>
              )}
              {last && run ? (
                <RunAgain threadRef={threadRef} attempt={last} run={run} onClose={onClose} />
              ) : null}
              <Button size="sm" onClick={onClose}>
                <T context="button that closes the dialog">Done</T>
              </Button>
            </>
          }
        >
          {last ? (
            <Attempt
              threadRef={threadRef}
              attempt={last}
              model={model}
              started={run?.started ?? []}
              onClose={onClose}
            />
          ) : query.error !== null ? null : query.isSuccess ? (
            <p className="text-muted-foreground">
              <T>Nothing was recorded for this run.</T>
            </p>
          ) : (
            <Spinner size="sm" />
          )}
          {earlier.map((attempt) => (
            <Collapsible key={attempt.attemptId}>
              <CollapsibleTrigger className="text-muted-foreground hover:text-foreground">
                {gt`Earlier attempt, ${{ time: formatTime(attempt.startedAtMs) }}`}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="pt-3">
                  <Attempt
                    threadRef={threadRef}
                    attempt={attempt}
                    model={model}
                    started={[]}
                    onClose={onClose}
                  />
                </div>
              </CollapsiblePanel>
            </Collapsible>
          ))}
        </SandboxView>
      </DialogPopup>
    </Dialog>
  );
}

function useModelName(environmentId: EnvironmentId, selection: ModelSelection | undefined) {
  const provider = useEnvironmentProvidersIgnoringCheckedAt()
    .get(environmentId)
    ?.find(({ instanceId }) => instanceId === selection?.instanceId);
  const model = provider?.models.find(({ slug }) => slug === selection?.model);
  return model ? getTriggerDisplayModelName(model, provider?.driver) : (selection?.model ?? null);
}

function Attempt({
  threadRef,
  attempt,
  model,
  started,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly attempt: ComputeRunAttempt;
  readonly model: string | null;
  readonly started: readonly StartedThread[];
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const end = computeRunEnd(attempt);
  const reason = computeRunReason(attempt, m);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-baseline gap-2">
        <Badge variant={END_VARIANTS[end]} size="sm">
          {computeRunEndLabel(end, m)}
        </Badge>
        {reason ? <span className="min-w-0 wrap-anywhere">{reason}</span> : null}
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        {computeRunRows(attempt, { formatTime, model, started }, m).map((row) => (
          <Fact key={row.label} term={row.label}>
            <Row threadRef={threadRef} attempt={attempt} row={row} onClose={onClose} />
          </Fact>
        ))}
      </dl>
    </div>
  );
}

function Row({
  threadRef,
  attempt,
  row,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly attempt: ComputeRunAttempt;
  readonly row: ComputeRunRow;
  readonly onClose: () => void;
}) {
  const lines = row.lines.map((line) => (
    <span key={line} className="block">
      {line}
    </span>
  ));
  return (
    <>
      {row.file ? (
        <RunFile threadRef={threadRef} attempt={attempt} file={row.file}>
          {lines}
        </RunFile>
      ) : (
        lines
      )}
      {row.started?.map((thread) => (
        <StartedThreadLink
          key={thread.threadId}
          environmentId={threadRef.environmentId}
          thread={thread}
          onClose={onClose}
        />
      ))}
      {row.warning ? <span className="block text-warning-foreground">{row.warning}</span> : null}
    </>
  );
}

function StartedThreadLink({
  environmentId,
  thread: { threadId, title },
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: StartedThread;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const threadRef = { environmentId, threadId };
  const shell = useThreadShell(threadRef);
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      className="block truncate underline"
      onClick={() => {
        if (view !== window) void window.desktopBridge?.revealWindow();
        onClose();
      }}
    >
      {shell?.title ?? title ?? gt`Thread`}
    </Link>
  );
}

function RunFile({
  threadRef: { environmentId, threadId },
  attempt: { attemptId },
  file,
  children,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly attempt: ComputeRunAttempt;
  readonly file: NonNullable<ComputeRunRow["file"]>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const assetLink = useAssetLink();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const open = () => {
    setPending(true);
    setError(null);
    void assetLink(environmentId, { _tag: "compute-run-file", threadId, attemptId, file })
      .then(async (url) => {
        if (file === "log") await downloadMedia(url, "agent-log.jsonl");
        else setText(await (await readMediaBlob(url)).text());
      })
      .catch((cause: unknown) => setError(thrownErrorMessage(cause, m) ?? gt`Please try again.`))
      .finally(() => setPending(false));
  };
  return (
    <>
      <span className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1">{children}</span>
        <Button
          variant="outline"
          size="xs"
          disabled={pending}
          onClick={text === null ? open : () => setText(null)}
        >
          {file === "log" ? (
            <T context="verb, save the file to this computer">Save</T>
          ) : text === null ? (
            <T context="verb, show the text">Show</T>
          ) : (
            <T context="verb, hide the text">Hide</T>
          )}
        </Button>
      </span>
      {error ? (
        <span role="alert" className="block text-destructive">
          {error}
        </span>
      ) : null}
      {text === null ? null : (
        <pre className="mt-1.5 max-h-60 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
          {text}
        </pre>
      )}
    </>
  );
}

function RunAgain({
  threadRef,
  attempt: { runId, files, policy },
  run: { message, modelSelection },
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly attempt: ComputeRunAttempt;
  readonly run: NonNullable<ReturnType<typeof threadRun>>;
  readonly onClose: () => void;
}) {
  const view = useOwnerWindow();
  const projectId = useThreadShell(threadRef)?.projectId;
  const newThread = useNewThreadHandler();
  if (files === null || !projectId) return null;
  if (computeRunFilesRemoved({ files }))
    return (
      <p className="me-auto self-center text-sm text-muted-foreground">
        <T>Can’t run again: its files were removed.</T>
      </p>
    );
  const { environmentId, threadId } = threadRef;
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        if (view !== window) void window.desktopBridge?.revealWindow();
        onClose();
        void newThread(scopeProjectRef(environmentId, projectId), {
          prompt: stripInlineContextReferences(message),
          envMode: "local",
        }).then((opened) => {
          if (opened === null) return;
          const { setDraftThreadContext, setModelSelection } = useComposerDraftStore.getState();
          setDraftThreadContext(opened.draftId, {
            place: "sandbox",
            runtimeMode: policy.runtimeMode,
            fromRun: {
              threadId,
              runId,
              files:
                files.kind === "commit" ? { commit: files.commit } : { savedAtMs: files.savedAtMs },
            },
          });
          setModelSelection(opened.draftId, modelSelection, { replaceOptions: true });
        });
      }}
    >
      <T>Run again in a new sandbox…</T>
    </Button>
  );
}
