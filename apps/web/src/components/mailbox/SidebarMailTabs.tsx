import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { InboxIcon, MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useWaitingMailCount } from "~/state/mailbox";

import { useNavigateToThreads, useShowsMail } from "../sidebar/mainAppLocation";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { useSidebarMobile } from "../ui/sidebar";

export function SidebarMailTabs({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToThreads = useNavigateToThreads();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const showsMail = useShowsMail();
  const waiting = useWaitingMailCount();
  const mail = gt({ context: "mailbox" })`Mail`;
  const threads = gt`Threads`;
  return (
    <div className="@container flex min-w-0 flex-1 justify-end">
      <div
        className={cn(
          "flex min-w-0 rounded-lg [-webkit-app-region:no-drag]",
          onBackdrop && "bg-background/70",
        )}
      >
        <ToggleGroup
          aria-label={gt`Mail or threads`}
          className="w-auto min-w-0"
          size="xs"
          value={[showsMail ? "mail" : "threads"]}
          onValueChange={([next]) => {
            if (next === "mail") {
              if (isMobile) setOpenMobile(false);
              void navigate({ to: "/mailbox" });
            }
            if (next === "threads") void navigateToThreads();
          }}
        >
          <ToggleGroupItem
            value="mail"
            className="min-w-0 shrink"
            aria-label={waiting > 0 ? gt`Mail, ${{ count: waiting }} waiting` : mail}
          >
            <TabContent icon={<InboxIcon className="size-3.5" />} label={mail}>
              {waiting > 0 ? (
                <span className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-2xs leading-none tabular-nums text-primary-foreground">
                  {waiting}
                </span>
              ) : null}
            </TabContent>
          </ToggleGroupItem>
          <ToggleGroupItem value="threads" className="min-w-0 shrink-[2.3]" aria-label={threads}>
            <TabContent icon={<MessageSquareIcon className="size-3.5" />} label={threads} />
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
    </div>
  );
}

function TabContent({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  children?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs @min-[10rem]:gap-1.5 @min-[10rem]:px-2 @min-[10rem]:text-sm">
      <LabelOrIcon icon={icon} label={label} />
      {children}
    </span>
  );
}

function LabelOrIcon({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <span className="flex h-6 min-w-3.5 flex-wrap overflow-hidden leading-6">
      <span className="-ms-4 flex h-6 w-4 grow items-center justify-center overflow-hidden ps-4">
        {icon}
      </span>
      <span>{label}</span>
    </span>
  );
}
