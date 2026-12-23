import {
  computeChangesGaps,
  computeFilesNote,
  computeFilesRevision,
} from "@t3tools/client-runtime/state/compute";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeChangedFile,
  ComputeChanges,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { basenameOfPath } from "~/pierre-icons";
import type { FileTabMode } from "~/rightPanelStore";
import { computeEnvironment } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import FileBrowserPanel from "../files/FileBrowserPanel";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
} from "../files/fileSurfaceChrome";
import { PatchFilePreview } from "../files/PatchFilePreview";
import { Empty, EmptyDescription, EmptyHeader } from "../ui/empty";
import { useSandboxTime } from "./SandboxStatus";

export interface SandboxPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  /** Changes when the thread may have changed files. */
  readonly activity: string | null;
  /** Beside the title: the way to this machine's own files. */
  readonly hostCopy: ReactNode;
  /** The same beside “Try again” when the sandbox can't be read. */
  readonly elsewhere: ReactNode;
}

function PanelTitle({
  title,
  status,
  source,
  children,
}: {
  readonly title: string;
  readonly status: ComputeBindingStatus;
  readonly source: { readonly savedAtMs?: number } | null;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const note = source === null ? null : computeFilesNote(source, status, formatTime, m);
  return (
    <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
      <BoxIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium text-xs">{title}</span>
      {note === null ? null : (
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{note}</span>
      )}
      {children}
    </div>
  );
}

/** The files of a sandboxed thread, each folder read when it is opened. */
export function SandboxFiles({
  threadRef: { environmentId, threadId },
  status,
  binding,
  activity,
  hostCopy,
  onOpenFile,
}: SandboxPanelProps & {
  readonly onOpenFile: (path: string, tabMode?: FileTabMode) => void;
}) {
  const gt = useGT();
  const [root = ""] = binding.roots;
  const sandbox = { threadId, bindingRevision: binding.revision };
  const key = `${threadId}:${binding.revision}`;
  const [source, setSource] = useState<{ readonly key: string; readonly savedAtMs?: number }>();
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PanelTitle title={gt`Files`} status={status} source={source?.key === key ? source : null}>
        {hostCopy}
      </PanelTitle>
      <FileBrowserPanel
        key={key}
        environmentId={environmentId}
        cwd={root}
        projectName={basenameOfPath(root)}
        sandbox={sandbox}
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        answersPanelFind
        workspaceMutationId={computeFilesRevision(activity, status)}
        onSavedAt={(savedAtMs) => setSource({ key, ...(savedAtMs !== null && { savedAtMs }) })}
      />
    </div>
  );
}

/** What a sandboxed thread changed since its sandbox started, committed or not. */
export function SandboxChanges({
  threadRef: { environmentId, threadId },
  status,
  binding,
  activity,
  hostCopy,
  elsewhere,
}: SandboxPanelProps) {
  const gt = useGT();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    revisionedQuery(
      computeEnvironment.changes({
        environmentId,
        input: { threadId, bindingRevision: binding.revision },
      }),
      computeFilesRevision(activity, status),
      { queued: true },
    ),
  );
  return (
    <div className="@container/file-surface flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PanelTitle title={gt`Changes`} status={status} source={data}>
        <FileSurfaceAction label={gt`Refresh`} onPress={refresh}>
          <RefreshIcon refreshing={isPending} />
        </FileSurfaceAction>
        {hostCopy}
      </PanelTitle>
      {data === null ? (
        error === null ? (
          <FileSurfaceLoading />
        ) : (
          <FileSurfaceFailure message={error} onRetry={refresh} actions={elsewhere} />
        )
      ) : (
        <>
          {error === null ? null : <FileSurfaceNotice>{error}</FileSurfaceNotice>}
          <ChangesView
            changes={data}
            cacheKey={`sandbox:${environmentId}:${threadId}`}
            empty={<T>Nothing has changed since this sandbox started.</T>}
          />
        </>
      )}
    </div>
  );
}

/** The changed files over their patch. */
export function ChangesView({
  changes: { files, patch, ...left },
  cacheKey,
  empty,
}: {
  readonly changes: ComputeChanges;
  readonly cacheKey: string;
  readonly empty: ReactNode;
}) {
  const m = useMessages();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const gaps = computeChangesGaps(left, m);
  const list = (select?: (path: string) => void, selectedPath: string | null = null) => (
    <ChangedFiles files={files} selectedPath={selectedPath} onSelect={select} />
  );
  return (
    <>
      {gaps === null ? null : (
        <p role="status" className="shrink-0 px-3 py-2 text-muted-foreground text-xs">
          {gaps}
        </p>
      )}
      {patch !== "" ? (
        <PatchFilePreview
          name="changes.diff"
          text={patch}
          cacheKey={cacheKey}
          wordWrap={wordWrap}
          renderFiles={list}
        />
      ) : files.length > 0 ? (
        list()
      ) : gaps !== null ? null : (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyDescription>{empty}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </>
  );
}

function ChangedFiles({
  files,
  selectedPath,
  onSelect,
}: {
  readonly files: ReadonlyArray<ComputeChangedFile>;
  readonly selectedPath: string | null;
  readonly onSelect: ((path: string) => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ul
      aria-label={gt`Changed files`}
      className="max-h-1/3 shrink-0 divide-y divide-border/60 overflow-y-auto border-b border-border/60"
    >
      {files.map(({ path, previousPath, additions, deletions }) => (
        <li key={path}>
          <button
            type="button"
            disabled={onSelect === undefined}
            aria-current={path === selectedPath || undefined}
            onClick={() => onSelect?.(path)}
            className={cn(
              "flex w-full items-center gap-3 px-3 py-1.5 text-left text-xs enabled:hover:bg-accent",
              path === selectedPath && "bg-accent",
            )}
          >
            <span className="min-w-0 flex-1 font-mono wrap-anywhere">
              {previousPath === undefined ? path : `${previousPath} → ${path}`}
            </span>
            {additions === null || deletions === null ? null : (
              <DiffStatLabel additions={additions} deletions={deletions} layout="inline" />
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
