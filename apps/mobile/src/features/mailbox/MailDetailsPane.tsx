import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mailAgentName, mailMachine, mailThreads } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailDetail, MailThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { use, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentConnection } from "../../state/presentation";
import { InspectorCloseContext } from "../layout/inspector-bar-store";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";

export function MailDetailsPane(props: {
  readonly environmentId: EnvironmentId;
  readonly mail: MailDetail;
  readonly showOriginal: boolean;
  readonly onToggleOriginal: () => void;
}) {
  const gt = useGT();
  const closeInspector = use(InspectorCloseContext);
  const contentTopInset = useContentTopInset();
  const { mail, environmentId, showOriginal, onToggleOriginal } = props;
  const { claimed } = mail.origin;
  const machine = mailMachine(mail.origin);
  const threads = mailThreads(mail);
  const isExternal = claimed.origin === "external";
  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Request details`}
        onClose={closeInspector ?? undefined}
        closeAccessibilityLabel={gt`Close request details`}
      />
      <ScreenContent>
        <ScrollComponent
          contentInsetAdjustmentBehavior="never"
          contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: 32,
            gap: 20,
          }}
        >
          <View className="overflow-hidden rounded-2xl border border-border bg-card">
            <MailDetailRow
              icon={isExternal ? "globe" : "robot"}
              label={
                isExternal
                  ? `${gt`Agent`}, ${mailAgentName(mail.origin)}, ${gt({ context: "mail from an agent outside this app" })`External`}`
                  : `${gt`Agent`}, ${mailAgentName(mail.origin)}`
              }
            >
              <Text textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
                {mailAgentName(mail.origin)}
              </Text>
              {isExternal ? (
                <View className="shrink-0 rounded-md bg-subtle px-2 py-0.5">
                  <Text
                    textRole="caption"
                    numberOfLines={1}
                    className="font-t3-medium text-foreground-muted"
                  >
                    <T context="mail from an agent outside this app">External</T>
                  </Text>
                </View>
              ) : null}
            </MailDetailRow>
            <MailDetailRow
              icon="server.rack"
              label={
                claimed.machine === machine
                  ? `${gt`Machine`}, ${machine}`
                  : `${gt`Machine`}, ${machine}, ${gt`calls itself ${{ name: claimed.machine }}`}`
              }
              divider
            >
              <View className="min-w-0 flex-1">
                <Text textRole="body" numberOfLines={1} className="text-foreground">
                  {machine}
                </Text>
                {claimed.machine === machine ? null : (
                  <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                    {gt`calls itself ${{ name: claimed.machine }}`}
                  </Text>
                )}
              </View>
            </MailDetailRow>
            {claimed.project ? (
              <MailDetailRow
                icon="folder"
                label={`${gt`Project`}, ${claimed.project.title}`}
                divider
              >
                <Text textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
                  {claimed.project.title}
                </Text>
              </MailDetailRow>
            ) : null}
            {mail.risk === undefined ? null : (
              <MailDetailRow
                icon="exclamationmark.shield"
                label={`${gt`Risk`}, ${mail.risk}`}
                divider
              >
                <Text textRole="footnote" className="shrink-0 text-foreground-muted">
                  <T>Risk</T>
                </Text>
                <Text textRole="footnote" className="min-w-0 flex-1 text-right text-foreground">
                  {mail.risk}
                </Text>
              </MailDetailRow>
            )}
          </View>

          {threads.length > 0 ? (
            <View className="gap-2">
              <Text
                accessibilityRole="header"
                textRole="caption"
                className="px-1 font-t3-semibold uppercase tracking-wider text-foreground-muted"
              >
                <T>Threads</T>
              </Text>
              <View className="overflow-hidden rounded-2xl border border-border bg-card">
                {threads.map((thread, index) => (
                  <MailThreadDetailRow
                    key={`${thread.environmentId}:${thread.threadId}`}
                    viaEnvironmentId={environmentId}
                    thread={thread}
                    divider={index > 0}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {mail.written !== null ? (
            <View className="overflow-hidden rounded-2xl border border-border bg-card">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  showOriginal ? gt`View summarized message` : gt`View original message`
                }
                onPress={() => {
                  onToggleOriginal();
                  closeInspector?.();
                }}
                className="min-h-[44px] flex-row items-center gap-3 px-4 py-3 active:bg-subtle/70"
              >
                <View accessible={false} importantForAccessibility="no-hide-descendants">
                  <SymbolView name="doc.text" size={16} tintColorClassName="accent-icon-muted" />
                </View>
                <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                  {showOriginal ? <T>View summarized message</T> : <T>View original message</T>}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </ScrollComponent>
      </ScreenContent>
    </View>
  );
}

export function MailDetailRow(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly divider?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <View
      accessible
      accessibilityLabel={props.label}
      style={props.divider ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
      className={cn(
        "min-h-[44px] flex-row items-center gap-3 px-4 py-2.5",
        props.divider && "border-border",
      )}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name={props.icon} size={16} tintColorClassName="accent-icon-muted" />
      </View>
      {props.children}
    </View>
  );
}

export function MailThreadDetailRow(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly thread: MailThreadRef;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const closeSheet = use(InspectorSheetContext);
  const openThreadLink = useOpenThreadLink(props.viaEnvironmentId);
  const ref = scopeThreadRef(props.thread.environmentId, props.thread.threadId);
  const shell = useThreadShell(ref);
  const { connection } = useEnvironmentConnection(props.thread.environmentId);
  const isInThisApp = connection !== null;
  const title = shell?.title ?? props.thread.title ?? gt`Thread`;

  const open = () => {
    const go = () => openThreadLink(ref, title);
    if (closeSheet) closeSheet(go);
    else go();
  };

  if (!isInThisApp) {
    return (
      <View
        style={props.divider ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
        className={cn(
          "min-h-[44px] flex-row items-center gap-3 px-4 py-2.5",
          props.divider && "border-border",
        )}
      >
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="bubble.left" size={16} tintColorClassName="accent-icon-muted" />
        </View>
        <Text textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground-muted">
          {title}
        </Text>
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={open}
      style={props.divider ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
      className={cn(
        "min-h-[44px] flex-row items-center gap-3 px-4 py-2.5 active:bg-subtle/70",
        props.divider && "border-border",
      )}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name="bubble.left" size={16} tintColorClassName="accent-icon-muted" />
      </View>
      <Text textRole="body" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
        {title}
      </Text>
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name="arrow.up.right" size={14} tintColorClassName="accent-icon-muted" />
      </View>
    </Pressable>
  );
}
