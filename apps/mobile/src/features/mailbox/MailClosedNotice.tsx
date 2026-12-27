import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  askedMailQuestion,
  isPolicyAgentQuestion,
  isPolicyOnlyReply,
  saidAnswer,
} from "@t3tools/client-runtime/state/mailQuestions";
import {
  isUsersTurn,
  newestAgentSeq,
  type UserMailMessage,
} from "@t3tools/client-runtime/state/mailReply";
import type { MailClosing, MailDetail, MailSurface } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import { isAgentClosed } from "./mailChat";
import { doneId, useWasSentHere } from "./mailSend";

export type ClosedMeanwhile =
  | { readonly how: "withdrawn"; readonly at: string; readonly reason?: string }
  | { readonly how: "done"; readonly at: string; readonly surface: MailSurface }
  | { readonly how: "answered"; readonly message: UserMailMessage };

const closedBy = (closing: MailClosing | null): ClosedMeanwhile | null => {
  if (closing?.outcome === "withdrawn") {
    return {
      how: "withdrawn",
      at: closing.closedAt,
      ...(closing.reason === undefined ? {} : { reason: closing.reason }),
    };
  }
  if (closing?.outcome === "done") {
    return { how: "done", at: closing.closedAt, surface: closing.surface };
  }
  return null;
};

export function useMailClosedMeanwhile(mail: MailDetail): ClosedMeanwhile | null {
  const [wasWaiting, setWasWaiting] = useState(() => isUsersTurn(mail));
  if (!wasWaiting && isUsersTurn(mail)) setWasWaiting(true);
  const latestAgentSeq = newestAgentSeq(mail.messages);
  const answer =
    mail.messages.findLast(
      (message): message is UserMailMessage =>
        message.by === "user" &&
        message.seq > latestAgentSeq &&
        !isPolicyOnlyReply(mail.messages, message.reply),
    ) ?? null;
  const isAnsweredHere = useWasSentHere(answer?.id ?? null);
  const isDoneHere = useWasSentHere(
    mail.closing?.outcome === "done" ? doneId(mail.id, latestAgentSeq) : null,
  );
  if (isUsersTurn(mail) || isAgentClosed(mail.status)) return null;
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
    const reason = closed.reason?.trim() || null;
    return (
      <ClosedBanner
        icon="exclamationmark.circle"
        tone="warning"
        label={label}
        note={reason === null ? undefined : gt`Agent's note: "${{ reason }}"`}
        noteDirection={reason === null ? undefined : textDirection(reason)}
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
  readonly note?: string | undefined;
  readonly noteDirection?: "ltr" | "rtl" | undefined;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const warning = props.tone === "warning";
  const hasNote = props.note !== undefined;
  return (
    <View
      accessibilityLiveRegion="polite"
      className={cn(
        "flex-row gap-3 rounded-2xl border px-3.5 py-2.5",
        hasNote ? "items-start" : "items-center",
        warning ? "border-warning-border bg-warning" : "border-border bg-card",
      )}
    >
      <View
        className={cn(hasNote && "pt-0.5")}
        accessible={false}
        importantForAccessibility="no-hide-descendants"
      >
        <SymbolView
          name={props.icon}
          size={16}
          tintColorClassName={warning ? "accent-warning-foreground" : "accent-icon-muted"}
        />
      </View>
      <View className="min-w-0 flex-1 gap-1.5">
        <Text
          textRole="footnote"
          className={cn(
            warning
              ? hasNote
                ? "font-t3-semibold text-warning-foreground"
                : "font-t3-medium text-warning-foreground"
              : "text-foreground",
          )}
        >
          {props.label}
        </Text>
        {hasNote ? (
          <View style={{ borderStartWidth: 2 }} className="border-warning-border ps-2.5">
            <Text
              selectable
              textRole="footnote"
              className="text-warning-foreground"
              style={props.noteDirection ? { writingDirection: props.noteDirection } : undefined}
            >
              {props.note}
            </Text>
          </View>
        ) : null}
      </View>
      <Button label={gt`Dismiss`} size="compact" tone="secondary" onPress={props.onDismiss} />
    </View>
  );
}

function shortAnswer(mail: MailDetail, { reply }: UserMailMessage): string | null {
  if (reply.action !== undefined) return reply.action.label;
  const [first, ...others] = Object.entries(reply.answers).filter(
    ([questionId]) => !isPolicyAgentQuestion(askedMailQuestion(mail.messages, questionId)),
  );
  if (first === undefined || others.length > 0) return null;
  const said = saidAnswer(askedMailQuestion(mail.messages, first[0]), first[1]);
  return said.said === "picked" && said.labels.length > 0 ? said.labels.join(", ") : null;
}
