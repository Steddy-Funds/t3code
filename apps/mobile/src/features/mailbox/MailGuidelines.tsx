import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useEnvironmentQuery } from "../../state/query";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { mailboxEnvironment } from "./mailboxState";

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:[-*>]|\d+\.)\s+/, "")
        .replaceAll(/[*_`]/g, "")
        .trim(),
    )
    .find((line) => line !== "" && !line.startsWith("#")) ?? "";

export function MailGuidelines(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { data } = useEnvironmentQuery(
    mailboxEnvironment.guidelines({ environmentId: props.environmentId, input: {} }),
  );
  const markdownStyles = useMarkdownPreviewStyles();
  if (!data?.text) return null;
  const preview = firstLine(data.text);

  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Spend guidelines`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((current) => !current)}
        className="min-h-[44px] flex-row items-center gap-2 px-3.5 py-2.5 active:bg-subtle/70"
      >
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="dollarsign" size={15} tintColorClassName="accent-icon-muted" />
        </View>
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="shrink-0 font-t3-semibold text-foreground"
        >
          <T>Spend guidelines</T>
        </Text>
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {open ? "" : preview}
        </Text>
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView
            name={open ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
        </View>
      </Pressable>
      {open ? (
        <View
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="border-border px-3.5 py-3"
        >
          <SelectableMarkdownText
            markdown={data.text}
            textStyle={markdownStyles.nativeTextStyle}
            onLinkPress={(href) => void tryOpenWebLink(href, "markdown-link")}
          />
        </View>
      ) : null}
    </View>
  );
}
