import { filesWithoutMarkedCopies, withoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import {
  askedMailQuestion,
  isPolicyAgentQuestion,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import type {
  AgentMailMessage,
  MailMessages,
  UserMailMessage,
} from "@t3tools/client-runtime/state/mailReply";
import type {
  MailDelivery,
  MailFile,
  MailMessageId,
  MailWait,
  OpenMailQuestion,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { signedOnlyRejectionMessage } from "@t3tools/client-runtime/signed-message-ui";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, ExternalLinkIcon, FileIcon, ShieldIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isFireReminderQuestion } from "~/fire/drafts/FireReminderMailStatus";
import { useAssetUrlState } from "~/assets/assetUrls";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useEnvironment } from "~/state/environments";
import { markdownProseDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import type { MailRef } from "./mailDraft";
import { AnswerWords, MailQuestions } from "./MailQuestions";
import { isAgentClosed, lateAnswerInView, useChatInView } from "./mailChat";
import { MailText } from "./MailText";
import { MailThreadLink, useMailThread } from "./MailThreadLink";
import type { MailReplyControl } from "./useMailReply";
import { SentMailComments } from "./SentMailComments";
import { useUndoMail } from "./useUndoMail";

const NEWEST_MESSAGE = "data-newest-mail-message";

export const showNewestMailMessage = () =>
  requestAnimationFrame(() =>
    document.querySelector(`[${NEWEST_MESSAGE}]`)?.scrollIntoView({ block: "nearest" }),
  );

export function MailConversation({
  control,
  machine,
}: {
  control: MailReplyControl;
  machine: string;
}) {
  const gt = useGT();
  const { mail, mailRef } = control;
  const chat = useChatInView(mailRef.environmentId, mailRef.mailId);
  const [, ...later] = control.messages;
  const agentClosedAt =
    mail.status.state === "closed" && isAgentClosed(mail.status) ? mail.status.closedAt : undefined;
  if (later.length === 0 && agentClosedAt === undefined) return null;
  const newestOfUser = later.findLast(({ by }) => by === "user");
  const waitingSince =
    mail.status.state === "open" ? mail.status.waitingOnAgent : lateAnswerInView(mail, chat)?.at;
  const waiting =
    waitingSince === undefined
      ? undefined
      : later.findLast(
          (message) =>
            message.by === "user" &&
            message.at === waitingSince &&
            !isPolicyOnlyReply(control.messages, message.reply),
        );
  return (
    <ol aria-label={gt`Conversation`} className="flex flex-col gap-5">
      {later.map((message, index) => (
        <li
          key={message.id}
          className="flex scroll-mt-4 scroll-mb-48 flex-col"
          {...(agentClosedAt === undefined && index === later.length - 1
            ? { [NEWEST_MESSAGE]: "" }
            : {})}
        >
          {message.by === "agent" ? (
            <AgentMessage control={control} message={message} />
          ) : (
            <MailUserMessage
              mailRef={control.mailRef}
              messages={control.messages}
              agent={control.agent}
              canReply={control.canReply}
              message={message}
              machine={machine}
              canUndo={message === newestOfUser}
              waitingOnAgent={message === waiting}
            />
          )}
        </li>
      ))}
      {agentClosedAt === undefined ? null : (
        <li
          role="status"
          className="flex scroll-mt-4 scroll-mb-48 items-center gap-1.5 text-xs text-muted-foreground"
          {...{ [NEWEST_MESSAGE]: "" }}
        >
          <CheckIcon aria-hidden className="size-3.5 shrink-0" />
          <span>
            {gt`Closed by ${{ agent: control.agent }}`} ·{" "}
            <RelativeTimeLabel timestamp={agentClosedAt} />
          </span>
        </li>
      )}
    </ol>
  );
}

function AgentMessage({
  control,
  message,
}: {
  control: MailReplyControl;
  message: AgentMailMessage;
}) {
  const m = useMessages();
  const now = useNowMinuteMs();
  return (
    <>
      <p className="mb-1 truncate text-2xs text-muted-foreground">
        {`${control.agent} · ${formatRelativeTimeLabel(message.at, now, m)}`}
      </p>
      <MailText environmentId={control.mailRef.environmentId} message={message} />
      <MailQuestions control={control} message={message} />
    </>
  );
}

export function MailUserMessage({
  mailRef,
  messages,
  agent,
  canReply,
  message,
  machine,
  canUndo,
  waitingOnAgent = false,
}: {
  readonly mailRef: MailRef;
  readonly messages: MailMessages;
  readonly agent: string;
  readonly canReply: boolean;
  readonly message: UserMailMessage;
  readonly machine: string;
  readonly canUndo: boolean;
  readonly waitingOnAgent?: boolean;
}) {
  const gt = useGT();
  const { undoing, undo } = useUndoMail();
  const { action, answers, comments, text } = message.reply;
  const files = filesWithoutMarkedCopies(message.reply);
  const answered = Object.entries(answers).map(([id, answer]) => ({
    id,
    answer,
    question: askedMailQuestion(messages, id),
  }));
  const policyAgentLabel = gt`Policy agent`;
  const progress = waitingOnAgent ? (
    <DeliveryLine>
      <T>The agent is on it</T> · <RelativeTimeLabel timestamp={message.at} />
    </DeliveryLine>
  ) : null;
  const questionLabel = (question: OpenMailQuestion | undefined) => {
    const header = question?.header;
    if (!isPolicyAgentQuestion(question)) return header ?? gt`Question`;
    const normalized = header?.trim().toLowerCase();
    if (
      normalized === undefined ||
      normalized === "" ||
      normalized === "policy agent" ||
      normalized === policyAgentLabel.trim().toLowerCase()
    ) {
      return policyAgentLabel;
    }
    return `${policyAgentLabel} · ${header}`;
  };
  return (
    <div className="flex max-w-9/10 flex-col items-end gap-1 self-end">
      <div className="flex max-w-full flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-sm">
        {action === undefined ? null : <p className="font-medium wrap-anywhere">{action.label}</p>}
        {answered.length > 0 ? (
          <dl className="flex flex-col gap-1">
            {answered.map(({ id, question, answer }) => {
              const isPolicy = isPolicyAgentQuestion(question);
              return (
                <div key={id} className="flex min-w-0 flex-col">
                  <dt
                    className={
                      isPolicy
                        ? "flex items-center gap-1 text-2xs text-muted-foreground wrap-anywhere"
                        : "text-2xs text-muted-foreground wrap-anywhere"
                    }
                  >
                    {isPolicy ? <ShieldIcon aria-hidden className="size-3 shrink-0" /> : null}
                    {questionLabel(question)}
                  </dt>
                  <dd className="font-medium">
                    <AnswerWords question={question} answer={answer} />
                  </dd>
                </div>
              );
            })}
          </dl>
        ) : null}
        <SentMailComments comments={comments} />
        {text.trim() === "" ? null : (
          <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(text)}>
            {text}
          </p>
        )}
        {files.length > 0 ? (
          <ul className="flex flex-wrap gap-1.5">
            {files.map((file) => (
              <SentFile key={file.name} mailRef={mailRef} file={file} />
            ))}
          </ul>
        ) : null}
      </div>
      {message.undoUntil !== undefined && canUndo && canReply ? (
        <div className="flex items-center gap-1">
          {progress}
          <Button
            size="xs"
            variant="ghost"
            disabled={undoing}
            onClick={() =>
              void undo({
                ...mailRef,
                kind: "reply",
                messageId: message.id,
                replyKind: message.kind,
                reply: withoutMarkedCopies(
                  messages.filter(({ id }) => id !== message.id),
                  message.reply,
                ),
              })
            }
          >
            {gt`Undo`}
          </Button>
        </div>
      ) : (
        <WhereItWent
          message={message}
          messages={messages}
          machine={machine}
          agent={agent}
          progress={progress}
        />
      )}
    </div>
  );
}

function SentFile({
  mailRef: { environmentId, mailId },
  file,
}: {
  mailRef: MailRef;
  file: MailFile;
}) {
  const url = useAssetUrlState(environmentId, { _tag: "mail-file", mailId, sha256: file.sha256 });
  const isImage = mailFileShows(file) === "image";
  return (
    <li className="max-w-full">
      <a
        href={url._tag === "Success" ? url.url : undefined}
        target="_blank"
        rel="noreferrer"
        aria-label={file.name}
        className="flex min-w-0 items-center gap-1.5 overflow-hidden rounded-md border border-border text-2xs text-muted-foreground hover:text-foreground"
      >
        {isImage && url._tag === "Success" ? (
          <img src={url.url} alt="" className="h-16 max-w-40 object-cover" />
        ) : (
          <span className="flex min-w-0 items-center gap-1.5 px-2 py-1">
            <FileIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{file.name}</span>
          </span>
        )}
      </a>
    </li>
  );
}

const ON_ITS_WAY_MS = 60_000;

const policyDeliveryOf = (message: UserMailMessage): MailDelivery =>
  message.policyAnswer === undefined
    ? message.delivery
    : message.policyAnswer.reached === "not_yet" &&
        message.policyAnswer.waits === undefined &&
        message.delivery.reached === "not_yet" &&
        message.delivery.waits !== undefined
      ? message.delivery
      : message.policyAnswer;

export function mailDeliveryWaits(messages: MailMessages): ReadonlyArray<{
  readonly id: MailMessageId;
  readonly wait: MailWait;
  readonly forPolicyAgent: boolean;
}> {
  const waits: Array<{
    readonly id: MailMessageId;
    readonly wait: MailWait;
    readonly forPolicyAgent: boolean;
  }> = [];
  for (const message of messages) {
    if (message.by !== "user") continue;
    if (isPolicyOnlyReply(messages, message.reply)) {
      const policyDelivery = policyDeliveryOf(message);
      if (policyDelivery.reached === "not_yet" && policyDelivery.waits !== undefined) {
        waits.push({ id: message.id, wait: policyDelivery.waits, forPolicyAgent: true });
      }
      continue;
    }
    if (message.delivery.reached === "not_yet" && message.delivery.waits !== undefined) {
      waits.push({ id: message.id, wait: message.delivery.waits, forPolicyAgent: false });
    }
    if (message.policyAnswer?.reached === "not_yet" && message.policyAnswer.waits !== undefined) {
      waits.push({ id: message.id, wait: message.policyAnswer.waits, forPolicyAgent: true });
    }
  }
  return waits;
}

function WhereItWent({
  message,
  messages,
  machine,
  agent,
  progress,
}: {
  message: UserMailMessage;
  messages: MailMessages;
  machine: string;
  agent: string;
  progress: ReactNode;
}) {
  if (isPolicyOnlyReply(messages, message.reply)) {
    return <PolicyDeliveryLine at={message.at} delivery={policyDeliveryOf(message)} />;
  }
  const isFireReminder = Object.keys(message.reply.answers).some(isFireReminderQuestion);
  return (
    <>
      <AgentDeliveryLine
        at={message.at}
        delivery={message.delivery}
        machine={machine}
        agent={agent}
        isFireReminder={isFireReminder}
        progress={progress}
      />
      {message.policyAnswer === undefined ? null : (
        <PolicyDeliveryLine at={message.at} delivery={message.policyAnswer} quietWhileWaiting />
      )}
    </>
  );
}

export function DeliveryWaitLine({
  wait,
  forPolicyAgent = false,
  align = "end",
}: {
  readonly wait: MailWait;
  readonly forPolicyAgent?: boolean;
  readonly align?: "start" | "end";
}) {
  const gt = useGT();
  const m = useMessages();
  const targetMachine = useEnvironment(wait.thread.environmentId)?.label ?? null;
  const { title: threadTitle, isInThisApp } = useMailThread(wait.thread);
  const message =
    wait.reason === "signed_only"
      ? forPolicyAgent
        ? targetMachine !== null
          ? gt`Your answer to the policy agent waits: ${{ machine: targetMachine }} takes only signed messages`
          : gt`Your answer to the policy agent waits: another machine takes only signed messages`
        : targetMachine !== null
          ? gt`Waiting: ${{ machine: targetMachine }} takes only signed messages`
          : gt`Waiting: another machine takes only signed messages`
      : forPolicyAgent
        ? targetMachine !== null
          ? gt`Your answer to the policy agent waits: the link to ${{ machine: targetMachine }} refused it`
          : gt`Your answer to the policy agent waits: another machine's link refused it`
        : targetMachine !== null
          ? gt`Waiting: the link to ${{ machine: targetMachine }} refused this answer`
          : gt`Waiting: another machine's link refused this answer`;
  return (
    <DeliveryLine align={align}>
      {message}
      {wait.signedOnly && wait.signedOnly.reason !== "unsigned" ? (
        <>
          {" · "}
          {m(signedOnlyRejectionMessage(wait.signedOnly))}
        </>
      ) : null}
      {isInThisApp ? (
        <>
          {" · "}
          <MailThreadLink
            thread={wait.thread}
            className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:text-foreground"
          >
            {threadTitle}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </MailThreadLink>
        </>
      ) : null}
      {wait.reason === "link_access" ? (
        <>
          {" · "}
          <Link
            to="/settings/connections"
            className="underline underline-offset-2 hover:text-foreground"
          >
            {gt`Connections`}
          </Link>
        </>
      ) : isInThisApp ? (
        <>
          {" · "}
          <Link
            to="/settings/identity"
            hash="identity-machines"
            className="underline underline-offset-2 hover:text-foreground"
          >
            {gt`Signed only`}
          </Link>
        </>
      ) : null}
    </DeliveryLine>
  );
}

function AgentDeliveryLine({
  at,
  delivery,
  machine,
  agent,
  isFireReminder,
  progress,
}: {
  at: string;
  delivery: MailDelivery;
  machine: string;
  agent: string;
  isFireReminder: boolean;
  progress: ReactNode;
}) {
  const gt = useGT();
  const now = useNowMinuteMs();
  switch (delivery.reached) {
    case "thread":
      return progress;
    case "not_yet":
      if (delivery.waits !== undefined) {
        return <DeliveryWaitLine wait={delivery.waits} />;
      }
      return now - Date.parse(at) < ON_ITS_WAY_MS ? (
        progress
      ) : (
        <DeliveryLine>{gt`Goes to ${{ machine }} when it's back`}</DeliveryLine>
      );
    case "moved_thread":
      return (
        <DeliveryLine>
          <MailThreadLink
            thread={delivery.thread}
            className="inline-flex items-center gap-1 hover:text-foreground"
          >
            {gt`Went to the thread's new place`}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </MailThreadLink>
        </DeliveryLine>
      );
    case "nobody":
      if (isFireReminder && delivery.reason === "outside_client") return null;
      return (
        <DeliveryLine>
          {delivery.reason === "thread_deleted"
            ? gt`This reached nobody: its thread was deleted`
            : gt`Waits here until ${{ agent }} looks`}
        </DeliveryLine>
      );
  }
}

function PolicyDeliveryLine({
  at,
  delivery,
  quietWhileWaiting = false,
}: {
  at: string;
  delivery: MailDelivery;
  quietWhileWaiting?: boolean;
}) {
  const gt = useGT();
  const now = useNowMinuteMs();
  switch (delivery.reached) {
    case "thread":
      return null;
    case "not_yet":
      if (delivery.waits !== undefined) {
        return <DeliveryWaitLine wait={delivery.waits} forPolicyAgent />;
      }
      return quietWhileWaiting || now - Date.parse(at) < ON_ITS_WAY_MS ? null : (
        <DeliveryLine>{gt`Waiting for the policy thread`}</DeliveryLine>
      );
    case "moved_thread":
      return (
        <DeliveryLine>
          <MailThreadLink
            thread={delivery.thread}
            className="inline-flex items-center gap-1 hover:text-foreground"
          >
            {gt`Your answer to the policy agent went to its thread's new place`}
            <ExternalLinkIcon aria-hidden className="size-3" />
          </MailThreadLink>
        </DeliveryLine>
      );
    case "nobody":
      return (
        <DeliveryLine>
          {gt`Your answer to the policy agent reached nobody: its thread was deleted`}
        </DeliveryLine>
      );
  }
}

const DeliveryLine = ({
  children,
  align = "end",
}: {
  readonly children: ReactNode;
  readonly align?: "start" | "end";
}) => (
  <p
    className={
      align === "start"
        ? "text-start text-2xs text-muted-foreground"
        : "px-1 text-end text-2xs text-muted-foreground"
    }
  >
    {children}
  </p>
);
