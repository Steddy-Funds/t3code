import {
  isMailWaiting,
  mailAgentName,
  mailMachine,
  mailToOpenNext,
} from "@t3tools/client-runtime/state/mailbox";
import type {
  EnvironmentId,
  MailDetail,
  MailId,
  MailScope,
  MailSummary,
  MailThreadRef,
} from "@t3tools/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronLeftIcon,
  InboxIcon,
  PencilLineIcon,
  WifiOffIcon,
} from "lucide-react";
import { type DragEvent, type ReactNode, useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { useEnvironment } from "~/state/environments";
import { mailboxEnvironment } from "~/state/mailbox";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import {
  ComposerDockResizeHandle,
  useComposerDockWidthStore,
} from "../chat/ComposerDockResizeHandle";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile, useSidebarVisibility } from "../ui/sidebar";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { LoadingMail, MailboxProblem, MailboxShell } from "./MailboxShell";
import { MailClosedNotice, useMailClosedMeanwhile } from "./MailClosedNotice";
import { MailComposer } from "./MailComposer";
import { changeMailDraft } from "./mailDraft";
import { MailConversation, showNewestMailMessage } from "./MailConversation";
import { MailDetailsButton } from "./MailDetailsCard";
import { MailGuidelines } from "./MailGuidelines";
import { MailIcon } from "./MailIcon";
import { MailPinsProvider } from "./MailPins";
import { MailProvenanceChip } from "./MailProvenanceChip";
import { MailQuestions } from "./MailQuestions";
import { isMailSending, MAIL_SURFACE } from "./mailSend";
import { MailText } from "./MailText";
import { useMailThread } from "./MailThreadLink";
import { MailUndoNotice } from "./MailUndoNotice";
import { type MailReplyControl, useMailReply } from "./useMailReply";
import { useMailScopeAction } from "./useMailScopeAction";

export function OpenMail({
  environmentId,
  mailId,
  queue,
  embedded = false,
  onBack,
  onAfterSend,
  onScopeChanged,
  onUndone,
}: {
  environmentId: EnvironmentId;
  mailId: MailId;
  queue: ReadonlyArray<MailSummary>;
  embedded?: boolean;
  onBack?: (() => void) | undefined;
  onAfterSend?: (() => void) | undefined;
  onScopeChanged?: ((scope: MailScope) => void) | undefined;
  onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const { data, error, failure, refresh } = useEnvironmentQuery(
    mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );
  if (data !== null) {
    return (
      <MailPage
        environmentId={environmentId}
        mail={data}
        queue={queue}
        refresh={refresh}
        embedded={embedded}
        onBack={onBack}
        onAfterSend={onAfterSend}
        onScopeChanged={onScopeChanged}
        onUndone={onUndone}
      />
    );
  }
  const title = queue.find(({ id }) => id === mailId)?.title;
  const header =
    title === undefined && !embedded ? undefined : (
      <MailHeader title={title ?? ""} embedded={embedded} onBack={onBack} />
    );
  const body =
    error === null ? (
      <LoadingMail />
    ) : failure !== null && isGone(failure) ? (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyTitle>
            <T>This mail isn't in the mailbox any more</T>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    ) : (
      <MailboxProblem title={<T>This mail couldn't be opened</T>} onRetry={refresh}>
        <T>The mailbox didn't answer.</T>
      </MailboxProblem>
    );
  if (embedded) {
    return <EmbeddedMailShell header={header}>{body}</EmbeddedMailShell>;
  }
  return (
    <MailboxShell header={header} isLoading={error === null}>
      {body}
    </MailboxShell>
  );
}

function EmbeddedMailShell({ header, children }: { header?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      {header ? (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
          {header}
        </div>
      ) : null}
      {children}
    </div>
  );
}

const isGone = (failure: object): boolean =>
  "_tag" in failure && failure._tag === "MailNotFoundError";

function MailHeader({
  title,
  icon,
  actions,
  embedded = false,
  onBack,
}: {
  title: string;
  icon?: ReactNode;
  actions?: ReactNode;
  embedded?: boolean;
  onBack?: (() => void) | undefined;
}) {
  const { isMobile } = useSidebarMobile();
  if (embedded) {
    return (
      <>
        {onBack ? (
          <Button
            size="xs"
            variant="ghost"
            className="-ms-1.5 shrink-0 whitespace-nowrap"
            onClick={onBack}
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
            <T>Back</T>
          </Button>
        ) : null}
        <span className="min-w-0 flex-1" />
        {actions}
      </>
    );
  }
  return (
    <>
      {isMobile ? (
        <Button
          size="sm"
          variant="ghost"
          className="-ms-2 shrink-0 whitespace-nowrap"
          render={<Link to="/mailbox" />}
        >
          <ChevronLeftIcon />
          <T context="mailbox">Mail</T>
        </Button>
      ) : null}
      {isMobile ? (
        <span className="flex flex-1 justify-center">{icon}</span>
      ) : (
        <>
          {icon}
          <span className="min-w-0 flex-1 truncate text-sm font-medium" dir={textDirection(title)}>
            {title}
          </span>
        </>
      )}
      {actions}
    </>
  );
}

function DemoteToThreadButton({
  rootThread,
  disabled,
  onDemote,
}: {
  rootThread: MailThreadRef;
  disabled: boolean;
  onDemote: () => void;
}) {
  const gt = useGT();
  const { title } = useMailThread(rootThread);
  return (
    <SharedTooltipTrigger
      label={gt`Move to ${{ thread: title }} mailbox`}
      render={
        <Button
          size="xs"
          variant="ghost"
          disabled={disabled}
          data-mail-demote=""
          aria-label={gt`Move to ${{ thread: title }} mailbox`}
          className="shrink-0 whitespace-nowrap [-webkit-app-region:no-drag]"
          onClick={onDemote}
        />
      }
    >
      <InboxIcon aria-hidden className="size-3.5" />
      <span className="max-sm:hidden">
        <T>Move to thread</T>
      </span>
    </SharedTooltipTrigger>
  );
}

function useTellMailIsOpen(environmentId: EnvironmentId, mailId: MailId, canTell: boolean) {
  const opened = useAtomCommand(mailboxEnvironment.opened, { reportFailure: false });
  const left = useAtomCommand(mailboxEnvironment.left, { reportFailure: false });
  const tell = useStableCallback((what: "opened" | "left") => {
    const send = what === "opened" ? opened : left;
    void send({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the mailbox measures how long a mail was on screen
  useEffect(() => {
    if (!canTell) return;
    const tellLeft = () => tell("left");
    tell("opened");
    window.addEventListener("pagehide", tellLeft);
    return () => {
      window.removeEventListener("pagehide", tellLeft);
      tellLeft();
    };
  }, [canTell, tell]);
}

function useGoOn(mail: MailDetail, queue: ReadonlyArray<MailSummary>) {
  const router = useRouter();
  const { isMobile } = useSidebarMobile();
  return () => {
    const here = router.buildLocation({ to: "/mailbox/$mailId", params: { mailId: mail.id } });
    if (router.state.location.pathname !== here.pathname) return;
    const next = isMobile ? null : mailToOpenNext(queue, mail);
    if (next !== null) requestWorkspaceFocus({ area: "mailbox" });
    void (next === null
      ? router.navigate({ to: "/mailbox" })
      : router.navigate({ to: "/mailbox/$mailId", params: { mailId: next.id } }));
  };
}

function MailPage({
  environmentId,
  mail,
  queue,
  refresh,
  embedded = false,
  onBack,
  onAfterSend,
  onScopeChanged,
  onUndone,
}: {
  environmentId: EnvironmentId;
  mail: MailDetail;
  queue: ReadonlyArray<MailSummary>;
  refresh: () => void;
  embedded?: boolean;
  onBack?: (() => void) | undefined;
  onAfterSend?: (() => void) | undefined;
  onScopeChanged?: ((scope: MailScope) => void) | undefined;
  onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const dockWidth = useComposerDockWidthStore(({ width }) => width);
  const isSidebarVisible = useSidebarVisibility();
  const { isMobile } = useSidebarMobile();
  const [isDropping, setIsDropping] = useState(false);
  const routeGoOn = useGoOn(mail, queue);
  const goOn = onAfterSend ?? routeGoOn;
  const mailRef = { environmentId, mailId: mail.id };
  const control = useMailReply(mailRef, mail, {
    refresh,
    onSent: () => (control.usersTurn ? goOn() : void showNewestMailMessage()),
  });
  const { canChangeScope, isChangingScope, escalateToGlobal, demoteToThread } = useMailScopeAction({
    environmentId,
    mailId: mail.id,
    onChanged: (scope) => {
      if (onScopeChanged !== undefined) onScopeChanged(scope);
      else goOn();
    },
  });
  const machine = mailMachine(mail.origin);
  const closed = useMailClosedMeanwhile(mail);
  useTellMailIsOpen(environmentId, mail.id, control.canReply);

  const scopeAction =
    canChangeScope && isMailWaiting(mail) ? (
      mail.scope === "thread" ? (
        <Button
          size="xs"
          variant="outline"
          disabled={isChangingScope}
          data-mail-escalate=""
          className="shrink-0 whitespace-nowrap [-webkit-app-region:no-drag]"
          onClick={escalateToGlobal}
        >
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
          <T>Escalate to global</T>
        </Button>
      ) : mail.rootThread !== undefined ? (
        <DemoteToThreadButton
          rootThread={mail.rootThread}
          disabled={isChangingScope}
          onDemote={demoteToThread}
        />
      ) : null
    ) : null;

  const header = (
    <MailHeader
      title={mail.title}
      icon={<MailIcon icon={mail.icon} origin={mail.origin} />}
      embedded={embedded}
      onBack={onBack}
      actions={
        <div className="flex shrink-0 items-center gap-1.5">
          {scopeAction}
          <MailDetailsButton mail={mail} />
        </div>
      }
    />
  );

  const takesDrop = (event: DragEvent) =>
    control.canReply && event.dataTransfer.types.includes("Files");
  const content = (
    <MailPinsProvider
      mailRef={mailRef}
      machine={machine}
      messages={mail.messages}
      comments={control.reply.comments}
      canComment={control.canReply && !control.sending}
      onChange={(update) => {
        if (isMailSending(mailRef)) return false;
        changeMailDraft(mailRef, update);
        return true;
      }}
    >
      <div
        className="@container/mail min-h-0 flex-1"
        onDragOver={(event) => {
          if (!takesDrop(event)) return;
          event.preventDefault();
          setIsDropping(true);
        }}
        onDragLeave={({ currentTarget, relatedTarget }) => {
          if (!(relatedTarget instanceof Node && currentTarget.contains(relatedTarget))) {
            setIsDropping(false);
          }
        }}
        onDrop={(event) => {
          setIsDropping(false);
          if (!takesDrop(event)) return;
          event.preventDefault();
          control.addFiles([...event.dataTransfer.files]);
        }}
      >
        <div
          tabIndex={-1}
          data-workspace-focus-default={isMobile && !embedded ? "" : undefined}
          className="flex h-full flex-col overflow-y-auto outline-none scrollbar-gutter-both @min-[60rem]/mail:scrollbar-gutter-auto @min-[60rem]/mail:flex-row @min-[60rem]/mail:overflow-hidden"
          style={
            {
              "--chat-composer-dock-size": dockWidth === null ? undefined : `${dockWidth}px`,
            } as React.CSSProperties
          }
        >
          <div
            tabIndex={-1}
            className="min-w-0 outline-none @min-[60rem]/mail:flex-1 scrollbar-gutter-both @min-[60rem]/mail:overflow-y-auto"
          >
            <article className="mx-auto w-full max-w-160 px-(--workspace-gutter-start) pt-2 pb-6 @min-[60rem]/mail:max-w-172 @min-[60rem]/mail:pb-12">
              {closed ? <MailClosedNotice mail={mail} closed={closed} onDismiss={goOn} /> : null}
              <div
                className={cn(
                  "transition-opacity duration-150 motion-reduce:transition-none",
                  closed && "opacity-60",
                )}
              >
                <MailBody mail={mail} control={control} machine={machine} />
              </div>
            </article>
          </div>
          <aside className="relative contents @min-[60rem]/mail:flex @min-[60rem]/mail:w-[clamp(20rem,var(--chat-composer-dock-size,33%),50%)] @min-[60rem]/mail:shrink-0 @min-[60rem]/mail:flex-col @min-[60rem]/mail:border-s @min-[60rem]/mail:border-border">
            <ComposerDockResizeHandle className="hidden @min-[60rem]/mail:block" />
            <div className="mx-auto w-full max-w-160 shrink-0 px-(--workspace-gutter-start) @min-[60rem]/mail:mx-0 @min-[60rem]/mail:flex @min-[60rem]/mail:min-h-0 @min-[60rem]/mail:max-w-none @min-[60rem]/mail:flex-1 @min-[60rem]/mail:flex-col-reverse @min-[60rem]/mail:overflow-y-auto @min-[60rem]/mail:px-3.5">
              <div className="pb-4 @min-[60rem]/mail:mb-auto @min-[60rem]/mail:pt-3.5">
                <MailConversation control={control} machine={machine} onUndone={onUndone} />
              </div>
            </div>
            <div className="sticky bottom-0 z-10 mt-auto shrink-0 bg-background pt-1 pb-3 @min-[60rem]/mail:static @min-[60rem]/mail:mt-0">
              <div
                className={cn(
                  "mx-auto flex w-full max-w-160 flex-col gap-2 px-(--workspace-gutter-start) @min-[60rem]/mail:mx-0 @min-[60rem]/mail:max-w-none @min-[60rem]/mail:px-3",
                  isDropping && "opacity-60",
                )}
              >
                <MailboxAwayNotice />
                {embedded || !isSidebarVisible ? <MailUndoNotice onUndone={onUndone} /> : null}
                <MailComposer control={control} />
              </div>
            </div>
          </aside>
        </div>
      </div>
    </MailPinsProvider>
  );
  if (embedded) {
    return <EmbeddedMailShell header={header}>{content}</EmbeddedMailShell>;
  }
  return <MailboxShell header={header}>{content}</MailboxShell>;
}

function MailBody({
  mail,
  control,
  machine,
}: {
  mail: MailDetail;
  control: MailReplyControl;
  machine: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const { environmentId } = control.mailRef;
  const [first] = mail.messages;
  const isBeingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  return (
    <>
      <h1 className="text-lg font-semibold wrap-anywhere" dir={textDirection(mail.title)}>
        {mail.title}
      </h1>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-2 border-b border-border pb-4 text-xs text-muted-foreground">
        <span className="flex min-w-0">
          <span className="min-w-[3ch] shrink-[9999] truncate">{mailAgentName(mail.origin)}</span>
          <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
            {[
              "",
              formatRelativeTimeLabel(mail.sentAt, now, m),
              ...(mail.amount === undefined ? [] : [mail.amount]),
            ].join(" · ")}
          </span>
        </span>
        <MailProvenanceChip mail={mail} interactive />
        {mail.origin.claimed.origin === "external" ? (
          <Badge variant="secondary">
            {gt({ context: "mail from an agent outside this app" })`External`}
          </Badge>
        ) : null}
      </div>
      <div className="pt-4">
        {isBeingWritten ? (
          <QuietLine icon={<PencilLineIcon aria-hidden className="size-3.5 shrink-0" />}>
            <T>Being summarized. Until then, this is the agent's own message.</T>
          </QuietLine>
        ) : null}
        {first.by === "agent" ? (
          <>
            <MailText
              environmentId={environmentId}
              message={first}
              text={mail.written?.message ?? first.body}
            />
            {mail.kind === "money" ? <MailGuidelines environmentId={environmentId} /> : null}
            <MailQuestions control={control} message={first} />
          </>
        ) : null}
        <SenderAway mail={mail} machine={machine} />
      </div>
    </>
  );
}

function SenderAway({ mail, machine }: { mail: MailDetail; machine: string }) {
  const gt = useGT();
  const { arrivedOver, claimed } = mail.origin;
  const sender = useEnvironment(arrivedOver.via === "link" ? claimed.environmentId : null);
  const phase = sender?.connection.phase;
  const isAway = phase === "offline" || phase === "error" || phase === "reconnecting";
  if (!isAway || !isMailWaiting(mail)) return null;
  return (
    <div className="mt-4">
      <QuietLine icon={<WifiOffIcon aria-hidden className="size-3.5 shrink-0" />}>
        {gt`${{ machine }} can't be reached. It gets your answer when it's back.`}
      </QuietLine>
    </div>
  );
}

const QuietLine = ({ icon, children }: { icon: ReactNode; children: ReactNode }) => (
  <p role="status" className="flex items-center gap-2 pb-2 text-xs text-muted-foreground">
    {icon}
    {children}
  </p>
);
