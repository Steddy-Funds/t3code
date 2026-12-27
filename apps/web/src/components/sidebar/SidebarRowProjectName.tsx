import { GitBranchIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { MiddleTruncate } from "../ui/middle-truncate";

/** The project's name, which gives its place to the branch while the row is hovered. */
export function SidebarRowProjectName(props: {
  readonly name: string;
  /** Null when the row already shows its branch, or has none. */
  readonly hoverBranch: string | null;
  readonly keepsWidth?: boolean;
  readonly className: string;
}) {
  if (!props.hoverBranch) {
    return (
      <span
        className={cn("truncate font-normal text-secondary-label text-xs", props.className)}
        dir={textDirection(props.name)}
      >
        {props.name}
      </span>
    );
  }
  return (
    <span
      className={cn(
        "flex min-w-0 font-normal text-secondary-label text-xs",
        props.keepsWidth && "relative",
        props.className,
      )}
    >
      <span
        className={cn(
          "min-w-0 truncate",
          props.keepsWidth
            ? "group-any-hover/sidebar-row:invisible"
            : "group-any-hover/sidebar-row:hidden",
        )}
        dir={textDirection(props.name)}
      >
        {props.name}
      </span>
      <span
        className={cn(
          "hidden min-w-0 flex-1 items-center gap-1 group-any-hover/sidebar-row:flex",
          props.keepsWidth && "absolute inset-0",
        )}
      >
        <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
        <span className="flex min-w-0 flex-1">
          <MiddleTruncate data-sidebar-thread-branch value={props.hoverBranch} showTitle={false} />
        </span>
      </span>
    </span>
  );
}
