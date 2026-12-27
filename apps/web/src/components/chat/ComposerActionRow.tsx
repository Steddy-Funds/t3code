import type { ComposerAction, ReaderClock } from "@t3tools/contracts";
import { quickActionLabel } from "@t3tools/shared/quickActions";
import { useGT } from "gt-react";
import type { FocusEvent } from "react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly clock: ReaderClock;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabledReason: string | null;
}

function revealKeyboardFocus({ currentTarget, target }: FocusEvent<HTMLElement>) {
  if (!target.matches(":focus-visible")) return;
  const unscaledChip = [...currentTarget.children].find((chip) => chip.contains(target));
  unscaledChip?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function ComposerActionRow({
  actions,
  clock,
  onAction,
  disabledReason,
}: ComposerActionRowProps) {
  const gt = useGT();
  if (actions.length === 0) return null;
  return (
    <div role="group" aria-label={gt`Quick actions`} className="relative">
      <div
        data-scroll-left={gt`Scroll quick actions left`}
        data-scroll-right={gt`Scroll quick actions right`}
        onFocus={revealKeyboardFocus}
        className="chip-carousel -m-1 flex snap-x snap-mandatory gap-2 has-focus-visible:snap-none overflow-x-auto overflow-y-hidden overscroll-x-contain p-1 motion-safe:scroll-smooth"
      >
        {actions.map((action, index) => (
          <div key={action.id} className="shrink-0 snap-start">
            <ActionChip
              action={action}
              clock={clock}
              tinted={index === 0}
              disabledReason={disabledReason}
              onAction={onAction}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function ActionChip({
  action,
  clock,
  tinted,
  disabledReason,
  onAction,
}: {
  readonly action: ComposerAction;
  readonly clock: ReaderClock;
  readonly tinted: boolean;
  readonly disabledReason: string | null;
  readonly onAction: (action: ComposerAction) => void;
}) {
  const explanation = disabledReason ?? action.says;
  return (
    <Tooltip disabled={explanation === undefined}>
      <TooltipTrigger
        render={
          <div className="chip-carousel-chip flex rounded-(--control-radius) bg-background" />
        }
      >
        <Button
          size="chip"
          variant={tinted ? "primary-outline" : "outline"}
          disabled={disabledReason !== null}
          aria-description={explanation}
          onClick={() => onAction(action)}
        >
          <span className="whitespace-nowrap">{quickActionLabel(action, { clock })}</span>
        </Button>
      </TooltipTrigger>
      <TooltipPopup side="top" align="start">
        {explanation}
      </TooltipPopup>
    </Tooltip>
  );
}
