import { computeFilesNote, computeFilesRevision } from "@t3tools/client-runtime/state/compute";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { computeEnvironment } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { useFileLineReveal } from "../files/FilePreviewPanel";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "../files/fileSurfaceChrome";
import ReadOnlySourcePreview from "../files/ReadOnlySourcePreview";
import { useSandboxTime } from "./SandboxStatus";

/** One text file of a sandboxed thread, read from its sandbox. */
export default function SandboxFile({
  threadRef: { environmentId, threadId },
  status,
  binding,
  path,
  revision,
  revealLine,
  revealRequestId,
  missing,
  elsewhere,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  readonly path: string;
  /** Changes when the thread may have changed files. */
  readonly revision: string | null;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  /** Shown when the sandbox has no such file. */
  readonly missing: ReactNode;
  /** Beside “Try again” when the sandbox can't be read. */
  readonly elsewhere: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useSandboxTime();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const reveal = useFileLineReveal(path, null, revealLine, revealRequestId);
  const { data, error, failure, refresh } = useEnvironmentQuery(
    revisionedQuery(
      computeEnvironment.file({
        environmentId,
        input: { threadId, bindingRevision: binding.revision, path },
      }),
      computeFilesRevision(revision, status),
    ),
  );
  const reason = failure !== null && "code" in failure ? failure : null;
  if (reason?.code === "not_found" && missing !== null) return missing;
  const text =
    error === null && data !== null && !data.content.includes("\0") ? data.content : null;
  const note = data === null ? null : computeFilesNote(data, status, formatTime, m);
  // The sandbox gives out no folders, links or files named like credentials.
  const refused =
    (error === null && data !== null) ||
    (reason?.code === "denied" && (reason.reason === "roots" || reason.reason === "withheld"));
  return (
    <div className="@container/file-surface flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
        <BoxIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{path}</span>
        {note === null ? null : (
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{note}</span>
        )}
        <FileSurfaceAction label={gt`Refresh`} onPress={refresh}>
          <RefreshCwIcon className="size-3.5" />
        </FileSurfaceAction>
        {text === null ? null : (
          <FileSurfaceAction
            label={isCopied ? gt`Copied` : gt`Copy contents`}
            onPress={() => copyToClipboard(text)}
          >
            {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          </FileSurfaceAction>
        )}
      </div>
      <p className="shrink-0 px-3 py-2 text-muted-foreground text-xs">
        {data?.truncated ? (
          <T>This file is in the sandbox. You see its first megabyte and can’t edit it here.</T>
        ) : (
          <T>This file is in the sandbox. You can’t edit it here.</T>
        )}
      </p>
      {text !== null ? (
        <ReadOnlySourcePreview
          name={path}
          text={text}
          cacheKey={`sandbox:${binding.revision}:${path}:${data?.digest ?? ""}`}
          onPostRender={reveal("codeView")}
        />
      ) : refused ? (
        <FileSurfaceFailure message={gt`Only its text files can be shown.`} />
      ) : error !== null ? (
        <FileSurfaceFailure
          message={reason?.code === "not_found" ? gt`The sandbox has no such file.` : error}
          onRetry={refresh}
          actions={elsewhere}
        />
      ) : (
        <FileSurfaceLoading />
      )}
    </div>
  );
}
