import { useGT } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { Settings2Icon } from "lucide-react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironmentIdentities } from "~/state/environments";

import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { CrossMachineCounts } from "./crossMachine/CrossMachineList";
import { FleetActivity, MachineActivity } from "./crossMachine/FleetActivity";
import { CrossMachineView } from "./CrossMachineView";
import { TaskManagerView } from "./TaskManagerView";
import { WorkersButton } from "./WorkersButton";

/** `/machines` lists every machine; `/machines/$environmentId` is one machine's task manager. */
export function MachinesPage({ environmentId }: { readonly environmentId?: EnvironmentId }) {
  const gt = useGT();

  const label = useEnvironmentIdentities().find(
    (identity) => identity.environmentId === environmentId,
  )?.label;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div
        {...workspaceAreaProps("machines", 1, "Machines")}
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
      >
        <WorkspacePageHeader electron={isElectron}>
          <WorkspaceBreadcrumb ariaLabel={gt`Machines breadcrumb`}>
            {environmentId === undefined ? (
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate">{gt`Machines`}</h1>
              </WorkspaceBreadcrumbItem>
            ) : (
              <>
                <WorkspaceBreadcrumbItem>
                  <Link to="/machines">{gt`Machines`}</Link>
                </WorkspaceBreadcrumbItem>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">{label ?? gt`Machine`}</h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          {environmentId === undefined ? (
            <>
              <CrossMachineCounts />
              <div className="ms-auto flex shrink-0 items-center gap-2">
                <WorkersButton />
                <div className="max-[30rem]:hidden">
                  <FleetActivity />
                </div>
                <Button
                  variant="ghost-muted"
                  size="sm"
                  render={<Link to="/settings/connections" />}
                >
                  <Settings2Icon aria-hidden />
                  <span className="max-sm:sr-only">{gt`Connections`}</span>
                </Button>
              </div>
            </>
          ) : (
            <div className="ms-auto">
              <MachineActivity environmentId={environmentId} />
            </div>
          )}
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
            {environmentId === undefined ? (
              <CrossMachineView />
            ) : (
              <TaskManagerView environmentId={environmentId} />
            )}
          </WorkspacePageContainer>
        </div>
      </div>
    </SidebarInset>
  );
}
