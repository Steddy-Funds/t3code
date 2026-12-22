import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  computeChangesGaps,
  computeFilesNote,
  computeFilesRevision,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeChanges,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { type ReactNode, useMemo, useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ContentBand, ContentStatus } from "../../components/ui/ContentBand";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  useContentTopInset,
  useSheetContentBottomInset,
  useUnadjustedBottomInset,
} from "../../components/ui/useBarInset";
import type { MessageResolver } from "../../i18n/messages";
import { computeEnvironment } from "../../state/compute";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { environmentThreadDetails } from "../../state/threads";
import { resolveNativeReviewDiffView } from "../diffs/nativeReviewDiffSurface";
import { basename, fileRoutePathSegments } from "../files/filePath";
import { FileTreeBrowser } from "../files/FileTreeBrowser";
import { SourceFileSurface } from "../files/SourceFileSurface";
import {
  getCachedNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../review/nativeReviewDiffAdapter";
import {
  buildReviewParsedDiff,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
} from "../review/reviewModel";
import { useNativeReviewDiffBridge } from "../review/useNativeReviewDiffBridge";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export interface SandboxScreenProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
  /** The way to this machine's own files. */
  readonly hostCopy: { readonly label: string; readonly open: () => void };
}

/** What the sandbox's files are read under: the thread's last change, and where they are. */
const useFilesRevision = ({ threadRef, status }: SandboxScreenProps) =>
  computeFilesRevision(
    useAtomValue(environmentThreadDetails.workspaceMutationIdAtom(threadRef)) ?? null,
    status,
  );

function SandboxScreen({
  title,
  about,
  source,
  status,
  hostCopy,
  onRefresh,
  children,
}: SandboxScreenProps & {
  readonly title: string;
  /** Before the time of the last save, such as the folder's name. */
  readonly about: string;
  readonly source: { readonly savedAtMs?: number } | null;
  readonly onRefresh: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const back = () => navigation.goBack();
  const note = source && computeFilesNote(source, status, savedAtLabel, m);
  return (
    <View className="flex-1 bg-sheet">
      <AppBar
        title={title}
        subtitle={[about, note].filter(Boolean).join(" · ")}
        onBack={back}
        onBackToList={back}
        hideBottomBorder
        menus={[
          {
            title: gt`File actions`,
            icon: "ellipsis",
            items: [
              {
                id: "host-copy",
                title: hostCopy.label,
                icon: "laptopcomputer",
                onPress: hostCopy.open,
              },
            ],
          },
        ]}
        refresh={{ accessibilityLabel: gt`Refresh files`, onPress: onRefresh }}
      />
      <ScreenContent>{children}</ScreenContent>
    </View>
  );
}

function Unreadable({
  hostCopy,
  detail,
  onRetry,
}: SandboxScreenProps & { readonly detail: string; readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center px-6">
      <EmptyState
        variant="plain"
        title={gt`Files unavailable`}
        detail={detail}
        action={
          <View className="gap-2">
            <Button label={gt`Try again`} tone="secondary" onPress={onRetry} />
            <Button label={hostCopy.label} tone="secondary" onPress={hostCopy.open} />
          </View>
        }
      />
    </View>
  );
}

/** Nothing is selected in a sandbox's tree, and an open folder is read without a call. */
const nothing = () => {};

/** The files of a sandboxed thread, each folder read when it is opened. */
export function SandboxFiles(props: SandboxScreenProps) {
  const {
    threadRef: { environmentId, threadId },
    binding: { roots, revision: bindingRevision },
  } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const revision = useFilesRevision(props);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [pulled, setPulled] = useState(false);
  const bottomPadding = useUnadjustedBottomInset();
  const atom = useMemo(
    () =>
      computeEnvironment.folders(environmentId, { threadId, bindingRevision }, expanded, revision),
    [environmentId, threadId, bindingRevision, expanded, revision],
  );
  const { top, entries, loading, truncated, failure } = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  if (pulled && loading.size === 0) setPulled(false);
  const error = failure && formatEnvironmentQueryError(failure, m);
  return (
    <SandboxScreen
      {...props}
      title={gt({ context: "screen title, workspace files" })`Files`}
      about={basename(roots[0] ?? "")}
      source={top}
      onRefresh={refresh}
    >
      {top === null && error !== null ? (
        <Unreadable {...props} detail={error} onRetry={refresh} />
      ) : (
        <FileTreeBrowser
          revealSelection={nothing}
          expandedPaths={expanded}
          setExpandedPaths={setExpanded}
          entries={entries}
          loadingDirectories={loading}
          onLoadDirectory={nothing}
          error={error ?? (truncated ? gt`A folder has more files than are listed.` : null)}
          isPending={loading.has("")}
          isRefreshing={pulled && loading.size > 0}
          searchQuery=""
          searchResultPaths={null}
          searchTruncated={false}
          selectedPath={null}
          onRefresh={() => {
            setPulled(true);
            refresh();
          }}
          onSelectFile={(path) =>
            navigation.dispatch(
              StackActions.push("ThreadFile", {
                environmentId: String(environmentId),
                threadId: String(threadId),
                path: fileRoutePathSegments(path),
              }),
            )
          }
          bottomPadding={bottomPadding}
        />
      )}
    </SandboxScreen>
  );
}

/** One text file of a sandboxed thread. */
export function SandboxFile({
  path,
  line,
  ...props
}: SandboxScreenProps & { readonly path: string; readonly line: number | null }) {
  const {
    threadRef: { environmentId, threadId },
    binding: { revision: bindingRevision },
  } = props;
  const gt = useGT();
  const revision = useFilesRevision(props);
  const topInset = useContentTopInset();
  const { data, error, refresh } = useEnvironmentQuery(
    revisionedQuery(
      computeEnvironment.file({ environmentId, input: { threadId, bindingRevision, path } }),
      revision,
    ),
  );
  const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  return (
    <SandboxScreen
      {...props}
      title={basename(path)}
      about={parent}
      source={data}
      onRefresh={refresh}
    >
      {error !== null ? (
        <Unreadable {...props} detail={error} onRetry={refresh} />
      ) : data === null ? (
        <View style={{ paddingTop: topInset }}>
          <ContentStatus loading detail={gt`Loading file…`} />
        </View>
      ) : data.content.includes("\0") ? (
        <Unreadable
          {...props}
          detail={gt`Only text files can be shown from a sandbox.`}
          onRetry={refresh}
        />
      ) : (
        <View className="flex-1" style={data.truncated ? { paddingTop: topInset } : undefined}>
          {data.truncated ? (
            <ContentBand>
              <Text className="text-xs leading-normal text-foreground-muted">
                <T>You see the first megabyte of this file.</T>
              </Text>
            </ContentBand>
          ) : null}
          <SourceFileSurface
            key={line}
            contents={data.content}
            path={path}
            initialLine={line}
            headerInsetTop={data.truncated ? 0 : undefined}
            onRefresh={refresh}
          />
        </View>
      )}
    </SandboxScreen>
  );
}

/** The patch's files, and after them those that the patch lacks. */
function parseChanges(
  { files, patch }: ComputeChanges,
  key: string,
  resolve: MessageResolver,
  notice: string,
): ReviewParsedDiff {
  if (files.length === 0) return { kind: "empty" };
  const parsed = buildReviewParsedDiff(patch, key, resolve);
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
            notice,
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

/** What a sandboxed thread changed since its sandbox started, committed or not. */
export function SandboxChanges(props: SandboxScreenProps) {
  const {
    threadRef,
    binding: { revision: bindingRevision },
  } = props;
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const revision = useFilesRevision(props);
  const topInset = useContentTopInset();
  const bottomInset = useSheetContentBottomInset();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    revisionedQuery(
      computeEnvironment.changes({ environmentId, input: { threadId, bindingRevision } }),
      revision,
      { queued: true },
    ),
  );
  const key = `sandbox:${scopedThreadKey(threadRef)}`;
  const notice = gt`Could not display file preview.`;
  const parsed = useMemo(
    (): ReviewParsedDiff =>
      data === null ? { kind: "empty" } : parseChanges(data, key, m, notice),
    [data, key, m, notice],
  );
  const diff = getCachedNativeReviewDiffData({ parsedDiff: parsed, locale, resolve: m });
  const gaps = data && computeChangesGaps(data, m);
  const notes = [error, parsed.kind === "files" ? gaps : null].filter((note) => note !== null);
  const counts =
    parsed.kind === "files"
      ? `+${formatDiffCount(parsed.additions)} −${formatDiffCount(parsed.deletions)}`
      : "";
  return (
    <SandboxScreen
      {...props}
      title={gt`Review changes`}
      about={counts}
      source={data}
      onRefresh={refresh}
    >
      {data === null && error !== null ? (
        <Unreadable {...props} detail={error} onRetry={refresh} />
      ) : (
        <View className="flex-1" style={notes.length > 0 ? { paddingTop: topInset } : undefined}>
          {notes.map((note) => (
            <ContentBand key={note}>
              <Text className="text-xs leading-normal text-foreground-muted">{note}</Text>
            </ContentBand>
          ))}
          {parsed.kind === "files" ? (
            <ChangesDiff
              diffKey={key}
              patch={data?.patch ?? ""}
              data={diff}
              topInset={notes.length > 0 ? 0 : topInset}
              bottomInset={bottomInset}
              refreshing={isPending}
              onRefresh={refresh}
            />
          ) : (
            <View style={{ paddingTop: notes.length > 0 ? 0 : topInset }}>
              {data === null ? (
                <ContentStatus loading detail={gt`Loading diff…`} />
              ) : (
                <ContentStatus
                  title={gt`No changes`}
                  detail={gaps ?? gt`Nothing has changed since this sandbox started.`}
                />
              )}
            </View>
          )}
        </View>
      )}
    </SandboxScreen>
  );
}

function ChangesDiff({
  diffKey,
  patch,
  data,
  topInset,
  bottomInset,
  refreshing,
  onRefresh,
}: {
  readonly diffKey: string;
  readonly patch: string;
  readonly data: ReturnType<typeof getCachedNativeReviewDiffData>;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
}) {
  const [NativeReviewDiffView] = useState(() => resolveNativeReviewDiffView());
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { themeAppearance } = useAppearancePreferences();
  const [collapsed, setCollapsed] = useState<ReadonlyArray<string>>([]);
  const bridge = useNativeReviewDiffBridge({
    threadKey: diffKey,
    sectionId: "changes",
    diff: patch,
    data,
    collapsedFileIds: collapsed,
    viewedFileIds: NONE,
    selectedRowIds: NONE,
    canHighlight: true,
  });
  if (NativeReviewDiffView === null)
    return (
      <ScrollView contentContainerStyle={{ paddingTop: topInset, paddingBottom: bottomInset }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} bounces={false}>
          <Text selectable className="px-4 font-mono text-xs leading-relaxed text-foreground">
            {patch}
          </Text>
        </ScrollView>
      </ScrollView>
    );
  return (
    <View
      className="min-w-0 flex-1"
      collapsable={false}
      style={{ backgroundColor: bridge.theme.background }}
    >
      <NativeReviewDiffView
        collapsable={false}
        refreshing={refreshing}
        onPullToRefresh={onRefresh}
        style={StyleSheet.absoluteFill}
        appearanceScheme={themeAppearance}
        collapsedFileIdsJson={bridge.collapsedFileIdsJson}
        collapsedCommentIdsJson={bridge.collapsedCommentIdsJson}
        contentResetKey={diffKey}
        contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
        contentInsetTop={topInset}
        contentInsetBottom={bottomInset}
        rowHeight={nativeReviewDiffStyle.rowHeight}
        rowsJson={bridge.rowsJson}
        selectedRowIdsJson={bridge.selectedRowIdsJson}
        styleJson={bridge.styleJson}
        themeJson={bridge.themeJson}
        tokensPatchJson={bridge.tokensPatchJson}
        tokensResetKey={bridge.tokensResetKey}
        viewedFileIdsJson={bridge.viewedFileIdsJson}
        onDebug={bridge.onDebug}
        onToggleFile={({ nativeEvent: { fileId } }) => {
          if (fileId)
            setCollapsed((current) =>
              current.includes(fileId)
                ? current.filter((id) => id !== fileId)
                : [...current, fileId],
            );
        }}
      />
    </View>
  );
}

const NONE: ReadonlyArray<string> = [];
