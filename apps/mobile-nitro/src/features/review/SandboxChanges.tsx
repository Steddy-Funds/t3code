import { useAtomValue } from "@effect/atom-react";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { computeChangesGaps } from "@t3tools/client-runtime/state/compute";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { ComputeChanges } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { computeEnvironment } from "../../state/compute.ts";
import { formatQueryError } from "../../state/forge.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import {
  SandboxBar,
  type SandboxScreenProps,
  SandboxUnreadable,
  useSandboxFilesRevision,
} from "../thread/SandboxCopy.tsx";
import { getCachedNativeReviewDiffData } from "./nativeReviewDiffAdapter.ts";
import type { NativeReviewDiffRow } from "./nativeReviewDiffTypes.ts";
import { ReviewDiffView } from "./ReviewDiffView.tsx";
import {
  buildReviewParsedDiff,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
} from "./reviewModel.ts";

/** The patch's files, and after them those that the patch lacks. */
function parseChanges(
  { files, patch }: ComputeChanges,
  key: string,
  m: ReturnType<typeof useMessages>,
): ReviewParsedDiff {
  if (files.length === 0) return { kind: "empty" };
  const parsed = buildReviewParsedDiff(patch, key, m);
  const shown = parsed.kind === "files" ? parsed.files : [];
  const paths = new Set(shown.map(({ path }) => path));
  const rest = files.flatMap((file): ReviewRenderableFile[] =>
    paths.has(file.path)
      ? []
      : [
          {
            id: file.path,
            cacheKey: `${key}:${file.path}`,
            path: file.path,
            previousPath: file.previousPath ?? null,
            changeType:
              file.change === "added" ? "new" : file.change === "deleted" ? "deleted" : "change",
            additions: file.additions ?? 0,
            deletions: file.deletions ?? 0,
            languageHint: null,
            additionLines: [],
            deletionLines: [],
            rows: [],
            notice: m(msg("Could not display file preview.")),
          },
        ],
  );
  const total = (side: "additions" | "deletions") =>
    files.reduce((sum, file) => sum + (file[side] ?? 0), 0);
  return {
    kind: "files",
    files: [...shown, ...rest],
    fileCount: files.length,
    additions: total("additions"),
    deletions: total("deletions"),
    notice: null,
  };
}

/** apps/mobile's SandboxChanges: what a thread changed since its sandbox started. */
export function SandboxChanges(screen: SandboxScreenProps) {
  const {
    threadRef,
    binding: { revision: bindingRevision },
  } = screen;
  const { environmentId, threadId } = threadRef;
  const theme = useTheme();
  const m = useMessages();
  const wordWrap = useAtomValue(preferencesAtom, (preferences) => preferences.codeWordBreak);
  const atom = revisionedQuery(
    computeEnvironment.changes({ environmentId, input: { threadId, bindingRevision } }),
    useSandboxFilesRevision(screen),
    { queued: true },
  );
  const result = useAtomValue(atom);
  const refresh = () => appAtomRegistry.refresh(atom);
  const changes = AsyncResult.getOrElse(result, () => null);
  const error = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;
  const key = `sandbox:${scopedThreadKey(threadRef)}`;
  const parsed = useMemo(
    (): ReviewParsedDiff => (changes === null ? { kind: "empty" } : parseChanges(changes, key, m)),
    [changes, key, m],
  );
  const gaps = changes && computeChangesGaps(changes, m);
  const data = useMemo(() => {
    const diff = getCachedNativeReviewDiffData({ parsedDiff: parsed });
    // In the diff, which draws under the navigation bar.
    const notices = [error, gaps].flatMap((text): NativeReviewDiffRow[] =>
      text ? [{ kind: "notice", id: `notice:${text}`, text, tone: "warning" }] : [],
    );
    return notices.length > 0 ? { ...diff, rows: [...notices, ...diff.rows] } : diff;
  }, [parsed, error, gaps]);
  const [collapsed, setCollapsed] = useState<ReadonlyArray<string>>([]);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.codeBackground }}>
      <SandboxBar
        {...screen}
        title={m(msg("Review changes"))}
        about={
          parsed.kind === "files"
            ? `+${formatDiffCount(parsed.additions)} −${formatDiffCount(parsed.deletions)}`
            : ""
        }
        source={changes}
      />
      {changes === null && error !== null ? (
        <SandboxUnreadable {...screen} detail={error} onRetry={refresh} />
      ) : changes === null ? (
        <ListMessage icon="ellipsis" title={m(msg("Loading changes"))} />
      ) : parsed.kind === "files" ? (
        <ReviewDiffView
          data={data}
          contentResetKey={key}
          collapsedFileIds={collapsed}
          viewedFileIds={[]}
          wordWrap={wordWrap}
          refreshing={result.waiting}
          onToggleFile={(fileId) =>
            setCollapsed((current) =>
              current.includes(fileId)
                ? current.filter((id) => id !== fileId)
                : [...current, fileId],
            )
          }
          onPullToRefresh={refresh}
        />
      ) : (
        <ListMessage
          icon="checkmark.circle"
          title={m(msg("No changes"))}
          detail={gaps ?? m(msg("Nothing has changed since this sandbox started."))}
        />
      )}
    </View>
  );
}
