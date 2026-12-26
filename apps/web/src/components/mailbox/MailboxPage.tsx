import { useAtomRefresh } from "@effect/atom-react";
import { mailQueue, type MailboxView } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailId } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { CircleCheckIcon, CircleFadingArrowUpIcon } from "lucide-react";

import { environmentCatalog } from "~/connection/catalog";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { useRetainedVoiceInputSession } from "~/speech/voiceInputSession";
import { mailboxEnvironment, type MailboxState, useMailboxState } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { useSidebarMobile, useSidebarVisibility } from "../ui/sidebar";
import { MailListLinks, useEffectiveMailList } from "./MailAnswered";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { LoadingMail, MailboxProblem, MailboxShell } from "./MailboxShell";
import { MailQueue } from "./MailQueue";
import { useHeldMailIds } from "./mailSend";
import { MailUndoNotice } from "./MailUndoNotice";
import { OpenMail, type WorkspaceMailCardTarget } from "./OpenMail";
import { leadMailIdForOpenMail, openBundleForMail } from "@t3tools/client-runtime/state/mailBundle";
import { OpenMailBundle } from "./bundle/OpenMailBundle";

export function MailboxPage({
  mailId,
  workspaceCard,
}: {
  mailId?: MailId;
  workspaceCard?: WorkspaceMailCardTarget;
}) {
  useRetainedVoiceInputSession(useVoiceTranscriptionDestination());
  const mailbox = useMailboxState();
  const { isMobile } = useSidebarMobile();
  const isSidebarVisible = useSidebarVisibility();
  const list = useEffectiveMailList(mailbox);
  const held = useHeldMailIds();
  if (mailbox.state !== "ready") {
    return (
      <MailboxShell isLoading={mailbox.state === "loading"}>
        <MailboxAway mailbox={mailbox} />
      </MailboxShell>
    );
  }
  const queue = mailQueue(mailbox.view.mails);
  if (mailId !== undefined) {
    const bundle = workspaceCard === undefined ? openBundleForMail(queue, mailId) : null;
    if (bundle !== null) {
      return (
        <OpenMailBundle
          key={bundle.id}
          environmentId={mailbox.environmentId}
          bundle={bundle}
          icons={mailbox.view.icons}
          queue={queue}
        />
      );
    }
    return (
      <OpenMail
        key={mailId}
        environmentId={mailbox.environmentId}
        mailId={mailId}
        queue={queue}
        workspaceCard={workspaceCard}
      />
    );
  }
  const newest = queue.find(({ id }) => !held.has(id));
  if (newest !== undefined && !isMobile) {
    const leadId = (leadMailIdForOpenMail(queue, newest.id) ?? newest.id) as MailId;
    return <Navigate to="/mailbox/$mailId" params={{ mailId: leadId }} replace />;
  }
  return (
    <MailboxShell>
      {newest === undefined && (isSidebarVisible || list === "queue") ? (
        <NoMail
          environmentId={mailbox.environmentId}
          view={isSidebarVisible ? null : mailbox.view}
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
}: {
  environmentId: EnvironmentId;
  view: MailboxView | null;
}) {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CircleCheckIcon />
        </EmptyMedia>
        <EmptyTitle>
          <T>Mailbox empty</T>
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
