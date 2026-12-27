import { SettingsGroup } from "./SettingsGroup";
import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { useSettingsSearchTarget, useSettingsSearchTargetId } from "./settingsLayout";

export function FoldedSettingsSection({
  id,
  title,
  titleAction,
  summary,
  control,
  headerPlacement = "inside",
  collapsedContent,
  children,
}: {
  readonly id: string;
  readonly title: ReactNode;
  readonly titleAction?: ReactNode;
  readonly summary?: string | null;
  readonly control?: ReactNode;
  readonly headerPlacement?: "inside" | "outside";
  /** Shown under the header only while folded. */
  readonly collapsedContent?: ReactNode;
  readonly children: ReactNode;
}) {
  const summaryId = useId();
  const [open, setOpen] = useState(false);
  const searchTargetId = useSettingsSearchTargetId();
  const targetRef = useSettingsSearchTarget<HTMLElement>(id);
  // A search jump lands inside the fold, so open it before the scroll runs.
  const [seenSearchTargetId, setSeenSearchTargetId] = useState<string | null>(null);
  if (seenSearchTargetId !== searchTargetId) {
    setSeenSearchTargetId(searchTargetId);
    if (searchTargetId === id && !open) setOpen(true);
  }

  if (headerPlacement === "outside") {
    return (
      <section id={id} ref={targetRef} tabIndex={-1} className="outline-none">
        <Collapsible open={open} onOpenChange={setOpen}>
          <div className="space-y-2.5">
            <div
              data-settings-scroll-target
              className="flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4"
            >
              <h2 className="flex items-center gap-1 pointer-coarse:gap-3">
                <CollapsibleTrigger className="flex min-h-7 items-center gap-2 rounded-md text-sm font-normal text-foreground/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                  {title}
                  <ChevronRightIcon
                    aria-hidden
                    className={cn(
                      "size-4 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                      open && "rotate-90",
                    )}
                  />
                </CollapsibleTrigger>
                {titleAction}
              </h2>
              {control}
            </div>
            <CollapsiblePanel>
              <SettingsGroup>{children}</SettingsGroup>
            </CollapsiblePanel>
          </div>
        </Collapsible>
      </section>
    );
  }

  const summaryLabel = summary ? (
    <span
      id={summaryId}
      className="min-w-10 grow truncate text-xs text-muted-foreground contain-inline-size"
    >
      {summary}
    </span>
  ) : null;
  const trigger = (
    <CollapsibleTrigger
      aria-describedby={titleAction && summary ? summaryId : undefined}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-md",
        titleAction ? "after:absolute after:inset-0" : "flex-1 basis-auto",
      )}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
          open && "rotate-90",
        )}
      />
      <span className="shrink-0 text-sm font-medium">{title}</span>
      {titleAction ? null : summaryLabel}
    </CollapsibleTrigger>
  );

  return (
    <section id={id} ref={targetRef} tabIndex={-1} className="outline-none">
      <Collapsible open={open} onOpenChange={setOpen} render={<SettingsGroup divided={false} />}>
        {/* Controls drop below the title once it and 2.5rem of summary no longer fit beside them. */}
        <div className="flex flex-wrap items-center gap-x-4 px-3 sm:px-4">
          {titleAction ? (
            <div className="relative flex min-w-0 flex-1 basis-auto items-center gap-1 pointer-coarse:gap-3">
              {trigger}
              {titleAction}
              {summaryLabel}
            </div>
          ) : (
            trigger
          )}
          {control ? (
            <div className="ms-auto flex max-w-full items-center py-1.5">{control}</div>
          ) : null}
        </div>
        {!open && collapsedContent ? (
          <div className="border-t border-border/50 empty:hidden">{collapsedContent}</div>
        ) : null}
        <CollapsiblePanel>
          <div className="border-t border-border/50 *:not-first:border-t *:not-first:border-border/50">
            {children}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
