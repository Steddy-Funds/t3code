import { forgetComposerPanelFill } from "@t3tools/client-runtime/state/composer-panel";
import {
  isMailDelayed,
  mailAgentName,
  mailMachine,
  mailRowTime,
  mailToOpenNext,
  replyBringingMailBack,
} from "@t3tools/client-runtime/state/mailbox";
import { isUsersTurn } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  mailCardOf,
  type MailDetail,
  type MailId,
  mailIsMoney,
  type MailReply,
  type MailSummary,
} from "@t3tools/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronLeftIcon, FileTextIcon, PencilLineIcon, WifiOffIcon } from "lucide-react";
import {
  type DragEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { isVoiceSendPending, useIsVoiceSendPending } from "~/speech/voiceInputSession";
import { useEnvironment } from "~/state/environments";
import { mailboxEnvironment, useCanDelayMail } from "~/state/mailbox";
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
import { useSidebarMobile, useSidebarVisibility } from "../ui/sidebar";
import { MailCardWorkspaceView } from "./cards/MailCardFullView";
import { MailCardsProvider } from "./cards/MailCardsContext";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { LoadingMail, MailboxProblem, MailboxShell } from "./MailboxShell";
import { MailClosedNotice, useMailClosedMeanwhile } from "./MailClosedNotice";
import { MailComposer } from "./MailComposer";
import { mailReplyVoiceOwnerKey } from "./mailDictation";
import { changeMailDraft } from "./mailDraft";
import { MailConversation, mailConversationTail } from "./MailConversation";
import { MailDelayButton, MailDelayedNotice } from "./MailDelay";
import { MailDetailsButton } from "./MailDetailsCard";
import { MailGuidelines } from "./MailGuidelines";
import { MailIcon } from "./MailIcon";
import { MailPinsProvider } from "./MailPins";
import { MailQuestions } from "./MailQuestions";
import { leaveChat, rememberWaiting, stillReadingAnswer } from "./mailChat";
import { getHeldMailIds, isMailSending, MAIL_SURFACE } from "./mailSend";
import { MailText } from "./MailText";
import { MailTextCommentsProvider, MailTextCommentViewport } from "./MailTextComments";
import { MailUndoNotice } from "./MailUndoNotice";
import { MailVoiceProvider } from "./MailVoice";
import { type MailReplyControl, useMailReply } from "./useMailReply";

export type WorkspaceMailCardTarget =
  | { readonly seq: number; readonly cardId: string }
  | "invalid"
  | undefined;

export function OpenMail({
  environmentId,
  mailId,
  queue,
  fallbackTitle,
  workspaceCard,
}: {
  environmentId: EnvironmentId;
  mailId: MailId;
  queue: ReadonlyArray<MailSummary>;
  fallbackTitle?: string | undefined;
  workspaceCard?: WorkspaceMailCardTarget;
}) {
  const { data, error, failure, refresh } = useEnvironmentQuery(
    mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );
  const gone =
    data === null
      ? failure !== null && isGone(failure)
      : data.status.state === "closed" && data.status.outcome === "withdrawn";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the panel memory outlives this page, so a mail that is gone has to leave it
  useEffect(() => {
    if (gone) forgetComposerPanelFill(appAtomRegistry, { environmentId, id: mailId });
  }, [gone, environmentId, mailId]);
  if (data !== null) {
    return (
      <MailPage
        environmentId={environmentId}
        mail={data}
        queue={queue}
        refresh={refresh}
        workspaceCard={workspaceCard}
      />
    );
  }
  const title = fallbackTitle ?? queue.find(({ id }) => id === mailId)?.title;
  return (
    <MailboxShell
      header={title === undefined ? undefined : <MailHeader title={title} />}
      isLoading={error === null}
    >
      {error === null ? (
        <LoadingMail />
      ) : gone ? (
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
      )}
    </MailboxShell>
  );
}

const isGone = (failure: object): boolean =>
  "_tag" in failure && failure._tag === "MailNotFoundError";

const MAIL_STICK_TO_BOTTOM_PX = 80;

const isNearBottom = (scroller: HTMLElement): boolean =>
  scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= MAIL_STICK_TO_BOTTOM_PX;

function activeConversationScroller(
  conversationScroller: HTMLDivElement | null,
  pageScroller: HTMLDivElement | null,
): HTMLDivElement | null {
  if (conversationScroller !== null) {
    const view = conversationScroller.ownerDocument.defaultView ?? window;
    const overflowY = view.getComputedStyle(conversationScroller).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return conversationScroller;
  }
  return pageScroller;
}

function MailHeader({
  title,
  icon,
  actions,
}: {
  title: string;
  icon?: ReactNode;
  actions?: ReactNode;
}) {
  const { isMobile } = useSidebarMobile();
  return (
    <>
      {isMobile ? (
        <Button size="sm" variant="ghost" className="-ms-2" render={<Link to="/mailbox" />}>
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

function useTellMailIsOpen(environmentId: EnvironmentId, mailId: MailId, canTell: boolean) {
  const opened = useAtomCommand(mailboxEnvironment.opened, { reportFailure: false });
  const left = useAtomCommand(mailboxEnvironment.left, { reportFailure: false });
  const tell = useStableCallback(
    (what: "opened" | "left", targetEnvironmentId: EnvironmentId, targetMailId: MailId) => {
      const send = what === "opened" ? opened : left;
      void send({
        environmentId: targetEnvironmentId,
        input: { mailId: targetMailId, surface: MAIL_SURFACE },
      });
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the mailbox measures how long a mail was on screen
  useEffect(() => {
    if (!canTell) return;
    const tellLeft = () => tell("left", environmentId, mailId);
    tell("opened", environmentId, mailId);
    window.addEventListener("pagehide", tellLeft);
    return () => {
      window.removeEventListener("pagehide", tellLeft);
      tellLeft();
    };
  }, [canTell, environmentId, mailId, tell]);
}

function useGoOn(mail: MailDetail, queue: ReadonlyArray<MailSummary>) {
  const router = useRouter();
  const { isMobile } = useSidebarMobile();
  return useStableCallback(() => {
    const here = router.buildLocation({ to: "/mailbox/$mailId", params: { mailId: mail.id } });
    if (router.state.location.pathname !== here.pathname) return;
    const held = getHeldMailIds();
    const available = queue.filter(({ id }) => !held.has(id));
    const next = isMobile ? null : mailToOpenNext(available, mail);
    if (next !== null) requestWorkspaceFocus({ area: "mailbox" });
    void (next === null
      ? router.navigate({ to: "/mailbox" })
      : router.navigate({ to: "/mailbox/$mailId", params: { mailId: next.id } }));
  });
}

function MailPage({
  environmentId,
  mail,
  queue,
  refresh,
  workspaceCard,
}: {
  environmentId: EnvironmentId;
  mail: MailDetail;
  queue: ReadonlyArray<MailSummary>;
  refresh: () => void;
  workspaceCard?: WorkspaceMailCardTarget;
}) {
  const dockWidth = useComposerDockWidthStore(({ width }) => width);
  const isSidebarVisible = useSidebarVisibility();
  const { isMobile } = useSidebarMobile();
  const [isDropping, setIsDropping] = useState(false);
  const [mailViewport, setMailViewport] = useState<HTMLDivElement | null>(null);
  const [originalForMailId, setOriginalForMailId] = useState<MailId | null>(null);
  if (originalForMailId !== null && originalForMailId !== mail.id) setOriginalForMailId(null);
  const pageScrollRef = useRef<HTMLDivElement>(null);
  const articleScrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const conversationScrollRef = useRef<HTMLDivElement>(null);
  const conversationContentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevConversationRef = useRef<{
    readonly mailId: MailId;
    readonly count: number;
    readonly id: string | null;
  } | null>(null);
  const scrollConversationToBottom = () => {
    stickToBottomRef.current = true;
    const scroller = activeConversationScroller(
      conversationScrollRef.current,
      pageScrollRef.current,
    );
    if (scroller !== null) scroller.scrollTop = scroller.scrollHeight;
  };
  const showOriginal = originalForMailId === mail.id && mail.written !== null;
  const displayTitle = showOriginal ? mail.originalTitle : mail.title;
  const goOn = useGoOn(mail, queue);
  const mailRef = { environmentId, mailId: mail.id };
  const control = useMailReply(mailRef, mail, {
    refresh,
    onSent: (staysOpen) =>
      !staysOpen && (control.usersTurn || stillReadingAnswer(mailRef, mail))
        ? goOn()
        : scrollConversationToBottom(),
  });
  const { count: conversationCount, id: conversationTailId } = mailConversationTail(
    mail,
    control.messages,
  );
  const hasConversation = conversationCount > 0;
  const showingMailPage = workspaceCard === undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the conversation to the latest message on open and arrival while respecting manual scroll position
  useLayoutEffect(() => {
    if (!showingMailPage) {
      prevConversationRef.current = null;
      return;
    }
    const prev = prevConversationRef.current;
    prevConversationRef.current = {
      mailId: mail.id,
      count: conversationCount,
      id: conversationTailId,
    };
    const scroller = activeConversationScroller(
      conversationScrollRef.current,
      pageScrollRef.current,
    );
    if (prev === null || prev.mailId !== mail.id) {
      if (articleScrollRef.current !== null) articleScrollRef.current.scrollTop = 0;
      if (hasConversation) {
        stickToBottomRef.current = true;
        if (scroller !== null) scroller.scrollTop = scroller.scrollHeight;
      } else {
        if (pageScrollRef.current !== null) pageScrollRef.current.scrollTop = 0;
        if (conversationScrollRef.current !== null) conversationScrollRef.current.scrollTop = 0;
        stickToBottomRef.current = scroller === null ? true : isNearBottom(scroller);
      }
      return;
    }
    const arrived =
      conversationCount > prev.count ||
      (conversationTailId !== null &&
        conversationTailId !== prev.id &&
        conversationCount >= prev.count);
    if (arrived && stickToBottomRef.current && scroller !== null) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [showingMailPage, mail.id, conversationCount, conversationTailId, hasConversation]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the conversation pinned to the bottom as images, markdown, or the composer resize
  useEffect(() => {
    if (!showingMailPage) return;
    const content = conversationContentRef.current;
    const pane = conversationScrollRef.current;
    const article = articleRef.current;
    const page = pageScrollRef.current;
    const target = content ?? pane ?? article ?? page;
    if (target === null) return;
    const view = target.ownerDocument.defaultView ?? window;
    if (typeof view.ResizeObserver !== "function") return;
    const observer = new view.ResizeObserver(() => {
      const scroller = activeConversationScroller(
        conversationScrollRef.current,
        pageScrollRef.current,
      );
      if (scroller === null) return;
      if (hasConversation) {
        if (stickToBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
        else stickToBottomRef.current = isNearBottom(scroller);
      } else {
        stickToBottomRef.current = isNearBottom(scroller);
      }
    });
    if (content !== null) observer.observe(content);
    if (pane !== null) observer.observe(pane);
    if (article !== null) observer.observe(article);
    if (page !== null) observer.observe(page);
    return () => observer.disconnect();
  }, [showingMailPage, hasConversation]);
  const handleConversationScroll = (target: HTMLDivElement) => {
    if (
      target !== activeConversationScroller(conversationScrollRef.current, pageScrollRef.current)
    ) {
      return;
    }
    stickToBottomRef.current = isNearBottom(target);
  };
  const voiceGroup = mailReplyVoiceOwnerKey(environmentId, mail);
  const sendPending = useIsVoiceSendPending(voiceGroup);
  const editingLocked = control.sending || sendPending;
  const canDelay = useCanDelayMail(environmentId);
  const due =
    mail.status.state === "open" && mail.status.waitingOnAgent !== undefined
      ? mail.waitingReply
      : replyBringingMailBack(mail);
  const machine = mailMachine(mail.origin);
  const closed = useMailClosedMeanwhile(mail);
  const waitingOnAgent = mail.status.state === "open" ? mail.status.waitingOnAgent : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remembers that this open mail was waiting on the agent so an agent close keeps it in view until leaving
  useEffect(() => {
    if (waitingOnAgent !== undefined) {
      rememberWaiting({ environmentId, mailId: mail.id }, waitingOnAgent);
    }
  }, [waitingOnAgent, environmentId, mail.id]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the in-view chat memory when leaving this mail
  useEffect(() => () => leaveChat(environmentId, mail.id), [environmentId, mail.id]);
  useTellMailIsOpen(environmentId, mail.id, control.canReply);

  const canComment = control.canReply && !editingLocked;
  const updateDraft = (update: (reply: MailReply) => MailReply) => {
    if (isMailSending(mailRef) || isVoiceSendPending(voiceGroup)) return false;
    changeMailDraft(mailRef, update);
    return true;
  };
  const takesDrop = (event: DragEvent) =>
    !editingLocked && control.canReply && event.dataTransfer.types.includes("Files");

  const workspaceMessage =
    workspaceCard !== undefined && workspaceCard !== "invalid"
      ? mail.messages.find((each) => each.by === "agent" && each.seq === workspaceCard.seq)
      : undefined;
  const workspaceAgentMessage = workspaceMessage?.by === "agent" ? workspaceMessage : undefined;
  const resolvedWorkspaceCard =
    workspaceCard !== undefined &&
    workspaceCard !== "invalid" &&
    workspaceAgentMessage !== undefined
      ? mailCardOf(workspaceAgentMessage.cards, workspaceCard.cardId)
      : undefined;

  const page = (
    <MailPinsProvider
      mailRef={mailRef}
      machine={machine}
      messages={mail.messages}
      comments={control.reply.comments}
      canComment={canComment}
      onChange={updateDraft}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mail.id}
        messages={mail.messages}
        comments={control.reply.comments}
        canComment={canComment}
        onChange={updateDraft}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={mailRef}
          machine={machine}
          messages={mail.messages}
          comments={control.reply.comments}
          canComment={canComment}
          onChange={updateDraft}
        >
          {workspaceCard !== undefined ? (
            <MailCardWorkspaceView
              mail={mail}
              message={workspaceAgentMessage}
              cardId={workspaceCard === "invalid" ? "" : workspaceCard.cardId}
              card={resolvedWorkspaceCard}
            />
          ) : (
            <MailboxShell
              header={
                <MailHeader
                  title={displayTitle}
                  icon={<MailIcon icon={mail.icon} origin={mail.origin} />}
                  actions={
                    <div className="flex items-center gap-1">
                      {control.usersTurn && canDelay ? (
                        <MailDelayButton
                          mailRef={mailRef}
                          mailTitle={displayTitle}
                          previousUntil={mail.status.state === "delayed" ? mail.status.until : null}
                          disabled={editingLocked}
                          onDelayed={goOn}
                        />
                      ) : null}
                      <MailDetailsButton
                        environmentId={environmentId}
                        mail={mail}
                        showOriginal={showOriginal}
                        onToggleOriginal={() =>
                          setOriginalForMailId((current) => (current === mail.id ? null : mail.id))
                        }
                      />
                    </div>
                  }
                />
              }
            >
              <div
                ref={setMailViewport}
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
                <MailTextCommentViewport viewport={mailViewport}>
                  <div
                    ref={pageScrollRef}
                    tabIndex={-1}
                    data-workspace-focus-default={isMobile ? "" : undefined}
                    onScroll={(event) => handleConversationScroll(event.currentTarget)}
                    className="flex h-full flex-col overflow-y-auto outline-none scrollbar-gutter-both @min-[60rem]/mail:scrollbar-gutter-auto @min-[60rem]/mail:flex-row @min-[60rem]/mail:overflow-hidden"
                    style={
                      {
                        "--chat-composer-dock-size":
                          dockWidth === null ? undefined : `${dockWidth}px`,
                      } as React.CSSProperties
                    }
                  >
                    <div
                      ref={articleScrollRef}
                      tabIndex={-1}
                      className="min-w-0 outline-none @min-[60rem]/mail:flex-1 scrollbar-gutter-both @min-[60rem]/mail:overflow-y-auto"
                    >
                      <article
                        ref={articleRef}
                        className="mx-auto w-full max-w-160 px-(--workspace-gutter-start) pt-2 pb-6 @min-[60rem]/mail:max-w-172 @min-[60rem]/mail:pb-12"
                      >
                        {closed ? (
                          <MailClosedNotice mail={mail} closed={closed} onDismiss={goOn} />
                        ) : null}
                        {isMailDelayed(mail) || due !== undefined ? (
                          <MailDelayedNotice
                            mailRef={mailRef}
                            mailTitle={mail.title}
                            until={due?.deliverAt ?? mailRowTime(mail)}
                            waitingReplyId={due?.id}
                            canDelay={canDelay}
                          />
                        ) : null}
                        <div
                          className={cn(
                            "transition-opacity duration-150 motion-reduce:transition-none",
                            closed && closed.how !== "returned" && "opacity-60",
                          )}
                        >
                          <MailBody
                            mail={mail}
                            control={control}
                            machine={machine}
                            showOriginal={showOriginal}
                            onShowSummary={() => setOriginalForMailId(null)}
                          />
                        </div>
                      </article>
                    </div>
                    <aside className="relative contents @min-[60rem]/mail:flex @min-[60rem]/mail:w-[clamp(20rem,var(--chat-composer-dock-size,33%),50%)] @min-[60rem]/mail:shrink-0 @min-[60rem]/mail:flex-col @min-[60rem]/mail:border-s @min-[60rem]/mail:border-border">
                      <ComposerDockResizeHandle className="hidden @min-[60rem]/mail:block" />
                      <div
                        ref={conversationScrollRef}
                        data-mail-conversation-scroller=""
                        onScroll={(event) => handleConversationScroll(event.currentTarget)}
                        className="mx-auto w-full max-w-160 shrink-0 px-(--workspace-gutter-start) @min-[60rem]/mail:mx-0 @min-[60rem]/mail:flex @min-[60rem]/mail:min-h-0 @min-[60rem]/mail:max-w-none @min-[60rem]/mail:flex-1 @min-[60rem]/mail:flex-col @min-[60rem]/mail:overflow-y-auto @min-[60rem]/mail:px-3.5"
                      >
                        <div ref={conversationContentRef} className="pb-4 @min-[60rem]/mail:pt-3.5">
                          <MailConversation control={control} machine={machine} />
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
                          {isSidebarVisible ? null : <MailUndoNotice />}
                          <MailComposer control={control} />
                        </div>
                      </div>
                    </aside>
                  </div>
                </MailTextCommentViewport>
              </div>
            </MailboxShell>
          )}
        </MailCardsProvider>
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
  return <MailVoiceProvider group={voiceGroup}>{page}</MailVoiceProvider>;
}

function MailBody({
  mail,
  control,
  machine,
  showOriginal,
  onShowSummary,
}: {
  mail: MailDetail;
  control: MailReplyControl;
  machine: string;
  showOriginal: boolean;
  onShowSummary: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const { environmentId } = control.mailRef;
  const [first] = mail.messages;
  const isBeingWritten = mail.status.state === "incoming" && mail.status.waitsFor === "writer";
  const displayTitle = showOriginal ? mail.originalTitle : mail.title;
  const bodyText =
    first.by === "agent"
      ? showOriginal || mail.written === null
        ? first.body
        : mail.written.message
      : "";
  return (
    <>
      {showOriginal ? (
        <div
          role="status"
          className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground"
        >
          <span className="flex items-center gap-2">
            <FileTextIcon aria-hidden className="size-3.5 shrink-0" />
            <T>Showing original message</T>
          </span>
          <Button size="xs" variant="ghost" onClick={onShowSummary}>
            <T>View summarized message</T>
          </Button>
        </div>
      ) : null}
      <h1 className="text-lg font-semibold wrap-anywhere" dir={textDirection(displayTitle)}>
        {displayTitle}
      </h1>
      <p className="mt-1.5 flex min-w-0 items-center gap-2 border-b border-border pb-4 text-xs text-muted-foreground">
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
        {mail.origin.claimed.origin === "external" ? (
          <Badge variant="secondary">
            {gt({ context: "mail from an agent outside this app" })`External`}
          </Badge>
        ) : null}
      </p>
      <div className="pt-4">
        {isBeingWritten ? (
          <QuietLine icon={<PencilLineIcon aria-hidden className="size-3.5 shrink-0" />}>
            <T>Being summarized. Until then, this is the agent's own message.</T>
          </QuietLine>
        ) : null}
        {first.by === "agent" ? (
          <>
            <MailText environmentId={environmentId} message={first} text={bodyText} />
            {mailIsMoney(mail) ? <MailGuidelines environmentId={environmentId} /> : null}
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
  if (!isAway || !isUsersTurn(mail)) return null;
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
