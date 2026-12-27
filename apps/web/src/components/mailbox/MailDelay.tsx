import {
  isIndefiniteSnooze,
  snoozeDayTimeLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import type { MailId, MailMessageId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getFormattingLocale } from "~/i18n/runtime";
import { formatShortTimestamp, formatUpcomingTimestamp } from "~/timestampFormat";

import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozeChoice, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { delayMailBatch, useIsAnyMailSending, useIsMailSending } from "./mailSend";
import type { MailRef } from "./mailStorage";
import { useMailVoice } from "./MailVoice";

export function MailDelayButton({
  mailRef,
  mailIds,
  bundleId,
  mailTitle,
  previousUntil,
  disabled = false,
  onDelayed,
}: {
  mailRef: MailRef;
  mailIds?: ReadonlyArray<MailId>;
  bundleId?: string;
  mailTitle: string;
  previousUntil: string | null;
  disabled?: boolean;
  onDelayed: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const allMailIds: readonly [MailId, ...ReadonlyArray<MailId>] =
    mailIds !== undefined && mailIds.length > 0
      ? [mailIds[0]!, ...mailIds.slice(1)]
      : [mailRef.mailId];
  const busy = useIsAnyMailSending(mailRef.environmentId, allMailIds) || disabled;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const customRequestRef = useRef<{
    readonly key: string;
    readonly controller: AbortController;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<ReadonlyArray<SnoozePreset>>([]);
  const targetKey =
    bundleId !== undefined
      ? `${mailRef.environmentId}:bundle:${bundleId}`
      : `${mailRef.environmentId}:${mailRef.mailId}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels an open custom-delay dialog when this mail leaves the screen
  useEffect(() => {
    const pending = customRequestRef.current;
    if (pending !== null && pending.key !== targetKey) {
      pending.controller.abort();
      customRequestRef.current = null;
    }
    return () => {
      customRequestRef.current?.controller.abort();
      customRequestRef.current = null;
    };
  }, [targetKey]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      if (busy) return;
      setPresets(
        resolveSnoozePresets(new Date(), timestampFormat, mailRef.environmentId, m).filter(
          (preset) => !isIndefiniteSnooze(preset.snoozedUntil),
        ),
      );
    }
    setOpen(nextOpen);
  };

  const applyDelay = useStableCallback(async (until: string) => {
    if (busy) return;
    const wasDelayed = previousUntil !== null;
    const result = await delayMailBatch({
      environmentId: mailRef.environmentId,
      mailIds: allMailIds,
      until,
      previousUntil,
      ...(bundleId === undefined ? {} : { bundleId }),
    });
    if (result.state === "delayed") {
      if (!wasDelayed) onDelayed();
      return;
    }
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection`,
        description: gt`"${{ mail: mailTitle }}" may already be put off. The list updates once you're back online.`,
      });
      return;
    }
    if (result.state === "refused") {
      toastManager.add({
        type: "error",
        title: gt`"${{ mail: mailTitle }}": not put off`,
        description: m(result.why),
      });
    }
  });

  const choosePreset = async (id: string) => {
    if (busy) return;
    const picked = pickSnoozeChoice(presets, id, timestampFormat, mailRef.environmentId, m);
    if (!picked) {
      toastManager.add({
        type: "warning",
        title: gt`Could not put mail off`,
        description: gt`That time has passed. Choose another time.`,
      });
      return;
    }
    await applyDelay(picked.snoozedUntil);
  };

  const chooseCustom = async () => {
    if (busy) return;
    customRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const pending = { key: targetKey, controller };
    customRequestRef.current = pending;
    const choice = await requestCustomSnooze({
      anchor: triggerRef.current,
      m,
      chain: false,
      subject: "mail",
      label: mailTitle,
      signal: controller.signal,
    });
    if (customRequestRef.current === pending) customRequestRef.current = null;
    if (controller.signal.aborted || !choice) return;
    await applyDelay(choice.snoozedUntil);
  };

  return (
    <Menu open={open && !busy} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        label={<T>Put off</T>}
        render={
          <MenuTrigger
            render={
              <Button
                ref={triggerRef}
                size="icon-sm"
                variant="ghost"
                className="[-webkit-app-region:no-drag]"
                aria-disabled={busy || undefined}
                aria-label={gt`Put off`}
              />
            }
          />
        }
      >
        <ClockIcon />
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="end">
        {presets.map((preset) => (
          <MenuItem key={preset.id} onClick={() => void choosePreset(preset.id)}>
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem onClick={() => void chooseCustom()}>
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function MailDelayedNotice({
  mailRef,
  mailTitle,
  until,
  waitingReplyId,
  canDelay,
}: {
  mailRef: MailRef;
  mailTitle: string;
  until: string;
  waitingReplyId?: MailMessageId | undefined;
  canDelay: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowMinuteMs();
  const when = formatUpcomingTimestamp(until, timestampFormat, now, undefined, m);

  return (
    <div className="mb-4">
      <Alert variant="info" size="compact" role="status">
        <ClockIcon />
        <AlertDescription>
          {waitingReplyId ? gt`Reply due ${{ when }}` : gt`Put off until ${{ when }}`}
        </AlertDescription>
        {canDelay ? (
          <AlertAction>
            <BringBackMailButton
              mailRef={mailRef}
              mailTitle={mailTitle}
              waitingReplyId={waitingReplyId}
            />
          </AlertAction>
        ) : null}
      </Alert>
    </div>
  );
}

export function MailReturnTime({ until }: { until: string }) {
  const format = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowMinuteMs();
  const locale = getFormattingLocale();
  return (
    <time dateTime={until}>
      {snoozeDayTimeLabel(
        new Date(until),
        new Date(now),
        (date) => formatShortTimestamp(date.toISOString(), format, locale),
        locale,
      )}
    </time>
  );
}

export function BringBackMailButton({
  mailRef,
  mailTitle,
  waitingReplyId,
  inList = false,
}: {
  mailRef: MailRef;
  mailTitle: string;
  waitingReplyId?: MailMessageId | undefined;
  inList?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const sending = useIsMailSending(mailRef);
  const sendPending = useMailVoice()?.sendPending === true;
  const disabled = sending || sendPending;
  const bringBack = async () => {
    if (disabled) return;
    const result = await delayMailBatch({
      environmentId: mailRef.environmentId,
      mailIds: [mailRef.mailId],
      until: null,
      waitingReplyId,
    });
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection`,
        description: gt`"${{ mail: mailTitle }}" may already be back. The list updates once you're back online.`,
      });
      return;
    }
    if (result.state === "refused") {
      toastManager.add({
        type: "error",
        title: gt`"${{ mail: mailTitle }}": not brought back`,
        description: m(result.why),
      });
    }
  };

  if (inList) {
    return (
      <InlineButton
        tone="muted"
        touchTarget="padded"
        disabled={disabled}
        onClick={() => void bringBack()}
      >
        <T>Bring back now</T>
      </InlineButton>
    );
  }

  return (
    <Button size="xs" variant="outline" disabled={disabled} onClick={() => void bringBack()}>
      <T>Bring back now</T>
    </Button>
  );
}
