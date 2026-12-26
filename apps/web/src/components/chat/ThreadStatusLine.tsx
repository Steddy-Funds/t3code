import { isIndefiniteSnooze, snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import type { OrchestrationV2MailAndSettle } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { AlarmClockIcon, CheckCircle2Icon, MailCheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ThreadStatusLine(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly secondaryAction?: ReactNode;
  readonly actionLabel: string;
  readonly actionDisabled?: boolean;
  readonly onAction: () => void;
  // Set for clock-dependent labels to trigger updates.
  readonly clockMinute?: string;
}) {
  return (
    <div
      data-chat-thread-status-line="true"
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) items-center gap-1.5 px-1 pb-2 text-muted-foreground text-xs [&_svg]:size-3.5 [&_svg]:shrink-0"
    >
      {props.icon}
      <span className="min-w-0 truncate">{props.label}</span>
      {props.secondaryAction ? (
        <>
          <span aria-hidden="true">·</span>
          {props.secondaryAction}
        </>
      ) : null}
      <span aria-hidden="true">·</span>
      <InlineButton disabled={props.actionDisabled} onClick={props.onAction}>
        {props.actionLabel}
      </InlineButton>
    </div>
  );
}

export function SnoozedThreadStatusLine(props: {
  readonly snoozedUntil: string | null;
  readonly isUnsnoozing: boolean;
  readonly actionDisabled: boolean;
  readonly onAction: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  // Same rounding as the sidebar's snoozed shelf, so both read the same hour.
  const snoozeNow = `${nowMinute}:00.000Z`;
  const snoozeWake =
    props.snoozedUntil &&
    !isIndefiniteSnooze(props.snoozedUntil) &&
    Date.parse(props.snoozedUntil) > Date.parse(snoozeNow)
      ? snoozeWakeLabel(props.snoozedUntil, { now: snoozeNow }, messages)
      : null;
  return (
    <ThreadStatusLine
      icon={<AlarmClockIcon />}
      label={
        snoozeWake
          ? gt`Snoozed, ${{ remaining: snoozeWake }} left`
          : gt({ context: "thread status" })`Snoozed`
      }
      clockMinute={nowMinute}
      actionLabel={props.isUnsnoozing ? gt`Waking...` : gt`Wake now`}
      actionDisabled={props.actionDisabled}
      onAction={props.onAction}
    />
  );
}

export function SettledThreadStatusLine(props: {
  readonly settledAt: string | null;
  readonly mailAndSettle?: OrchestrationV2MailAndSettle | null;
  readonly isUnsettling: boolean;
  readonly actionDisabled: boolean;
  readonly onAction: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const settledMail = props.mailAndSettle?.state === "settled" ? props.mailAndSettle : null;
  const settledTimestamp = props.settledAt ?? settledMail?.settledAt ?? null;
  const relativeTime = settledTimestamp
    ? formatRelativeTimeLabel(settledTimestamp, nowMs, messages)
    : null;
  const openMailLink =
    settledMail === null ? null : settledMail.mailTitle ? (
      <SharedTooltipTrigger
        render={
          <Link
            to="/mailbox/$mailId"
            params={{ mailId: settledMail.mailId }}
            data-chat-settled-mail-link="true"
            className="shrink-0 whitespace-nowrap font-medium text-foreground/80 transition-colors hover:text-foreground"
          />
        }
        label={settledMail.mailTitle}
      >
        {gt`Open mail`}
      </SharedTooltipTrigger>
    ) : (
      <Link
        to="/mailbox/$mailId"
        params={{ mailId: settledMail.mailId }}
        data-chat-settled-mail-link="true"
        className="shrink-0 whitespace-nowrap font-medium text-foreground/80 transition-colors hover:text-foreground"
      >
        {gt`Open mail`}
      </Link>
    );
  return (
    <ThreadStatusLine
      icon={settledMail !== null ? <MailCheckIcon /> : <CheckCircle2Icon />}
      label={
        settledMail !== null
          ? relativeTime
            ? gt`Mailed & settled ${{ time: relativeTime }}`
            : gt`Mailed & settled`
          : relativeTime
            ? gt`Settled ${{ time: relativeTime }}`
            : gt({ context: "thread status" })`Settled`
      }
      secondaryAction={openMailLink}
      clockMinute={nowMinute}
      actionLabel={props.isUnsettling ? gt`Un-settling...` : gt`Un-settle`}
      actionDisabled={props.actionDisabled}
      onAction={props.onAction}
    />
  );
}
