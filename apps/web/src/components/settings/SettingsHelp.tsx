import { useGT } from "gt-react";
import { InfoIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export function WithSettingsHelp({ children, help }: { children: ReactNode; help: ReactNode }) {
  const titleId = useId();
  return (
    <div className="flex min-w-0 items-center gap-1">
      <div className="min-w-0" id={titleId}>
        {children}
      </div>
      <SettingsHelp titleId={titleId}>{help}</SettingsHelp>
    </div>
  );
}

export function SettingsHelp({ children, titleId }: { children: ReactNode; titleId: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const buttonId = useId();
  const descriptionId = useId();
  const description = <span id={descriptionId}>{children}</span>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        id={buttonId}
        delay={200}
        openOnHover
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setOpen(true);
        }}
        render={
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            aria-label={gt`Show details`}
            aria-labelledby={`${titleId} ${buttonId}`}
            aria-describedby={descriptionId}
          >
            <InfoIcon aria-hidden className="size-3.5" />
          </Button>
        }
      />
      {open ? null : <span hidden>{description}</span>}
      <PopoverPopup
        side="top"
        aria-labelledby={titleId}
        tooltipStyle
        initialFocus={false}
        finalFocus={false}
        className="max-w-[min(20rem,calc(100vw-1rem))] wrap-anywhere whitespace-normal [--glass-opacity:100%]"
      >
        <div className="max-h-[calc(var(--available-height)-1rem)] overflow-y-auto">
          {open ? description : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
