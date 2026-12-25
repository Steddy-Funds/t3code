import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export function MailboxShell({
  header,
  isLoading = false,
  children,
}: {
  header?: ReactNode;
  isLoading?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        {...workspaceAreaProps("mailbox", 1, gt({ context: "mailbox" })`Mail`)}
        data-workspace-unavailable={isLoading}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <WorkspacePageHeader electron={isElectron}>
          {header ?? (
            <h1 className="truncate text-sm font-medium">
              <T context="mailbox">Mail</T>
            </h1>
          )}
        </WorkspacePageHeader>
        {children}
      </div>
    </SidebarInset>
  );
}

export function LoadingMail() {
  const gt = useGT();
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

export function MailboxProblem({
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
