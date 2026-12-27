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
import { T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, GlobeIcon, MonitorIcon, SmartphoneIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { isAgentClosed } from "./mailChat";
import { MailReturnedNotice } from "./MailReturnedNotice";
import { doneId, useWasSentHere } from "./mailSend";

type ClosedMeanwhile =
  | { readonly how: "withdrawn"; readonly at: string; readonly reason?: string }
  | { readonly how: "returned"; readonly at: string }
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
  if (closing?.outcome === "returned") return { how: "returned", at: closing.closedAt };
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
  if (closed?.how === "withdrawn" || closed?.how === "returned") return closed;
  if (!wasWaiting) return null;
  if (closed !== null) return isDoneHere ? null : closed;
  return answer === null || isAnsweredHere ? null : { how: "answered", message: answer };
}

const SURFACE_ICONS = { mobile: SmartphoneIcon, desktop: MonitorIcon, web: GlobeIcon };

export function MailClosedNotice({
  mail,
  closed,
  onDismiss,
}: {
  mail: MailDetail;
  closed: ClosedMeanwhile;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const dismiss = (
    <AlertAction>
      <Button size="xs" variant="outline" onClick={onDismiss}>
        <T>Dismiss</T>
      </Button>
    </AlertAction>
  );
  if (closed.how === "withdrawn") {
    const summary = `${gt`Withdrawn by ${{ agent: mailAgentName(mail.origin) }}`} · ${formatRelativeTimeLabel(closed.at, now, m)}`;
    const reason = closed.reason?.trim() || null;
    return (
      <div className="mb-4">
        <Alert
          variant="warning"
          size="compact"
          controlAlignment={reason === null ? "center" : "first-line"}
        >
          <CircleAlertIcon />
          {reason === null ? null : <AlertTitle>{summary}</AlertTitle>}
          <AlertDescription>
            {reason === null ? (
              summary
            ) : (
              <p
                className="border-s-2 border-warning/40 ps-2 wrap-anywhere"
                dir={textDirection(reason)}
              >
                {gt`Agent's note: "${{ reason }}"`}
              </p>
            )}
          </AlertDescription>
          {dismiss}
        </Alert>
      </div>
    );
  }
  if (closed.how === "returned") {
    return (
      <div className="mb-4">
        <MailReturnedNotice mail={mail} at={closed.at} dismiss={dismiss} />
      </div>
    );
  }
  const { surface, at } = closed.how === "done" ? closed : closed.message;
  const Icon = SURFACE_ICONS[surface];
  const where = {
    mobile: gt`Answered on your phone`,
    desktop: gt`Answered in the desktop app`,
    web: gt`Answered in the web app`,
  }[surface];
  const said =
    closed.how === "done"
      ? gt({ context: "the mail was closed" })`Done`
      : shortAnswer(mail, closed.message);
  return (
    <div className="mb-4">
      <Alert variant="info" size="compact">
        <Icon />
        <AlertDescription>
          {[where, said === null ? null : `"${said}"`, formatRelativeTimeLabel(at, now, m)]
            .filter((part) => part !== null)
            .join(" · ")}
        </AlertDescription>
        {dismiss}
      </Alert>
    </div>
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
