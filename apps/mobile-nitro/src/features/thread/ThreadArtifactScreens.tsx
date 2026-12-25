import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef, ThreadArtifactsOverview } from "@t3tools/contracts";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { resolveHighlightLanguage } from "../../lib/highlightLanguage.ts";
import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { SourceView } from "../files/SourceView.tsx";
import { ForgeListMoreRow } from "../forge/ForgeListRow.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";
import {
  artifactErrorText,
  artifactExists,
  artifactLabel,
  artifactNoteLabel,
  artifactTitle,
  codeAsMarkdown,
  currentVersions,
  groupArtifactNotes,
  isMarkdownArtifact,
  shownArtifact,
  useThreadArtifactHistory,
} from "./threadArtifacts.ts";

type Navigation = StackNavigationProp<DetailRoutes>;
type ArtifactParams = DetailRoutes["ThreadArtifact"];

const artifactParamsOf = ({
  environmentId,
  threadId,
  note,
}: ScopedThreadRef & { readonly note?: string | undefined }): ArtifactParams => ({
  environmentId,
  threadId,
  ...(note === undefined ? {} : { note }),
});

const useOverview = ({ environmentId, threadId }: ScopedThreadRef) =>
  useAtomValue(
    serverEnvironment.threadArtifacts({ environmentId, input: { threadId } }),
    (result) => AsyncResult.getOrElse(result, () => null),
  );

export function ThreadArtifactsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, threadId } = useRoute().params as DetailRoutes["ThreadArtifacts"];
  const atom = serverEnvironment.threadArtifacts({ environmentId, input: { threadId } });
  const result = useAtomValue(atom);
  const overview = AsyncResult.getOrElse(result, () => null);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg({ context: "noun, a thread's record and notes" })`Artifacts`) }}
      />
      {overview !== null ? (
        <ArtifactList overview={overview} threadRef={{ environmentId, threadId }} />
      ) : result._tag === "Failure" && !result.waiting ? (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("Could not load artifacts"))}
          detail={artifactErrorText(result.cause, m)}
          actionLabel={m(msg("Try again"))}
          onAction={() => appAtomRegistry.refresh(atom)}
        />
      ) : (
        <ListMessage icon="ellipsis" title={m(msg("Loading…"))} />
      )}
    </View>
  );
}

function ArtifactList(props: {
  readonly overview: ThreadArtifactsOverview;
  readonly threadRef: ScopedThreadRef;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const { record, notes, updatedAt, behind, cloudflare, enabled } = props.overview;
  const { saved, kept } = groupArtifactNotes(notes);

  if (record === null && notes.length === 0) {
    return (
      <ListMessage
        icon="doc.text"
        title={m(msg("No artifacts yet"))}
        detail={
          enabled
            ? m(
                msg(
                  "This thread's record starts with your second message, or your first when it is long. Designs and checklists that agents save show up here too.",
                ),
              )
            : m(
                msg(
                  "Thread records are off. Turn them on in Settings → Threads, on the web or desktop.",
                ),
              )
        }
      />
    );
  }

  const status = [
    updatedAt === null
      ? null
      : m(msg`Last changed: ${{ time: formatMessageTimestamp(updatedAt) }}.`),
    behind ? m(msg("An update is on its way.")) : null,
    cloudflare === "failing" ? m(msg("Not saved to Cloudflare. T3 Code tries again.")) : null,
  ]
    .filter((line) => line !== null)
    .join(" ");
  const recordStatus =
    record === null || record.asks === 0
      ? undefined
      : record.unfinishedAsks === 0
        ? m(msg("All done"))
        : m(msg`${{ unfinished: record.unfinishedAsks }} of ${{ total: record.asks }} not done`);
  const noteRow = (name: string) => (
    <GroupedRow
      key={name}
      icon="doc.text"
      title={artifactNoteLabel(name)}
      chevron
      onPress={() => navigation.push("ThreadArtifact", { ...props.threadRef, note: name })}
    />
  );
  return (
    <ScrollPage gap={24} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
      {record === null ? null : (
        <GroupedSection key="record">
          <GroupedRow
            icon="list.bullet"
            title={m(msg({ context: "noun, what T3 wrote down about a thread" })`Record`)}
            {...(recordStatus === undefined ? {} : { subtitle: recordStatus })}
            chevron
            onPress={() => navigation.push("ThreadArtifact", props.threadRef)}
          />
        </GroupedSection>
      )}
      {saved.length === 0 ? null : (
        <GroupedSection
          key="notes"
          title={m(msg({ context: "noun, files agents saved for a thread" })`Notes`)}
        >
          {saved.map(noteRow)}
        </GroupedSection>
      )}
      {kept.length === 0 ? null : (
        <GroupedSection key="kept" title={m(msg("Files from the sandbox"))}>
          {kept.map(noteRow)}
        </GroupedSection>
      )}
      <GroupedSection key="all-changes">
        <GroupedRow
          icon="clock"
          title={m(msg("All changes"))}
          chevron
          onPress={() =>
            navigation.push("ThreadArtifactHistory", { ...props.threadRef, all: true })
          }
        />
      </GroupedSection>
      {status === "" ? null : (
        <Text
          key="status"
          fontSize={13}
          color={theme.muted}
          numberOfLines={0}
          layout={{ paddingLeft: 8, paddingRight: 8 }}
        >
          {status}
        </Text>
      )}
    </ScrollPage>
  );
}

function ArtifactReader(props: {
  readonly params: ArtifactParams;
  readonly version?: string;
  readonly footer?: ReactNode;
  readonly menuItems?: ReadonlyArray<MenuItem>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const { environmentId, threadId, note } = props.params;
  const preferredWrap = useAtomValue(preferencesAtom, (preferences) => preferences.codeWordBreak);
  const [chosenWrap, setChosenWrap] = useState<boolean | null>(null);
  const [selectingText, setSelectingText] = useState(false);
  const wordWrap = chosenWrap ?? preferredWrap;
  const overview = useOverview({ environmentId, threadId });
  const atom = serverEnvironment.threadArtifact(
    {
      environmentId,
      input: {
        threadId,
        ...(note === undefined ? {} : { note }),
        ...(props.version === undefined ? {} : { version: props.version }),
      },
    },
    overview?.updatedAt ?? undefined,
  );
  const result = useAtomValue(atom);
  const text = shownArtifact(result)?.text ?? null;
  const refresh = () => appAtomRegistry.refresh(atom);
  const markdown = isMarkdownArtifact(note);
  const title = artifactTitle(note, m);
  const menuItems: MenuItem[] = [
    ...(props.menuItems ?? []),
    ...(text === null || markdown
      ? []
      : [
          {
            id: "word-wrap",
            title: wordWrap ? m(msg("Disable word wrap")) : m(msg("Enable word wrap")),
            icon: "text.alignleft",
            disabled: selectingText,
            onPress: () => setChosenWrap(!wordWrap),
          },
          {
            id: "select-text",
            title: selectingText ? m(msg("Done selecting")) : m(msg("Select text")),
            icon: "character.cursor.ibeam",
            onPress: () => setSelectingText(!selectingText),
          },
        ]),
    ...(text === null
      ? []
      : [
          {
            id: "copy-contents",
            title: m(msg("Copy contents")),
            icon: "doc.on.doc",
            onPress: () => copyText(text),
          },
        ]),
  ];

  const body = (() => {
    if (text === null) {
      return result._tag === "Failure" && !result.waiting ? (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("Could not load artifacts"))}
          detail={artifactErrorText(result.cause, m)}
          actionLabel={m(msg("Try again"))}
          onAction={refresh}
        />
      ) : (
        <ListMessage icon="ellipsis" title={m(msg("Loading…"))} />
      );
    }
    if (markdown || selectingText) {
      return (
        <ScrollView layout={{ flex: 1 }}>
          <ScrollViewContent
            layout={{
              paddingTop: 12,
              paddingBottom: 32,
              paddingLeft: insets.left + 16,
              paddingRight: insets.right + 16,
            }}
          >
            {!markdown ? (
              <Markdown
                text={codeAsMarkdown(text, resolveHighlightLanguage({ path: title.text }))}
              />
            ) : props.version === undefined ? (
              <MessageMarkdown threadRef={{ environmentId, threadId }} text={text} />
            ) : (
              <Markdown text={text} />
            )}
          </ScrollViewContent>
        </ScrollView>
      );
    }
    return (
      <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
        <SourceView
          path={title.text}
          contents={text}
          wordWrap={wordWrap}
          refreshing={result.waiting}
          onRefresh={refresh}
        />
      </View>
    );
  })();

  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: markdown || text === null ? theme.screen : theme.codeBackground }}
    >
      <NavigationBar title={title} menu={{ title: m(msg("More actions")), items: menuItems }} />
      <View layout={{ flex: 1 }}>{body}</View>
      {props.footer}
    </View>
  );
}

export function ThreadArtifactScreen() {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const params = artifactParamsOf(useRoute().params as ArtifactParams);
  return (
    <ArtifactReader
      params={params}
      menuItems={[
        {
          id: "earlier-versions",
          title: m(msg("Earlier versions")),
          icon: "clock",
          onPress: () => navigation.push("ThreadArtifactHistory", params),
        },
      ]}
    />
  );
}

export function ThreadArtifactVersionScreen() {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom", "left", "right");
  const navigation = useNavigation<Navigation>();
  const route = useRoute().params as DetailRoutes["ThreadArtifactVersion"];
  const params = artifactParamsOf(route);
  const exists = artifactExists(useOverview(params), params.note);
  const time = formatMessageTimestamp(route.at);
  return (
    <ArtifactReader
      params={params}
      version={route.version}
      footer={
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingTop: 4,
            paddingBottom: insets.bottom + 4,
            paddingLeft: insets.left + 16,
            paddingRight: insets.right + 16,
            minHeight: 48 + insets.bottom,
          }}
          style={{ background: theme.groupedCard }}
        >
          <Text fontSize={13} color={theme.foreground} numberOfLines={2} layout={{ flex: 1 }}>
            {exists || params.note === undefined
              ? m(msg`Earlier version: ${{ time }}`)
              : m(msg`This note was deleted. Version: ${{ time }}`)}
          </Text>
          {exists ? (
            <Button
              tone="text"
              compact
              label={m(msg("Show the latest"))}
              onPress={() => navigation.popTo("ThreadArtifact", params)}
            />
          ) : null}
        </View>
      }
    />
  );
}

export function ThreadArtifactHistoryScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const route = useRoute().params as DetailRoutes["ThreadArtifactHistory"];
  const all = route.all === true;
  const params = artifactParamsOf(route);
  const { note, ...threadRef } = params;
  const overview = useOverview(threadRef);
  const history = useThreadArtifactHistory(
    threadRef,
    all ? { all } : params,
    overview?.updatedAt ?? undefined,
  );
  const { changes, behind } = history;
  const current = currentVersions(changes, overview, behind);

  const openChange = (change: (typeof changes)[number]) => {
    const target = artifactParamsOf({ ...threadRef, note: change.note ?? undefined });
    if (!current.has(change)) {
      navigation.push("ThreadArtifactVersion", {
        ...target,
        version: change.version,
        at: change.at,
      });
    } else if (all) {
      navigation.push("ThreadArtifact", target);
    } else {
      navigation.popTo("ThreadArtifact", target);
    }
  };

  const body = (() => {
    if (!history.loaded) {
      return history.error === null ? (
        <ListMessage icon="ellipsis" title={m(msg("Loading…"))} />
      ) : (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("Could not load artifacts"))}
          detail={history.error}
          actionLabel={m(msg("Try again"))}
          onAction={history.retry}
        />
      );
    }
    if (changes.length === 0) {
      return (
        <ListMessage
          icon="clock"
          title={m(msg("No earlier versions"))}
          detail={m(msg("Changes show up here."))}
        />
      );
    }
    return (
      <ScrollPage lazy paddingBottom={24}>
        {behind ? (
          <Text
            key="behind"
            fontSize={13}
            color={theme.muted}
            numberOfLines={0}
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
          >
            {m(msg("Newer changes are on their way."))}
          </Text>
        ) : null}
        {changes.map((change) => {
          const time = formatMessageTimestamp(change.at);
          const about = all ? `${artifactLabel(change.note, m)} · ${time}` : time;
          return (
            <GroupedRow
              key={`${change.version}:${change.note ?? ""}`}
              title={change.summary || about}
              {...(change.summary ? { subtitle: about } : {})}
              {...(current.has(change)
                ? { detail: m(msg({ context: "the newest version" })`Latest`) }
                : {})}
              chevron
              onPress={() => openChange(change)}
            />
          );
        })}
        {history.hasMore || history.loading || history.error !== null ? (
          <ForgeListMoreRow
            key={`more:${changes.length}`}
            loading={history.loading}
            error={history.error}
            onLoadMore={history.loadMore}
            onRetry={history.retry}
          />
        ) : null}
      </ScrollPage>
    );
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={
          all
            ? { text: m(msg("All changes")) }
            : { text: m(msg("Earlier versions")), subtitle: artifactTitle(note, m).text }
        }
      />
      {body}
    </View>
  );
}
