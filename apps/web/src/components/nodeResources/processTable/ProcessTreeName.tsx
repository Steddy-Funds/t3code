import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

const MAX_INDENT = 7;

/** A process or group name with its tree toggle; the tooltip carries the full command. */
export function ProcessTreeName({
  name,
  command,
  depth,
  expandable,
  expanded,
  onToggle,
  color,
  children,
}: {
  readonly name: string;
  readonly command?: string;
  readonly depth: number;
  readonly expandable: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** A CSS colour for a dot before the name, such as a group's owner. */
  readonly color?: string | undefined;
  /** Shown after the name, such as a group's process count. */
  readonly children?: ReactNode;
}) {
  const gt = useGT();

  const label = <span className="min-w-0 truncate font-medium text-foreground">{name}</span>;
  return (
    <div
      className="flex min-w-0 items-center gap-1.5"
      style={{ paddingInlineStart: `${Math.min(depth, MAX_INDENT) * 10}px` }}
    >
      {expandable ? (
        <Button
          size="icon-micro"
          variant="ghost-muted"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse ${{ name }}` : gt`Expand ${{ name }}`}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5 rtl:rotate-180" />
          )}
        </Button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden />
      )}
      {color === undefined ? null : (
        <span aria-hidden className="size-1.5 shrink-0 rounded-xs" style={{ background: color }} />
      )}
      {command ? (
        <Tooltip>
          <TooltipTrigger render={label} />
          <TooltipPopup side="top" variant="code">
            {command}
          </TooltipPopup>
        </Tooltip>
      ) : (
        label
      )}
      {children}
    </div>
  );
}
