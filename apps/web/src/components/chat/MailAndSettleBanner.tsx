import type { OrchestrationV2MailAndSettle } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg } from "gt-react";
import { AlertCircleIcon, CircleAlertIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type FailedMailAndSettle = Extract<OrchestrationV2MailAndSettle, { readonly state: "failed" }>;
type ActiveMailAndSettle = Extract<
  OrchestrationV2MailAndSettle,
  { readonly state: "armed" | "pending_settle" }
>;

function failureTitle(state: FailedMailAndSettle, m: MessageResolver): string {
  switch (state.reason) {
    case "needs_input":
      return state.mailId === undefined
        ? m(msg("Needs your input"))
        : m(msg("Mailed, waiting for your input"));
    case "turn_failed":
      return state.mailId === undefined
        ? m(msg("Turn failed before settling"))
        : m(msg("Mailed, turn failed before settling"));
    case "turn_interrupted":
      return state.mailId === undefined
        ? m(msg("Turn stopped before settling"))
        : m(msg("Mailed, turn stopped before settling"));
    case "empty_reply":
      return m(msg("No reply to mail"));
    case "delivery_failed":
      return m(msg("Could not deliver mail"));
  }
}

export function mailAndSettleWaitingForInputBannerItem(
  input: {
    readonly state: ActiveMailAndSettle;
  },
  m: MessageResolver,
): ComposerBannerStackItem {
  const isPendingSettle = input.state.state === "pending_settle";

  return {
    id: `mail-and-settle-waiting:${input.state.state}:${isPendingSettle ? input.state.mailId : input.state.armedAt}`,
    variant: "warning",
    icon: <CircleAlertIcon />,
    title: isPendingSettle
      ? m(msg("Mailed, waiting for your input"))
      : m(msg("Waiting for your input")),
    description: isPendingSettle
      ? m(msg("Answer the prompt below to settle this thread."))
      : m(msg("Answer the prompt below to mail and settle.")),
    actions: isPendingSettle ? (
      <Button
        size="xs"
        variant="outline"
        render={<Link to="/mailbox/$mailId" params={{ mailId: input.state.mailId }} />}
      >
        {m(msg("Open mail"))}
      </Button>
    ) : undefined,
  };
}

export function mailAndSettleFailureBannerItem(
  input: {
    readonly state: FailedMailAndSettle;
    readonly canOperateThread: boolean;
    readonly onReArm: () => void;
    readonly onDismiss: () => void;
  },
  m: MessageResolver,
): ComposerBannerStackItem {
  const isNeedsInput = input.state.reason === "needs_input";
  const mailId = input.state.mailId;

  return {
    id: `mail-and-settle-failed:${input.state.failedAt}:${input.state.reason}`,
    variant: isNeedsInput ? "warning" : "error",
    icon: isNeedsInput ? <CircleAlertIcon /> : <AlertCircleIcon />,
    title: failureTitle(input.state, m),
    description: input.state.message,
    actions:
      mailId !== undefined ? (
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/mailbox/$mailId" params={{ mailId }} />}
        >
          {m(msg("Open mail"))}
        </Button>
      ) : input.canOperateThread && !isNeedsInput ? (
        <Button type="button" size="xs" variant="outline" onClick={input.onReArm}>
          {m(msg("Arm next send"))}
        </Button>
      ) : undefined,
    dismissLabel: m(msg("Dismiss mail and settle notice")),
    onDismiss: input.onDismiss,
  };
}
