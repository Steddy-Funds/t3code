import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  type ScopedThreadRef,
  type ThreadArtifactsOverview,
  ThreadId,
} from "@t3tools/contracts";
import { LegendList } from "@legendapp/list/react-native";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { FileMarkdownPreview } from "../files/FileMarkdownPreview";
import { FilePreviewLoading } from "../files/FilePreviewFeedback";
import { SourceFileSurface } from "../files/SourceFileSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  artifactExists,
  artifactFailureText,
  artifactLabel,
  artifactNoteLabel,
  artifactNoteTitle,
  currentVersions,
  groupArtifactNotes,
  isMarkdownArtifact,
  isRemovedArtifact,
  useThreadArtifactHistory,
} from "./threadArtifacts";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

type ThreadParams = { readonly environmentId: string; readonly threadId: string };
type ArtifactParams = ThreadParams & { readonly note?: string };
type HistoryParams = ArtifactParams & { readonly all?: true };
type VersionParams = ArtifactParams & { readonly version: string; readonly at: string };

const threadRefOf = (params: ThreadParams): ScopedThreadRef => ({
  environmentId: EnvironmentId.make(params.environmentId),
  threadId: ThreadId.make(params.threadId),
});

const artifactParamsOf = ({
  environmentId,
  threadId,
  note,
}: ThreadParams & { readonly note?: string | undefined }): ArtifactParams => ({
  environmentId,
  threadId,
  ...(note === undefined ? {} : { note }),
});

function useThreadArtifacts({ environmentId, threadId }: ScopedThreadRef) {
  return useEnvironmentQuery(
    serverEnvironment.threadArtifacts({ environmentId, input: { threadId } }),
  );
}

function ArtifactPage(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly menuItems?: ReadonlyArray<AppBarMenuItem>;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        onBack={() => navigation.goBack()}
        menus={
          props.menuItems?.length
            ? [{ title: gt`More actions`, icon: "ellipsis", items: props.menuItems }]
            : []
        }
      />
      <ScreenContent>{props.children}</ScreenContent>
    </View>
  );
}

function ArtifactsUnavailable(props: { readonly detail: string; readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center bg-sheet px-6">
      <EmptyState
        title={gt`Could not load artifacts`}
        detail={props.detail}
        actionLabel={gt`Try again`}
        onAction={props.onRetry}
      />
    </View>
  );
}

function ArtifactQueryBody<A>(props: {
  readonly query: EnvironmentQueryView<A>;
  readonly data: A | null;
  readonly children: (data: A) => ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { error, failure, isPending, refresh } = props.query;
  if (props.data !== null) return props.children(props.data);
  if (error === null || isPending) return <FilePreviewLoading message={gt`Loading…`} />;
  return (
    <ArtifactsUnavailable detail={artifactFailureText(failure, m) ?? error} onRetry={refresh} />
  );
}

export function ThreadArtifactsRouteScreen({ route }: StaticScreenProps<ThreadParams>) {
  const gt = useGT();
  const { environmentId, threadId } = threadRefOf(route.params);
  const query = useThreadArtifacts({ environmentId, threadId });
  return (
    <ArtifactPage title={gt({ context: "noun, a thread's record and notes" })`Artifacts`}>
      <ArtifactQueryBody query={query} data={query.data}>
        {(overview) => <ArtifactList overview={overview} params={route.params} />}
      </ArtifactQueryBody>
    </ArtifactPage>
  );
}

function ArtifactList(props: {
  readonly overview: ThreadArtifactsOverview;
  readonly params: ThreadParams;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const formatTime = useMessageTimeFormatter();
  const { record, notes, updatedAt, behind, cloudflare, enabled } = props.overview;
  const { environmentId, threadId } = props.params;
  const { saved, kept } = groupArtifactNotes(notes);
  const open = (note?: string) =>
    navigation.navigate("ThreadArtifact", artifactParamsOf({ environmentId, threadId, note }));

  if (record === null && notes.length === 0) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title={gt`No artifacts yet`}
          detail={
            enabled
              ? gt`This thread's record starts with your second message, or your first when it is long. Designs and checklists that agents save show up here too.`
              : gt`Thread records are off. Turn them on in Settings → Threads, on the web or desktop.`
          }
        />
      </View>
    );
  }

  const status = [
    updatedAt === null ? null : gt`Last changed: ${{ time: formatTime(updatedAt) }}.`,
    behind ? gt`An update is on its way.` : null,
    cloudflare === "failing" ? gt`Not saved to Cloudflare. T3 Code tries again.` : null,
  ]
    .filter((line) => line !== null)
    .join(" ");
  const noteRow = (name: string) => (
    <ListRow
      key={name}
      icon="doc.text"
      label={artifactNoteLabel(name)}
      onPress={() => open(name)}
    />
  );
  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        gap: 24,
        paddingHorizontal: 20,
        paddingTop: 16,
        paddingBottom: Math.max(insets.bottom, 18) + 18,
      }}
    >
      {record === null ? null : (
        <ListSection>
          <ListRow
            icon="list.bullet.indent"
            label={gt({ context: "noun, what T3 wrote down about a thread" })`Record`}
            description={
              record.asks === 0
                ? undefined
                : record.unfinishedAsks === 0
                  ? gt`All done`
                  : gt`${{ unfinished: record.unfinishedAsks }} of ${{ total: record.asks }} not done`
            }
            onPress={() => open()}
          />
        </ListSection>
      )}
      {saved.length === 0 ? null : (
        <ListSection title={gt({ context: "noun, files agents saved for a thread" })`Notes`}>
          {saved.map(noteRow)}
        </ListSection>
      )}
      {kept.length === 0 ? null : (
        <ListSection title={gt`Files from the sandbox`}>{kept.map(noteRow)}</ListSection>
      )}
      <ListSection>
        <ListRow
          icon="clock"
          label={gt`All changes`}
          onPress={() =>
            navigation.navigate("ThreadArtifactHistory", { environmentId, threadId, all: true })
          }
        />
      </ListSection>
      {status === "" ? null : (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {status}
        </Text>
      )}
    </ScreenScrollView>
  );
}

function useArtifactTitle(note: string | undefined) {
  const gt = useGT();
  if (note === undefined) {
    return {
      title: gt({ context: "noun, what T3 wrote down about a thread" })`Record`,
      subtitle: undefined,
    };
  }
  const { title, folder } = artifactNoteTitle(note);
  return { title, subtitle: folder || undefined };
}

function ArtifactReader(props: {
  readonly params: ArtifactParams;
  readonly version?: string;
  readonly footer?: ReactNode;
  readonly menuItems?: ReadonlyArray<AppBarMenuItem>;
}) {
  const gt = useGT();
  const { note } = props.params;
  const { environmentId, threadId } = threadRefOf(props.params);
  const { title, subtitle } = useArtifactTitle(note);
  const { appearance, setCodeWordBreak } = useAppearancePreferences();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const [selectingText, setSelectingText] = useState(false);
  const overview = useThreadArtifacts({ environmentId, threadId }).data;
  const query = useEnvironmentQuery(
    serverEnvironment.threadArtifact(
      {
        environmentId,
        input: {
          threadId,
          ...(note === undefined ? {} : { note }),
          ...(props.version === undefined ? {} : { version: props.version }),
        },
      },
      overview?.updatedAt ?? undefined,
    ),
  );
  const shown = isRemovedArtifact(query.failure) ? null : query.data;
  const text = shown?.text ?? null;
  const markdown = isMarkdownArtifact(note);
  const linksToFiles = props.version === undefined && selectedThreadCwd !== null;
  const menuItems: AppBarMenuItem[] = [
    ...(props.menuItems ?? []),
    ...(text === null || markdown
      ? []
      : [
          {
            id: "word-wrap",
            title: appearance.codeWordBreak ? gt`Disable word wrap` : gt`Enable word wrap`,
            icon: "text.alignleft",
            onPress: () => setCodeWordBreak(!appearance.codeWordBreak),
          },
          {
            id: "select-text",
            title: selectingText ? gt`Done selecting` : gt`Select text`,
            icon: "character.cursor.ibeam",
            onPress: () => setSelectingText(!selectingText),
          },
        ]),
    ...(text === null
      ? []
      : [
          {
            id: "copy-contents",
            title: gt`Copy contents`,
            icon: "doc.on.doc",
            onPress: () => copyTextWithHaptic(text),
          },
        ]),
  ];
  return (
    <ArtifactPage title={title} subtitle={subtitle} menuItems={menuItems}>
      <View className="flex-1 bg-sheet">
        <ArtifactQueryBody query={query} data={shown}>
          {(artifact) =>
            markdown ? (
              <FileMarkdownPreview
                cwd={selectedThreadCwd ?? ""}
                relativePath=""
                captured={!linksToFiles}
                environmentId={environmentId}
                threadId={threadId}
                markdown={artifact.text}
                onRefresh={query.refresh}
              />
            ) : (
              <SourceFileSurface
                contents={artifact.text}
                path={title}
                selectable={selectingText}
                onRefresh={query.refresh}
              />
            )
          }
        </ArtifactQueryBody>
      </View>
      {props.footer}
    </ArtifactPage>
  );
}

export function ThreadArtifactRouteScreen({ route }: StaticScreenProps<ArtifactParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const params = artifactParamsOf(route.params);
  return (
    <ArtifactReader
      params={params}
      menuItems={[
        {
          id: "earlier-versions",
          title: gt`Earlier versions`,
          icon: "clock",
          onPress: () => navigation.navigate("ThreadArtifactHistory", params),
        },
      ]}
    />
  );
}

export function ThreadArtifactVersionRouteScreen({ route }: StaticScreenProps<VersionParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const formatTime = useMessageTimeFormatter();
  const params = artifactParamsOf(route.params);
  const overview = useThreadArtifacts(threadRefOf(params)).data;
  const exists = artifactExists(overview, params.note);
  const time = formatTime(route.params.at);
  return (
    <ArtifactReader
      params={params}
      version={route.params.version}
      footer={
        <View
          className="min-h-12 flex-row items-center gap-3 border-t border-border bg-card px-4 pt-1"
          style={{ paddingBottom: insets.bottom + 4 }}
        >
          <Text textRole="footnote" className="min-w-0 flex-1 text-foreground">
            {exists || params.note === undefined
              ? gt`Earlier version: ${{ time }}`
              : gt`This note was deleted. Version: ${{ time }}`}
          </Text>
          {exists ? (
            <Button
              tone="text"
              size="compact"
              label={gt`Show the latest`}
              onPress={() => navigation.dispatch(StackActions.popTo("ThreadArtifact", params))}
            />
          ) : null}
        </View>
      }
    />
  );
}

export function ThreadArtifactHistoryRouteScreen({ route }: StaticScreenProps<HistoryParams>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const formatTime = useMessageTimeFormatter();
  const params = artifactParamsOf(route.params);
  const all = route.params.all === true;
  const threadRef = threadRefOf(params);
  const { title } = useArtifactTitle(params.note);
  const overview = useThreadArtifacts(threadRef).data;
  const history = useThreadArtifactHistory(
    threadRef,
    all ? { all } : params,
    overview?.updatedAt ?? undefined,
  );
  const { changes, behind } = history;
  const current = currentVersions(changes, overview, behind);

  const openChange = (change: (typeof changes)[number]) => {
    const target = artifactParamsOf({ ...params, note: change.note ?? undefined });
    if (!current.has(change)) {
      navigation.navigate("ThreadArtifactVersion", {
        ...target,
        version: change.version,
        at: change.at,
      });
    } else if (all) {
      navigation.navigate("ThreadArtifact", target);
    } else {
      navigation.dispatch(StackActions.popTo("ThreadArtifact", target));
    }
  };

  const body = (() => {
    if (!history.loaded) {
      return history.error === null ? (
        <FilePreviewLoading message={gt`Loading…`} />
      ) : (
        <ArtifactsUnavailable detail={history.error} onRetry={history.retry} />
      );
    }
    if (changes.length === 0) {
      return (
        <View className="flex-1 items-center justify-center bg-sheet px-6">
          <EmptyState title={gt`No earlier versions`} detail={gt`Changes show up here.`} />
        </View>
      );
    }
    return (
      <LegendList
        renderScrollComponent={NativeScrollView}
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        data={changes}
        extraData={current}
        keyExtractor={({ version, note }) => `${version}:${note ?? ""}`}
        estimatedItemSize={76}
        recycleItems
        onEndReached={history.hasMore ? history.loadMore : undefined}
        onEndReachedThreshold={0.5}
        ListHeaderComponent={
          behind ? (
            <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
              {gt`Newer changes are on their way.`}
            </Text>
          ) : null
        }
        ListFooterComponent={
          history.error !== null ? (
            <View className="items-center gap-3 px-6 py-5">
              <Text textRole="footnote" className="text-center text-foreground-muted">
                {history.error}
              </Text>
              <Button size="compact" label={gt`Try again`} onPress={history.retry} />
            </View>
          ) : history.loading ? (
            <View className="items-center py-5">
              <AppActivityIndicator />
            </View>
          ) : null
        }
        renderItem={({ item }) => {
          const time = formatTime(item.at);
          const about = all ? `${artifactLabel(item.note, m)} · ${time}` : time;
          return (
            <View className="border-b border-border">
              <ListRow
                label={item.summary || about}
                description={item.summary ? about : undefined}
                detail={
                  current.has(item) ? gt({ context: "the newest version" })`Latest` : undefined
                }
                onPress={() => openChange(item)}
              />
            </View>
          );
        }}
      />
    );
  })();

  return (
    <ArtifactPage
      title={all ? gt`All changes` : gt`Earlier versions`}
      subtitle={all ? undefined : title}
    >
      {body}
    </ArtifactPage>
  );
}
