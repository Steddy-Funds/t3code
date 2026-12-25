import { useAtomRefresh } from "@effect/atom-react";
import { mailQueue } from "@t3tools/client-runtime/state/mailbox";
import type { MailId } from "@t3tools/contracts";
import { Link, Navigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { CircleCheckIcon, CircleFadingArrowUpIcon, WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { mailboxEnvironment, type MailboxState, useMailboxState } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset, useSidebarMobile } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { MailQueue } from "./MailQueue";

export function MailboxPage({ mailId }: { mailId?: MailId }) {
  const mailbox = useMailboxState();
  const { isMobile } = useSidebarMobile();
  if (mailbox.state !== "ready") {
    return (
      <MailboxShell>
        <MailboxAway mailbox={mailbox} />
      </MailboxShell>
    );
  }
  const newest = mailQueue(mailbox.view.mails)[0];
  if (mailId === undefined && newest !== undefined && !isMobile) {
    return <Navigate to="/mailbox/$mailId" params={{ mailId: newest.id }} replace />;
  }
  return (
    <MailboxShell>
      {newest === undefined ? <NoMail /> : isMobile ? <MailQueue /> : null}
    </MailboxShell>
  );
}

function MailboxShell({ children }: { children: ReactNode }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        {...workspaceAreaProps("mailbox", 1, "Mail")}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <WorkspacePageHeader electron={isElectron}>
          <h1 className="truncate text-sm font-medium">
            <T context="mailbox">Mail</T>
          </h1>
        </WorkspacePageHeader>
        {children}
      </div>
    </SidebarInset>
  );
}

function NoMail() {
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
    </Empty>
  );
}

function MailboxAway({ mailbox }: { mailbox: Exclude<MailboxState, { state: "ready" }> }) {
  const gt = useGT();
  if (mailbox.state === "loading") {
    return (
      <div
        role="status"
        aria-label={gt`Loading mail`}
        className="mx-auto flex w-full max-w-160 flex-col gap-4 px-(--workspace-gutter-start) pt-6"
      >
        <Skeleton className="h-5 w-3/5" />
        <Skeleton className="h-3 w-1/4" />
        <Skeleton className="mt-4 h-3 w-full" />
        <Skeleton className="h-3 w-11/12" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    );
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

function MailboxProblem({
  title,
  onRetry,
  children,
}: {
  title: ReactNode;
  onRetry: (() => void) | null;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Alert variant="error" className="max-w-120">
        <WifiOffIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{children}</AlertDescription>
        <AlertAction>
          {onRetry ? (
            <Button size="sm" variant="outline" onClick={onRetry}>
              <T>Retry</T>
            </Button>
          ) : (
            <Button size="sm" variant="outline" render={<Link to="/settings/connections" />}>
              <T>Open settings</T>
            </Button>
          )}
        </AlertAction>
      </Alert>
    </div>
  );
}
