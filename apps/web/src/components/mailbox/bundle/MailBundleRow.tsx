import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { RelativeTimeLabel } from "../../sidebar/SidebarThreadRow";
import { useSidebarMobile } from "../../ui/sidebar";
import type { OpenMailBundleSummary } from "./mailBundle.logic";

export function MailBundleRow({
  bundle,
  isOpen,
}: {
  readonly bundle: OpenMailBundleSummary;
  readonly isOpen: boolean;
}) {
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const senders = bundle.senders.join(", ");
  return (
    <Link
      to="/mailbox/$mailId"
      params={{ mailId: bundle.leadMailId }}
      aria-current={isOpen ? "page" : undefined}
      data-mail-bundle-row={bundle.id}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      className={cn(
        "flex w-full min-w-0 gap-2 rounded-lg px-2 py-1.5 outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
        isOpen
          ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-sidebar-row-hover",
      )}
    >
      <span className="flex h-5 shrink-0 items-center">
        <LayersIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-2 text-sm">
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              bundle.opened
                ? "text-sidebar-foreground/80"
                : "font-medium text-sidebar-foreground",
            )}
            dir={textDirection(bundle.title)}
          >
            {bundle.title}
          </span>
          <span className="shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground">
            <RelativeTimeLabel timestamp={bundle.queuedAt} />
          </span>
        </span>
        <span className="flex h-4.5 min-w-0 items-center gap-2 text-2xs text-sidebar-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{senders}</span>
          <span className="max-w-1/2 shrink-0 truncate rounded-sm bg-sidebar-foreground/7 px-1.5 leading-4.5 @max-[12.5rem]/mail-queue:hidden">
            {gt`${{ count: bundle.mails.length }} asks`}
          </span>
        </span>
      </span>
    </Link>
  );
}
