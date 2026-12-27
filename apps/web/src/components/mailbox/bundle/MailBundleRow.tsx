import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { RelativeTimeLabel } from "../../sidebar/SidebarThreadRow";
import { useSidebarMobile } from "../../ui/sidebar";
import type { OpenMailBundleSummary } from "@t3tools/client-runtime/state/mailBundle";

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
    <div
      className={cn(
        "relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] rounded-lg px-2 py-1.5",
        isOpen
          ? "bg-sidebar-row-active forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-sidebar-row-hover",
      )}
    >
      <Link
        to="/mailbox/$mailId"
        params={{ mailId: bundle.leadMailId }}
        aria-current={isOpen ? "page" : undefined}
        data-mail-row-id={bundle.leadMailId}
        data-mail-bundle-row={bundle.id}
        onClick={() => {
          if (isMobile) setOpenMobile(false);
        }}
        className="col-span-2 col-start-1 row-span-2 row-start-1 grid grid-cols-subgrid grid-rows-subgrid outline-hidden after:absolute after:inset-0 after:rounded-lg after:ring-ring focus-visible:after:ring-2 focus-visible:after:ring-inset"
      >
        <span className="col-span-2 flex h-5 min-w-0 items-center gap-2 text-sm">
          <LayersIcon aria-hidden className="size-4 shrink-0 text-sidebar-muted-foreground" />
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              bundle.opened ? "text-sidebar-foreground/80" : "font-medium text-sidebar-foreground",
            )}
            dir={textDirection(bundle.title)}
          >
            {bundle.title}
          </span>
          <span className="shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground">
            <RelativeTimeLabel timestamp={bundle.queuedAt} />
          </span>
        </span>
        <span className="flex h-4.5 min-w-0 items-center gap-2 ps-6 text-2xs text-sidebar-muted-foreground">
          <span className="min-w-0 flex-1 truncate">{senders}</span>
          <span className="max-w-1/2 shrink-0 truncate rounded-sm bg-sidebar-foreground/7 px-1.5 leading-4.5 @max-[12.5rem]/mail-queue:hidden">
            {gt`${{ count: bundle.mails.length }} asks`}
          </span>
        </span>
      </Link>
    </div>
  );
}
