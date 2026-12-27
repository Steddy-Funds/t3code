import type { StuckMail } from "@t3tools/client-runtime/state/mailbox";
import { useNavigation } from "@react-navigation/native";
import { msg, part, plural, useGT, useMessages, type Msg } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentPresentation } from "../../state/presentation";
import { openSettings } from "../settings/settings-navigation";

const WHY: Record<
  StuckMail["reason"],
  (names: { machine: string; mailbox: string }) => string | Msg
> = {
  unreachable: ({ mailbox }) => msg`${{ mailbox }} doesn't answer. They go when it's back.`,
  link_missing: ({ machine, mailbox }) => msg`${{ machine }} has no link to ${{ mailbox }}.`,
  link_refused: ({ machine, mailbox }) =>
    msg`${{ mailbox }} no longer accepts the link from ${{ machine }}.`,
  link_read_only: ({ machine, mailbox }) =>
    msg`The link from ${{ machine }} to ${{ mailbox }} can only read.`,
  mailbox_too_old: ({ mailbox }) => msg`${{ mailbox }} needs a newer T3 Code.`,
  mail_not_found: ({ mailbox }) => msg`Gone from ${{ mailbox }}. Only the agent can send it again.`,
};

export function StuckMailNotice({ stuck }: { readonly stuck: StuckMail }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { presentation } = useEnvironmentPresentation(stuck.environmentId);
  const machine = presentation?.entry.target.label ?? String(stuck.environmentId);
  const needsLink = stuck.reason.startsWith("link_");
  const title = gt`${plural(
    { count: stuck.count },
    {
      "=1": part`1 mail can't reach ${{ mailbox: stuck.mailboxName }}`,
      other: part`${{ count: stuck.count }} mails can't reach ${{ mailbox: stuck.mailboxName }}`,
    },
  )}`;
  const detail = m(WHY[stuck.reason]({ machine, mailbox: stuck.mailboxName }));

  return (
    <View className="flex-row items-start gap-3 rounded-2xl border border-warning-border bg-warning px-3.5 py-3">
      <View className="pt-0.5" accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView
          name="exclamationmark.triangle"
          size={16}
          tintColorClassName="accent-warning-foreground"
        />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <View accessible accessibilityRole="alert" className="gap-0.5">
          <Text textRole="footnote" className="font-t3-semibold text-warning-foreground">
            {title}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {detail}
          </Text>
        </View>
        {needsLink ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open environments`}
            onPress={() => openSettings(navigation, "SettingsEnvironments")}
            className="mt-1 self-start active:opacity-70"
            hitSlop={8}
          >
            <Text textRole="footnote" className="font-t3-medium text-primary-text">
              {gt`Environments`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
