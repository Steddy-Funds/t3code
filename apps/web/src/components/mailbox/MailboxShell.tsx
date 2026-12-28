import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { SquarePenIcon, WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { openFireBox } from "~/fire/box";
import { useFireAvailable } from "~/fire/outbox";
import { useClientSettings } from "~/hooks/useSettings";
import { formatSnapShotShortcutLabel } from "~/lib/snapShotShortcut";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset, useSidebarVisibility } from "../ui/sidebar";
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
  const isSidebarVisible = useSidebarVisibility();
  const fireAvailable = useFireAvailable();
  const fireShortcut = useClientSettings((settings) => settings.snapShotShortcut);
  const fireShortcutLabel = formatSnapShotShortcutLabel(fireShortcut);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        {...workspaceAreaProps("mailbox", 1, gt({ context: "mailbox" })`Mail`)}
        data-workspace-unavailable={isLoading}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <WorkspacePageHeader electron={isElectron}>
          {header ?? (
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
              <T context="mailbox">Mail</T>
            </h1>
          )}
          {!isSidebarVisible && fireAvailable ? (
            <div className="ms-auto shrink-0">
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
            </div>
          ) : null}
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
