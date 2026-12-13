import type { ReactNode } from "react";

import { T, useGT } from "gt-react";
import { Spinner } from "~/components/ui/spinner";
import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { CODE_NAVIGATION_UNSAFE_CSS } from "~/components/code/codeNavigationDom";
import { DIFF_SURFACE_THEME_UNSAFE_CSS } from "~/lib/diffRendering";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export const FILE_SURFACE_SUBHEADER_CLASS =
  "flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-background px-3 in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent";

export const FILE_LINK_REVEAL_ATTRIBUTE = "data-file-link-reveal";

export const FILE_LINK_REVEAL_UNSAFE_CSS = `
  ${DIFF_SURFACE_THEME_UNSAFE_CSS}

  /* Tab completion's jump: a chip after the caret's line naming the line the next edit is on. */
  [data-edit-prediction-jump] {
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 0.35em;
    height: 1lh;
    margin-inline-start: 1.5ch;
    padding-inline: 0.5ch;
    border: 1px solid color-mix(in lab, var(--diffs-fg) 25%, transparent);
    border-radius: 4px;
    font-size: 0.85em;
    line-height: 1;
    white-space: nowrap;
    pointer-events: none;
    user-select: none;
    color: color-mix(in lab, var(--diffs-fg) 60%, transparent);
    background: var(--diffs-bg);
  }
  /* A prediction's replaced characters: underlined in place, the new text in grey after them.
     Characters it only removes keep the editor's strike-through. */
  [data-edit-prediction-replaced-range] {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 1;
    height: 1lh;
    pointer-events: none;
    background: linear-gradient(
      to top,
      transparent 1px,
      color-mix(in lab, var(--diffs-fg) 55%, transparent) 1px,
      color-mix(in lab, var(--diffs-fg) 55%, transparent) 2px,
      transparent 2px
    );
  }
  [data-edit-prediction-jump] kbd {
    font: inherit;
    padding-inline: 0.4ch;
    border: 1px solid color-mix(in lab, var(--diffs-fg) 25%, transparent);
    border-radius: 3px;
  }

  diffs-container {
    --diffs-bg: var(--code-background, var(--background)) !important;
    --diffs-light-bg: var(--code-background, var(--background)) !important;
    --diffs-dark-bg: var(--code-background, var(--background)) !important;
    background-color: var(--code-background, var(--background)) !important;
    color: var(--code-foreground, var(--foreground)) !important;
  }

  /* Tint through --diffs-line-bg, not background-color. The editor paints row
     tints on a layer below its text selection; a background on the row itself
     covers the selection and makes selected text on this line invisible. */
  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-line] {
    --diffs-line-bg: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 82%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      )
    ) !important;
  }

  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-column-number] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 60%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      )
    ) !important;
    color: var(--diffs-selection-number-fg) !important;
  }

  ${CODE_NAVIGATION_UNSAFE_CSS}
`;

export function FileSurfaceAction(props: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const pressed = props.pressed;
  return (
    <SharedTooltipTrigger
      render={
        pressed === undefined ? (
          <Button
            type="button"
            className="shrink-0"
            disabled={props.disabled ?? false}
            onClick={props.onPress}
            aria-label={props.label}
            variant="ghost"
            size="icon-sm"
          >
            {props.children}
          </Button>
        ) : (
          <Toggle
            className="shrink-0"
            pressed={pressed}
            disabled={props.disabled ?? false}
            onPressedChange={props.onPress}
            aria-label={props.label}
            variant="ghost"
            size="sm"
          >
            {props.children}
          </Toggle>
        )
      }
      label={props.label}
    />
  );
}

export function FileSurfaceNotice(props: { readonly children: ReactNode }) {
  return (
    <div
      role="status"
      className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
    >
      {props.children}
    </div>
  );
}

export function FileSurfaceLoading(props: { readonly className?: string }) {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt("Loading file")}
      className={cn(
        "flex min-h-0 flex-1 items-center justify-center text-muted-foreground",
        props.className,
      )}
    >
      <Spinner size="lg" />
    </div>
  );
}

export function FileSurfaceFailure(props: {
  readonly message: string;
  readonly onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed"
    >
      <p className="text-destructive">{props.message}</p>
      {props.onRetry ? (
        <button
          type="button"
          onClick={props.onRetry}
          className="rounded-md border border-input px-2.5 py-1 text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <T>Try again</T>
        </button>
      ) : null}
    </div>
  );
}
