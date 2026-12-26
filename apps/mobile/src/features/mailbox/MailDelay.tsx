import { useAtomValue } from "@effect/atom-react";
import {
  isIndefiniteSnooze,
  pickSnoozePreset,
  resolveSnoozePresets,
} from "@t3tools/client-runtime/state/thread-settled";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { serverEnvironment } from "../../state/server";
import { CustomSnoozeSheet } from "../threads/CustomSnoozeSheet";
import { mailboxEnvironment } from "./mailboxState";
import { saveMailDraft } from "./mailDraft";
import { delayMail, useIsMailSending } from "./mailSend";
import type { MailRef } from "./mailStorage";
import { useMailboxAway } from "./useMailboxAway";
import type { MailReplyControl } from "./useMailReply";

export function mailReturnTime(until: string, locale: string) {
  return new Date(until).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function useMailDelayMenu(control: MailReplyControl, onDelayed: () => void) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { mailRef, mail, usersTurn, sending, awayReason } = control;
  const { environmentId } = mailRef;
  const canDelay = useAtomValue(mailboxEnvironment.delay.permissionAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const enabled =
    usersTurn &&
    canDelay &&
    config !== null &&
    config.environment.capabilities.mailboxDelay === true;
  const itemDisabled = sending || awayReason !== null;
  const now = useNowMinuteMs(enabled);
  const [custom, setCustom] = useState(false);
  if (!enabled) {
    if (custom) setCustom(false);
    return { menus: [], customSheet: null };
  }
  const presets = config.settings.snoozePresets;
  const shown = resolveSnoozePresets(new Date(now), { presets, locale }, m).filter(
    (preset) => !isIndefiniteSnooze(preset.snoozedUntil),
  );
  const apply = async (until: string) => {
    void saveMailDraft(mailRef);
    const result = await delayMail(mailRef, until);
    if (result.state === "delayed") onDelayed();
    else if (result.state === "refused")
      Dialog.alert(gt`"${{ mail: mail.title }}": not put off`, m(result.why));
  };
  const menu: AppBarMenu = {
    title: gt`Put off`,
    icon: "clock",
    items: [
      ...shown.map(({ id, label, whenLabel }) => ({
        id,
        title: label,
        subtitle: whenLabel,
        disabled: itemDisabled,
        onPress: () => {
          const selected = pickSnoozePreset({
            id,
            shown,
            now: new Date(),
            presets,
            locale,
            resolve: m,
          });
          if (selected) void apply(selected.snoozedUntil);
          else
            Dialog.alert(
              gt`Could not put mail off`,
              gt`That time has passed. Choose another time.`,
            );
        },
      })),
      {
        id: "custom",
        title: gt({ context: "custom snooze time" })`Custom…`,
        disabled: itemDisabled,
        onPress: () => setCustom(true),
      },
    ],
  };
  return {
    menus: [menu],
    customSheet: custom ? (
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          purpose="mail"
          onClose={() => setCustom(false)}
          onSnooze={(until) => void apply(until)}
        />
      </View>
    ) : null,
  };
}

type BringBackProps = { readonly mailRef: MailRef; readonly title: string };

export function BringBackMail({ mailRef, title }: BringBackProps) {
  const gt = useGT();
  const m = useMessages();
  const canDelay = useAtomValue(mailboxEnvironment.delay.permissionAtom(mailRef.environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(mailRef.environmentId));
  const away = useMailboxAway();
  const sending = useIsMailSending(mailRef);
  if (!canDelay || config?.environment.capabilities.mailboxDelay !== true) return null;
  const bringBack = async () => {
    const result = await delayMail(mailRef, null);
    if (result.state === "refused")
      Dialog.alert(gt`"${{ mail: title }}": not brought back`, m(result.why));
  };
  return (
    <Button
      label={gt`Bring back now`}
      size="compact"
      tone="secondary"
      disabled={sending || away !== null}
      onPress={() => void bringBack()}
    />
  );
}

export function MailDelayedNotice(props: BringBackProps & { readonly until: string }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <View
      accessibilityLiveRegion="polite"
      className="mb-4 flex-row flex-wrap items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5"
    >
      <SymbolView name="clock" size={16} tintColorClassName="accent-icon-muted" />
      <Text textRole="footnote" className="min-w-32 flex-1 text-foreground">
        {gt`Put off until ${{ when: mailReturnTime(props.until, locale) }}`}
      </Text>
      <BringBackMail mailRef={props.mailRef} title={props.title} />
    </View>
  );
}
