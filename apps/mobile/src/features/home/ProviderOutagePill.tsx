import { useNavigation } from "@react-navigation/native";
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
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";

import { OutageCheckButton } from "../../components/outages/OutageCheckButton";
import { OutageDot } from "../../components/outages/OutageDot";
import { OutageLogo } from "../../components/outages/OutageLogo";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Toast } from "../../components/ui/Toast";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  type OutageCheck,
  useOutageCheck,
  useOutageFormat,
  useOutageLanguage,
  useOutageNotices,
} from "../../state/providerOutages";
import { openSettings } from "../settings/settings-navigation";

export function ProviderOutagePill(props: {
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly onCollapsedHeightChange: (height: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { height } = useWindowDimensions();
  const language = useOutageLanguage();
  const { notices, dismiss } = useOutageNotices();
  const [first, second] = notices;
  if (first === undefined) return null;
  const several = second !== undefined;
  const title = several
    ? outageCountTitle(notices.length)
    : props.expanded
      ? outageTitle(first, language)
      : outageTitleWithMachines(first, language);
  const close = () => {
    props.onExpandedChange(false);
    dismiss();
  };
  return (
    <Toast
      key={notices.map(({ key }) => key).join(" ")}
      message={m(title)}
      leading={
        several ? (
          <OutageDot tone={notices.some(({ tone }) => tone === "act") ? "act" : "wait"} />
        ) : (
          <OutageLogo cause={first} />
        )
      }
      singleLine
      dismissMode="swipe"
      onDismiss={close}
      expanded={props.expanded}
      onExpandedChange={props.onExpandedChange}
      onCollapsedHeightChange={props.onCollapsedHeightChange}
    >
      <ScrollView style={{ maxHeight: height * 0.45 }}>
        {notices.map((notice, index) => (
          <OutageRow
            key={notice.key}
            notice={notice}
            titled={several}
            divider={index > 0}
            onLeave={() => props.onExpandedChange(false)}
          />
        ))}
      </ScrollView>
      <Pressable
        accessibilityRole="button"
        hitSlop={12}
        onPress={close}
        className="mt-2 self-start active:opacity-70"
      >
        <AppText textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Dismiss`}
        </AppText>
      </Pressable>
    </Toast>
  );
}

function OutageRow(props: {
  readonly notice: OutageNotice;
  readonly titled: boolean;
  readonly divider: boolean;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useOutageFormat();
  const { notice, titled } = props;
  const check = useOutageCheck(notice.standing);
  const place = outagePlace(notice, { brief: titled });
  const explanation = titled ? null : outageExplanation(notice.kind);
  const time = check.checkedJustNow
    ? gt`Checked just now`
    : !titled || outageEndKnown(notice, format)
      ? m(outageTimeText(notice, format))
      : null;
  return (
    <View
      className={
        props.divider
          ? "flex-row items-center gap-3 border-t border-border py-2"
          : "flex-row items-center gap-3 py-2"
      }
    >
      {titled ? <OutageLogo cause={notice} /> : null}
      <View className="min-w-0 flex-1">
        {titled ? (
          <AppText textRole="footnote" className="font-t3-medium text-foreground">
            {m(outageTitle(notice, format))}
          </AppText>
        ) : null}
        <AppText textRole="label" className="text-foreground-muted">
          {[typeof place === "string" ? place : m(place), time].filter(Boolean).join(" · ")}
        </AppText>
        {explanation === null ? null : (
          <AppText textRole="label" className="text-foreground-muted">
            {m(explanation)}
          </AppText>
        )}
      </View>
      <OutageButton notice={notice} check={check} onLeave={props.onLeave} />
    </View>
  );
}

function OutageButton(props: {
  readonly notice: OutageNotice;
  readonly check: OutageCheck;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const openProviders = (environmentId: EnvironmentId) => {
    props.onLeave();
    openSettings(navigation, "SettingsProviderAccounts", { environmentId });
  };
  const action = outageAction(props.notice);
  switch (action?.type) {
    case undefined:
      return null;
    case "check":
      return <OutageCheckButton check={props.check} size="compact" />;
    case "sign_in":
      return (
        <Button
          label={gt`Sign in`}
          tone="primary"
          size="compact"
          onPress={() => openProviders(action.standing.environmentId)}
        />
      );
    case "billing":
      return (
        <Button
          label={gt`Billing`}
          tone="primary"
          size="compact"
          onPress={() => void tryOpenExternalUrl(action.url)}
        />
      );
    case "details":
      return (
        <Button
          label={gt`Details`}
          size="compact"
          onPress={() => openProviders(action.standing.environmentId)}
        />
      );
  }
}
