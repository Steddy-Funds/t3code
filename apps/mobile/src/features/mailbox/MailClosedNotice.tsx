import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import { askedMailQuestion, saidAnswer } from "@t3tools/client-runtime/state/mailQuestions";
import {
  isUsersTurn,
  newestAgentSeq,
  type UserMailMessage,
} from "@t3tools/client-runtime/state/mailReply";
import type { MailClosing, MailDetail, MailSurface } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import { doneId, useWasSentHere } from "./mailSend";

export type ClosedMeanwhile =
  | { readonly how: "withdrawn"; readonly at: string }
  | { readonly how: "done"; readonly at: string; readonly surface: MailSurface }
  | { readonly how: "answered"; readonly message: UserMailMessage };

const closedBy = (closing: MailClosing | null): ClosedMeanwhile | null => {
  if (closing?.outcome === "withdrawn") return { how: "withdrawn", at: closing.closedAt };
  if (closing?.outcome === "done") {
    return { how: "done", at: closing.closedAt, surface: closing.surface };
  }
  return null;
};

export function useMailClosedMeanwhile(mail: MailDetail): ClosedMeanwhile | null {
  const [wasWaiting, setWasWaiting] = useState(() => isUsersTurn(mail));
  if (!wasWaiting && isUsersTurn(mail)) setWasWaiting(true);
  const newest = mail.messages.at(-1);
  const answer = newest?.by === "user" ? newest : null;
  const isAnsweredHere = useWasSentHere(answer?.id ?? null);
  const isDoneHere = useWasSentHere(
    mail.closing?.outcome === "done" ? doneId(mail.id, newestAgentSeq(mail.messages)) : null,
  );
  if (isUsersTurn(mail)) return null;
  const closed = closedBy(mail.closing);
  if (closed?.how === "withdrawn") return closed;
  if (!wasWaiting) return null;
  if (closed !== null) return isDoneHere ? null : closed;
  return answer === null || isAnsweredHere ? null : { how: "answered", message: answer };
}

const SURFACE_ICONS: Record<MailSurface, AppSymbolName> = {
  mobile: "iphone",
  desktop: "desktopcomputer",
  web: "globe",
};

export function MailClosedNotice(props: {
  readonly mail: MailDetail;
  readonly closed: ClosedMeanwhile;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { mail, closed, onDismiss } = props;

  if (closed.how === "withdrawn") {
    const label = `${gt`Withdrawn by ${{ agent: mailAgentName(mail.origin) }}`} · ${relativeTime(closed.at, undefined, m)}`;
    return (
      <ClosedBanner
        icon="exclamationmark.circle"
        tone="warning"
        label={label}
        onDismiss={onDismiss}
      />
    );
  }

  const { surface, at } = closed.how === "done" ? closed : closed.message;
  const where = {
    mobile: gt`Answered on your phone`,
    desktop: gt`Answered in the desktop app`,
    web: gt`Answered in the web app`,
  }[surface];
  const said =
    closed.how === "done"
      ? gt({ context: "the mail was closed" })`Done`
      : shortAnswer(mail, closed.message);
  const label = [where, said === null ? null : `"${said}"`, relativeTime(at, undefined, m)]
    .filter((part) => part !== null)
    .join(" · ");

  return (
    <ClosedBanner icon={SURFACE_ICONS[surface]} tone="info" label={label} onDismiss={onDismiss} />
  );
}

function ClosedBanner(props: {
  readonly icon: AppSymbolName;
  readonly tone: "warning" | "info";
  readonly label: string;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const warning = props.tone === "warning";
  return (
    <View
      accessibilityLiveRegion="polite"
      className={cn(
        "flex-row items-center gap-3 rounded-2xl border px-3.5 py-2.5",
        warning ? "border-warning-border bg-warning" : "border-border bg-card",
      )}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView
          name={props.icon}
          size={16}
          tintColorClassName={warning ? "accent-warning-foreground" : "accent-icon-muted"}
        />
      </View>
      <Text
        textRole="footnote"
        className={cn(
          "min-w-0 flex-1",
          warning ? "font-t3-medium text-warning-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
      <Button label={gt`Dismiss`} size="compact" tone="secondary" onPress={props.onDismiss} />
    </View>
  );
}

function shortAnswer(mail: MailDetail, { reply }: UserMailMessage): string | null {
  if (reply.action !== undefined) return reply.action.label;
  const [first, ...others] = Object.entries(reply.answers);
  if (first === undefined || others.length > 0) return null;
  const said = saidAnswer(askedMailQuestion(mail.messages, first[0]), first[1]);
  return said.said === "picked" && said.labels.length > 0 ? said.labels.join(", ") : null;
}
