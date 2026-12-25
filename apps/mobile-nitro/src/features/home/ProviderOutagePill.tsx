import {
  isLoginNotice,
  type LoginNotice,
  loginSince,
  type UserNotice,
  userNoticeCountTitle,
  userNoticeTitle,
  userNoticeTitleWithMachines,
} from "@t3tools/client-runtime/gateway-logins";
import {
  type OutageNotice,
  outageAction,
  outageEndKnown,
  outageExplanation,
  outagePlace,
  outageTimeText,
} from "@t3tools/client-runtime/provider-outages";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import type { ReactNode } from "react";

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
  readonly notices: readonly [UserNotice, ...UserNotice[]];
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
    ? userNoticeCountTitle(notices)
    : expanded
      ? userNoticeTitle(first, language)
      : userNoticeTitleWithMachines(first, language);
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
              {notices.map((notice, index) => {
                const place = {
                  titled: several,
                  divider: index > 0,
                };
                return isLoginNotice(notice) ? (
                  <LoginRow key={notice.key} notice={notice} {...place} />
                ) : (
                  <OutageRow
                    key={notice.key}
                    notice={notice}
                    {...place}
                    onLeave={() => props.onExpandedChange(false)}
                  />
                );
              })}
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

interface RowPlace {
  readonly titled: boolean;
  readonly divider: boolean;
}

function OutageRow(
  props: RowPlace & { readonly notice: OutageNotice; readonly onLeave: () => void },
) {
  const m = useMessages();
  const format = useOutageFormat();
  const { notice, titled, divider } = props;
  const check = useOutageCheck(notice.standing);
  const place = outagePlace(notice, { brief: titled });
  const explanation = titled ? null : outageExplanation(notice.kind);
  const time = check.checkedJustNow
    ? m(msg("Checked just now"))
    : !titled || outageEndKnown(notice, format)
      ? m(outageTimeText(notice, format))
      : null;
  return (
    <NoticeRow
      notice={notice}
      titled={titled}
      divider={divider}
      button={<OutageButton notice={notice} check={check} onLeave={props.onLeave} />}
    >
      <NoticeLine>
        {[typeof place === "string" ? place : m(place), time].filter(Boolean).join(" · ")}
      </NoticeLine>
      {explanation === null ? null : <NoticeLine>{m(explanation)}</NoticeLine>}
    </NoticeRow>
  );
}

function LoginRow({ notice, ...rowPlace }: RowPlace & { readonly notice: LoginNotice }) {
  const m = useMessages();
  const format = useOutageFormat();
  const { dashboardUrl } = notice;
  return (
    <NoticeRow
      {...rowPlace}
      notice={notice}
      button={
        dashboardUrl === null ? null : (
          <Button
            label={m(msg("Sign in"))}
            tone="primary"
            compact
            onPress={() => openUrl(dashboardUrl)}
          />
        )
      }
    >
      {notice.logins.map((need) => (
        <NoticeLine key={need.key}>{`${need.login} · ${m(loginSince(need, format))}`}</NoticeLine>
      ))}
    </NoticeRow>
  );
}

function NoticeRow(
  props: RowPlace & {
    readonly notice: UserNotice;
    readonly button: ReactNode;
    readonly children: ReactNode;
  },
) {
  const theme = useTheme();
  const m = useMessages();
  const language = useOutageLanguage();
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
        {props.titled ? <OutageLogo cause={props.notice} /> : null}
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          {props.titled ? (
            <Text fontSize={13} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {m(userNoticeTitle(props.notice, language))}
            </Text>
          ) : null}
          {props.children}
        </View>
        {props.button}
      </View>
    </View>
  );
}

function NoticeLine({ children }: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={12} color={theme.muted} numberOfLines={0}>
      {children}
    </Text>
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
