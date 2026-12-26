import { mailMachine, mailThreads } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { use } from "react";
import { Platform, ScrollView, View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { AppText as Text } from "../../../components/ui/AppText";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { useContentTopInset } from "../../../components/ui/useBarInset";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { InspectorCloseContext } from "../../layout/inspector-bar-store";
import { MailDetailRow, MailThreadDetailRow } from "../MailDetailsPane";
import type { BundleRowState } from "./useMailBundle";

export function MailBundleDetailsPane(props: {
  readonly environmentId: EnvironmentId;
  readonly rows: ReadonlyArray<BundleRowState>;
}) {
  const gt = useGT();
  const closeInspector = use(InspectorCloseContext);
  const contentTopInset = useContentTopInset();
  const { environmentId, rows } = props;
  const ScrollComponent = Platform.OS === "ios" ? NativeScrollView : ScrollView;

  const machines = [...new Set(rows.map(({ summary }) => mailMachine(summary.origin)))];
  const projects = [
    ...new Set(
      rows.flatMap(({ summary }) =>
        summary.origin.claimed.project ? [summary.origin.claimed.project.title] : [],
      ),
    ),
  ];
  const risks = [
    ...new Set(
      rows.flatMap(({ summary, detail }) => {
        const risk = detail?.risk ?? summary.risk;
        return risk === undefined ? [] : [risk];
      }),
    ),
  ];
  const threadMap = new Map<string, MailThreadRef>();
  for (const row of rows) {
    if (row.detail === null) continue;
    for (const thread of mailThreads(row.detail)) {
      const key = JSON.stringify([thread.environmentId, thread.threadId]);
      if (!threadMap.has(key) || threadMap.get(key)?.title === undefined) {
        threadMap.set(key, thread);
      }
    }
  }
  const threads = [...threadMap.values()];

  const detailEntries: ReadonlyArray<
    | { readonly kind: "machine"; readonly value: string }
    | { readonly kind: "project"; readonly value: string }
    | { readonly kind: "risk"; readonly value: string }
  > = [
    ...machines.map((value) => ({ kind: "machine" as const, value })),
    ...projects.map((value) => ({ kind: "project" as const, value })),
    ...risks.map((value) => ({ kind: "risk" as const, value })),
  ];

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
          {detailEntries.length > 0 ? (
            <View className="overflow-hidden rounded-2xl border border-border bg-card">
              {detailEntries.map((entry, index) => {
                const divider = index > 0;
                if (entry.kind === "machine") {
                  return (
                    <MailDetailRow
                      key={`machine:${entry.value}`}
                      icon="server.rack"
                      label={`${gt`Machine`}, ${entry.value}`}
                      divider={divider}
                    >
                      <Text
                        textRole="body"
                        numberOfLines={1}
                        className="min-w-0 flex-1 text-foreground"
                      >
                        {entry.value}
                      </Text>
                    </MailDetailRow>
                  );
                }
                if (entry.kind === "project") {
                  return (
                    <MailDetailRow
                      key={`project:${entry.value}`}
                      icon="folder"
                      label={`${gt`Project`}, ${entry.value}`}
                      divider={divider}
                    >
                      <Text
                        textRole="body"
                        numberOfLines={1}
                        className="min-w-0 flex-1 text-foreground"
                      >
                        {entry.value}
                      </Text>
                    </MailDetailRow>
                  );
                }
                return (
                  <MailDetailRow
                    key={`risk:${entry.value}`}
                    icon="exclamationmark.shield"
                    label={`${gt`Risk`}, ${entry.value}`}
                    divider={divider}
                  >
                    <Text textRole="footnote" className="shrink-0 text-foreground-muted">
                      <T>Risk</T>
                    </Text>
                    <Text textRole="footnote" className="min-w-0 flex-1 text-right text-foreground">
                      {entry.value}
                    </Text>
                  </MailDetailRow>
                );
              })}
            </View>
          ) : null}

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
        </ScrollComponent>
      </ScreenContent>
    </View>
  );
}
