import {
  type OutageNotice,
  outageAction,
  outageCountTitle,
  outageEndKnown,
  outageExplanation,
  outagePlace,
  outageTimeText,
  outageTitle,
  outageTitleWithMachines,
} from "@t3tools/client-runtime/provider-outages";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openProviders } from "../../navigation/rootNavigation.ts";
import { openUrl } from "../../platform/native.ts";
import {
  type OutageCheck,
  useOutageCheck,
  useOutageFormat,
  useOutageLanguage,
} from "../../state/providerOutages.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { OutageCheckButton } from "../outages/OutageCheckButton.tsx";
import { OutageDot } from "../outages/OutageDot.tsx";
import { OutageLogo } from "../outages/OutageLogo.tsx";

export function ProviderOutagePill(props: {
  readonly notices: readonly [OutageNotice, ...OutageNotice[]];
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly onDismiss: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const language = useOutageLanguage();
  const { notices, expanded } = props;
  const [first] = notices;
  const several = notices.length > 1;
  const title = several
    ? outageCountTitle(notices.length)
    : expanded
      ? outageTitle(first, language)
      : outageTitleWithMachines(first, language);
  return (
    <View
      layout={{ borderWidth: 1, overflow: "hidden" }}
      style={{
        background: theme.cardAlt,
        borderColor: theme.border,
        cornerRadius: expanded ? 18 : 22,
      }}
    >
      <Pressable
        onPress={() => props.onExpandedChange(!expanded)}
        layout={{
          minHeight: 42,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 14,
          paddingRight: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        {several ? (
          <OutageDot tone={notices.some(({ tone }) => tone === "act") ? "act" : "wait"} />
        ) : (
          <OutageLogo cause={first} />
        )}
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={expanded ? 0 : 1}
          iosRenderer="label"
          layout={{ flex: 1, minWidth: 0 }}
        >
          {m(title)}
        </Text>
        <Icon name={expanded ? "chevron.up" : "chevron.down"} size={11} color={theme.muted} />
      </Pressable>
      {expanded ? (
        <View layout={{ gap: 8, paddingLeft: 14, paddingRight: 14, paddingBottom: 12 }}>
          <ScrollView
            contentInsetAdjustmentBehavior="never"
            isNestedScrollingEnabled
            layout={{ flex: 0, maxHeight: 280 }}
          >
            <ScrollViewContent>
              {notices.map((notice, index) => (
                <OutageRow
                  key={notice.key}
                  notice={notice}
                  titled={several}
                  divider={index > 0}
                  onLeave={() => props.onExpandedChange(false)}
                />
              ))}
            </ScrollViewContent>
          </ScrollView>
          <Pressable
            onPress={props.onDismiss}
            layout={{ alignSelf: "flex-start", paddingTop: 4, paddingBottom: 4 }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.muted}>
              {m(msg("Dismiss"))}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function OutageRow(props: {
  readonly notice: OutageNotice;
  readonly titled: boolean;
  readonly divider: boolean;
  readonly onLeave: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const format = useOutageFormat();
  const { notice, titled } = props;
  const check = useOutageCheck(notice.standing);
  const place = outagePlace(notice, { brief: titled });
  const explanation = titled ? null : outageExplanation(notice.kind);
  const time = check.checkedJustNow
    ? m(msg("Checked just now"))
    : !titled || outageEndKnown(notice, format)
      ? m(outageTimeText(notice, format))
      : null;
  return (
    <View>
      {props.divider ? (
        <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      ) : null}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        {titled ? <OutageLogo cause={notice} /> : null}
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          {titled ? (
            <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(outageTitle(notice, format))}
            </Text>
          ) : null}
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            {[typeof place === "string" ? place : m(place), time].filter(Boolean).join(" · ")}
          </Text>
          {explanation === null ? null : (
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(explanation)}
            </Text>
          )}
        </View>
        <OutageButton notice={notice} check={check} onLeave={props.onLeave} />
      </View>
    </View>
  );
}

function OutageButton(props: {
  readonly notice: OutageNotice;
  readonly check: OutageCheck;
  readonly onLeave: () => void;
}) {
  const m = useMessages();
  const action = outageAction(props.notice);
  switch (action?.type) {
    case undefined:
      return null;
    case "check":
      return <OutageCheckButton check={props.check} />;
    case "sign_in":
      return (
        <Button
          label={m(msg("Sign in"))}
          tone="primary"
          compact
          onPress={() => {
            props.onLeave();
            openProviders(action.standing.environmentId);
          }}
        />
      );
    case "billing":
      return (
        <Button
          label={m(msg("Billing"))}
          tone="primary"
          compact
          onPress={() => openUrl(action.url)}
        />
      );
    case "details":
      return (
        <Button
          label={m(msg("Details"))}
          compact
          onPress={() => {
            props.onLeave();
            openProviders(action.standing.environmentId);
          }}
        />
      );
  }
}
