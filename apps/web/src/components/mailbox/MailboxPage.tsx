import { useAtomRefresh } from "@effect/atom-react";
import { mailQueue, mailWorking, type MailboxView } from "@t3tools/client-runtime/state/mailbox";
import {
  leadMailIdForOpenMail,
  type RememberedMailBundle,
  resolveMailRouteTarget,
} from "@t3tools/client-runtime/state/mailBundle";
import type { EnvironmentId, MailId } from "@t3tools/contracts";
import { Navigate, useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { CircleCheckIcon, CircleFadingArrowUpIcon, SquarePenIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { openFireBox } from "~/fire/box";
import { useFireAvailable } from "~/fire/outbox";
import { useClientSettings } from "~/hooks/useSettings";
import { formatSnapShotShortcutLabel } from "~/lib/snapShotShortcut";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { useRetainedVoiceInputSession } from "~/speech/voiceInputSession";
import { mailboxEnvironment, type MailboxState, useMailboxState } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile, useSidebarVisibility } from "../ui/sidebar";
import { MailListLinks, useEffectiveMailList } from "./MailAnswered";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { LoadingMail, MailboxProblem, MailboxShell } from "./MailboxShell";
import { MailQueue } from "./MailQueue";
import { useHeldMailIds } from "./mailSend";
import { MailUndoNotice } from "./MailUndoNotice";
import { OpenMail, type WorkspaceMailCardTarget } from "./OpenMail";
import { OpenMailBundle } from "./bundle/OpenMailBundle";

export function MailboxPage({
  mailId,
  workspaceCard,
}: {
  mailId?: MailId;
  workspaceCard?: WorkspaceMailCardTarget;
}) {
  useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const gt = useGT();
  const router = useRouter();
  const mailbox = useMailboxState();
  const fireAvailable = useFireAvailable();
  const fireShortcut = useClientSettings((settings) => settings.snapShotShortcut);
  const { isMobile } = useSidebarMobile();
  const isSidebarVisible = useSidebarVisibility();
  const list = useEffectiveMailList(mailbox);
  const held = useHeldMailIds();
  const [rememberedState, setRememberedState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly remembered: RememberedMailBundle;
  } | null>(null);

  const queue = mailbox.state === "ready" ? mailQueue(mailbox.view.mails) : [];
  const working = mailbox.state === "ready" ? mailWorking(mailbox.view.mails) : [];
  const activeRemembered =
    mailbox.state === "ready" && rememberedState?.environmentId === mailbox.environmentId
      ? rememberedState.remembered
      : null;
  const resolved =
    mailbox.state === "ready" && mailId !== undefined && workspaceCard === undefined
      ? resolveMailRouteTarget(queue, mailId, activeRemembered)
      : null;

  if (mailbox.state === "ready") {
    const nextRememberedState =
      resolved?.nextRemembered == null
        ? null
        : { environmentId: mailbox.environmentId, remembered: resolved.nextRemembered };
    if (
      rememberedState?.environmentId !== nextRememberedState?.environmentId ||
      rememberedState?.remembered.routeMailId !== nextRememberedState?.remembered.routeMailId ||
      rememberedState?.remembered.targetMailId !== nextRememberedState?.remembered.targetMailId ||
      rememberedState?.remembered.bundleId !== nextRememberedState?.remembered.bundleId
    ) {
      setRememberedState(nextRememberedState);
    }
  }

  const replaceToMailId =
    resolved !== null && mailId !== undefined && resolved.target.mailId !== mailId
      ? resolved.target.mailId
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the browser address to the new bundle lead or last open mail without pushing a history entry
  useEffect(() => {
    if (replaceToMailId === null) return;
    void router.navigate({
      to: "/mailbox/$mailId",
      params: { mailId: replaceToMailId },
      replace: true,
    });
  }, [replaceToMailId, router]);

  if (mailbox.state !== "ready") {
    return (
      <MailboxShell isLoading={mailbox.state === "loading"}>
        <MailboxAway mailbox={mailbox} />
      </MailboxShell>
    );
  }
  if (mailId !== undefined) {
    if (resolved?.target.kind === "bundle") {
      return (
        <OpenMailBundle
          key={resolved.target.bundle.id}
          environmentId={mailbox.environmentId}
          bundle={resolved.target.bundle}
          icons={mailbox.view.icons}
          queue={queue}
        />
      );
    }
    const targetMailId = resolved?.target.mailId ?? mailId;
    const fallbackTitle = mailbox.view.mails.find(({ id }) => id === targetMailId)?.title;
    return (
      <OpenMail
        key={targetMailId}
        environmentId={mailbox.environmentId}
        mailId={targetMailId}
        queue={queue}
        fallbackTitle={fallbackTitle}
        workspaceCard={workspaceCard}
      />
    );
  }
  const newest = queue.find(({ id }) => !held.has(id));
  if (newest !== undefined && !isMobile) {
    const leadId = (leadMailIdForOpenMail(queue, newest.id) ?? newest.id) as MailId;
    return <Navigate to="/mailbox/$mailId" params={{ mailId: leadId }} replace />;
  }
  const hasWorking = working.length > 0;
  const showEmpty = newest === undefined && (isSidebarVisible || (list === "queue" && !hasWorking));
  const fireShortcutLabel = formatSnapShotShortcutLabel(fireShortcut);
  return (
    <MailboxShell
      header={
        !isSidebarVisible && fireAvailable ? (
          <>
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
              <T context="mailbox">Mail</T>
            </h1>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Fire and forget`}
                  onClick={(event) => openFireBox({ opener: event.currentTarget })}
                >
                  <SquarePenIcon />
                </Button>
              }
              label={gt`Fire and forget (${{ shortcut: fireShortcutLabel }})`}
            />
          </>
        ) : undefined
      }
    >
      {showEmpty ? (
        <NoMail
          environmentId={mailbox.environmentId}
          view={isSidebarVisible ? null : mailbox.view}
          hasWorking={hasWorking}
        />
      ) : (
        <MailQueue />
      )}
      <div className="mx-auto flex w-full max-w-160 shrink-0 flex-col gap-2 px-(--workspace-gutter-start) pb-3 empty:hidden">
        <MailboxAwayNotice />
        {isSidebarVisible ? null : <MailUndoNotice />}
      </div>
    </MailboxShell>
  );
}

function NoMail({
  environmentId,
  view,
  hasWorking = false,
}: {
  environmentId: EnvironmentId;
  view: MailboxView | null;
  hasWorking?: boolean;
}) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleCheckIcon />
        </EmptyMedia>
        <EmptyTitle>
          {hasWorking ? <T>Nothing waiting for you</T> : <T>Mailbox empty</T>}
        </EmptyTitle>
      </EmptyHeader>
      {view ? (
        <EmptyContent>
          <MailListLinks environmentId={environmentId} view={view} />
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

function MailboxAway({ mailbox }: { mailbox: Exclude<MailboxState, { state: "ready" }> }) {
  const gt = useGT();
  if (mailbox.state === "loading") {
    return <LoadingMail />;
  }
  if (mailbox.state === "too_old") {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CircleFadingArrowUpIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No mailbox yet</T>
          </EmptyTitle>
          <EmptyDescription>
            {mailbox.name === null
              ? gt`None of your machines runs a T3 Code with a mailbox. Update one to get mail.`
              : gt`${{ machine: mailbox.name }} needs a newer T3 Code to hold your mail.`}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return mailbox.state === "failed" ? (
    <MailboxFailed mailbox={mailbox} />
  ) : (
    <MailboxUnreachable mailbox={mailbox} />
  );
}

function MailboxFailed({ mailbox }: { mailbox: Extract<MailboxState, { state: "failed" }> }) {
  const retry = useAtomRefresh(mailboxEnvironment.mailbox(mailbox.environmentId));
  return (
    <MailboxProblem title={<T>Mail couldn't be opened</T>} onRetry={retry}>
      <T>
        <Var>{mailbox.name}</Var> is connected, but its mailbox didn't answer.
      </T>
    </MailboxProblem>
  );
}

function MailboxUnreachable({
  mailbox,
}: {
  mailbox: Extract<MailboxState, { state: "unreachable" }>;
}) {
  const gt = useGT();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const name = mailbox.name ?? gt`The mailbox machine`;
  return (
    <MailboxProblem
      title={<T>Mailbox machine unreachable</T>}
      onRetry={mailbox.inThisApp ? () => void retryNow(mailbox.environmentId) : null}
    >
      {mailbox.inThisApp ? (
        <T>
          <Var>{name}</Var> isn't responding. Check that it's online and try again.
        </T>
      ) : (
        <T>
          <Var>{name}</Var> isn't connected to this app. Connect it, or pick another machine in
          Settings.
        </T>
      )}
    </MailboxProblem>
  );
}
