import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isLinkedThreadWorking,
  type LinkedThreadFailure,
  type LinkedThreadTarget,
  linkedThreadFailure,
} from "@t3tools/client-runtime/linked-thread";
import { splitUserMessageQuotes } from "@t3tools/client-runtime/signed-message-ui";
import { makeShownThreadSelector } from "@t3tools/client-runtime/state/stopped-agents";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { peerLinkEnvironment } from "../../state/peerLinks.ts";
import { useEnvironmentRoster } from "../../state/signedMessages.ts";
import { Button } from "../../ui/Button.tsx";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { FiredMessageDetails, FiredViewChip, firedMessageWords } from "./FiredMessage.tsx";
import { openThreadLink } from "./MessageMarkdown.tsx";
import { QuoteCard } from "./QuoteCard.tsx";

/** One feed entry, reading rows only: what needs the thread's environment is left out. */
export function LinkedThreadEntry(props: {
  readonly entry: ThreadFeedEntry;
  readonly target: LinkedThreadTarget;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const roster = useEnvironmentRoster(props.target.environmentId);
  const { entry, target } = props;
  if (entry.type === "activity-group") {
    return (
      <View layout={{ gap: 6 }}>
        {entry.activities.map((activity) => (
          <Text
            key={activity.id}
            fontSize={12}
            color={activity.status === "failure" ? theme.danger : theme.muted}
            numberOfLines={1}
            iosRenderer="label"
          >
            {activity.summary}
          </Text>
        ))}
      </View>
    );
  }
  if (entry.type === "sent-message") return <Markdown text={entry.text} />;
  if (entry.type !== "message") return null;
  const viaRef = { environmentId: target.viaEnvironmentId, threadId: target.threadId };
  const openLinkedRef = (ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) =>
    openThreadLink(navigation, viaRef, {
      environmentId: ref.environmentId,
      threadId: ref.threadId,
    });
  const presentation = resolveUserMessagePresentation(entry.message);
  const { fired } = presentation;
  if (fired) {
    const words = firedMessageWords(fired.text);
    const pictureCount =
      entry.message.attachments?.filter((attachment) => attachment.type === "image").length ?? 0;
    return (
      <View layout={{ alignSelf: "flex-end", alignItems: "flex-end", marginLeft: 40, gap: 6 }}>
        {words.trim().length > 0 ? (
          <View
            layout={{
              paddingLeft: 14,
              paddingRight: 14,
              paddingTop: 10,
              paddingBottom: 10,
            }}
            style={{ background: theme.userBubble, cornerRadius: 18 }}
          >
            <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
              {words}
            </Text>
          </View>
        ) : null}
        <FiredViewChip records={entry.message.context?.records} summaries={fired.quote.chips} />
        <FiredMessageDetails
          environmentId={target.environmentId}
          viaEnvironmentId={target.viaEnvironmentId}
          fired={fired}
          pictureCount={pictureCount}
          roster={roster}
          onOpenFiredThread={openLinkedRef}
          onOpenMessageRef={openLinkedRef}
        />
      </View>
    );
  }
  if (entry.message.role === "user") {
    const signedQuoteSplit = splitUserMessageQuotes(
      entry.message.text,
      entry.message.context?.records,
    );
    const text = signedQuoteSplit.text.trim();
    if (text.length === 0 && signedQuoteSplit.quotes.length === 0) return null;
    return (
      <View layout={{ alignSelf: "flex-end", alignItems: "flex-end", marginLeft: 40, gap: 6 }}>
        {presentation.attribution === "t3code" ? (
          <Text fontSize={11} fontWeight="medium" color={theme.muted}>
            {m(msg("Sent by T3 Code"))}
          </Text>
        ) : null}
        <View
          layout={{
            gap: 8,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 10,
            paddingBottom: 10,
          }}
          style={{ background: theme.userBubble, cornerRadius: 18 }}
        >
          {text.length > 0 ? (
            <Text fontSize={14} color={theme.userBubbleForeground} numberOfLines={0}>
              {text}
            </Text>
          ) : null}
          {signedQuoteSplit.quotes.map(({ record, start }) => (
            <QuoteCard
              key={`quote-${start}`}
              environmentId={target.environmentId}
              record={record}
              onOpenMessageRef={openLinkedRef}
            />
          ))}
        </View>
      </View>
    );
  }
  if (entry.message.text.trim() === "") return null;
  return <Markdown text={entry.message.text} />;
}

function FailureCard(props: {
  readonly failure: LinkedThreadFailure;
  readonly stale: boolean;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View
      layout={{ gap: 4, padding: 14, borderWidth: 1 }}
      style={{
        background: theme.dangerBackground,
        borderColor: theme.dangerBorder,
        cornerRadius: 16,
      }}
    >
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {props.failure.title}
      </Text>
      <Text fontSize={14} color={theme.danger} numberOfLines={0}>
        {props.stale
          ? `${props.failure.detail} ${m(msg("Showing what was read before."))}`
          : props.failure.detail}
      </Text>
      {props.failure.retryable ? (
        <View layout={{ marginTop: 8 }}>
          <Button label={m(msg("Try again"))} compact onPress={props.onRetry} />
        </View>
      ) : null}
    </View>
  );
}

export type LinkedThreadInspectorProps = DetailRoutes["LinkedThread"] & {
  readonly onMaximize: () => void;
  readonly onBackToAgents?: () => void;
};

/**
 * apps/mobile's LinkedThreadSheet: a linked environment's thread, read through the environment
 * this app is connected to. The app never connects to the linked one, so the view only reads.
 */
export function LinkedThreadScreen(props?: { readonly inspector?: LinkedThreadInspectorProps }) {
  const locale = useLocale();
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom", "left", "right");
  const routeParams = useRoute().params as DetailRoutes["LinkedThread"];
  const inspector = props?.inspector;
  const params = inspector ?? routeParams;
  const [target] = useState<LinkedThreadTarget>(() => ({
    viaEnvironmentId: EnvironmentId.make(params.viaEnvironmentId),
    environmentId: EnvironmentId.make(params.environmentId),
    threadId: ThreadId.make(params.threadId),
    label: params.label,
    title: params.title ?? null,
  }));
  const [viewTarget] = useState(() => ({
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  }));
  const via =
    useAtomValue(
      environmentPresentations.presentationAtom(target.viaEnvironmentId),
      (presentation) => presentation?.entry.target.label,
    ) ?? m(msg("this environment"));
  // The stream runs while this screen is mounted; what it last showed stays for a return visit.
  const live = useAtomValue(peerLinkEnvironment.threadView(viewTarget));
  const retry = useAtomRefresh(peerLinkEnvironment.threadView(viewTarget));
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  const error = (live._tag === "Failure" ? Cause.squash(live.cause) : null) ?? view?.error ?? null;
  const failure =
    error === null ? null : linkedThreadFailure(error, { via, label: target.label }, m);
  const [showThread] = useState(makeShownThreadSelector);
  const projection = view?.thread.projection ? showThread(view.thread.projection) : null;
  const [feedCache] = useState(createThreadFeedCache);
  const feed =
    projection === null
      ? []
      : buildThreadFeed(projection.visibleTurnItems, {
          attempts: projection.attempts,
          nodes: projection.nodes,
          cache: feedCache,
          resolve: m,
          locale,
        });
  const working = projection !== null && isLinkedThreadWorking(projection);
  const showHistoryError =
    view !== null && view.thread.historyCursor !== null && view.history.failed;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {inspector === undefined ? null : (
        <NavigationBar
          title={{
            text: params.title ?? m(msg`Thread on ${{ label: params.label }}`),
            subtitle: params.label,
          }}
          actions={{
            items: [
              ...(inspector.onBackToAgents === undefined
                ? []
                : [
                    {
                      id: "back-to-agents",
                      title: m(msg("Agents")),
                      systemImage: "chevron.left",
                    },
                  ]),
              {
                id: "maximize",
                title: m(msg("Expand")),
                systemImage: "arrow.up.left.and.arrow.down.right",
              },
            ],
            onSelect: (id) => {
              if (id === "back-to-agents") inspector.onBackToAgents?.();
              else inspector.onMaximize();
            },
          }}
        />
      )}
      <ScrollPage gap={12} paddingTop={12} paddingBottom={12} paddingHorizontal={20}>
        {view === null || projection === null ? (
          failure === null ? (
            <View
              key="reading"
              layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 24 }}
            >
              <ActivityIndicator />
              <Text fontSize={14} color={theme.muted}>
                {m(msg`Reading from ${{ label: target.label }}…`)}
              </Text>
            </View>
          ) : (
            <FailureCard key="failure" failure={failure} stale={false} onRetry={retry} />
          )
        ) : (
          <>
            {view.thread.historyCursor !== null ? (
              <View key="earlier" layout={{ alignItems: "center", gap: 4 }}>
                <View>
                  <Button
                    label={view.history.loading ? m(msg("Loading…")) : m(msg("Load earlier"))}
                    tone="text"
                    compact
                    disabled={view.history.loading}
                    onPress={view.loadEarlier}
                  />
                </View>
                {showHistoryError ? (
                  <Text fontSize={12} color={theme.danger} textAlign="center">
                    {m(msg("Could not load earlier turns. Try again."))}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {feed.length === 0 ? (
              <Text key="empty" fontSize={14} color={theme.muted}>
                {m(msg("Nothing in this thread yet."))}
              </Text>
            ) : null}
            {feed.map((entry) => (
              <LinkedThreadEntry key={entry.id} entry={entry} target={target} />
            ))}
            {failure === null ? null : (
              <FailureCard key="failure" failure={failure} stale onRetry={retry} />
            )}
          </>
        )}
      </ScrollPage>
      <GlassSurface
        cornerRadius={22}
        layout={{
          marginLeft: insets.left + 12,
          marginRight: insets.right + 12,
          marginBottom: Math.max(insets.bottom, 10) + 6,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
          gap: 2,
        }}
      >
        <Text fontSize={14} fontWeight="bold" color={theme.foreground}>
          {m(msg("Read-only"))}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {working
            ? m(msg`On ${{ label: target.label }} via ${{ via }} · Working`)
            : m(msg`On ${{ label: target.label }} via ${{ via }}`)}
        </Text>
      </GlassSurface>
    </View>
  );
}
