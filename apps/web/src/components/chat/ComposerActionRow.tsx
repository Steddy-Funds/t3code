import type { ComposerAction, ReaderClock } from "@t3tools/contracts";
import { quickActionLabel } from "@t3tools/shared/quickActions";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly clock: ReaderClock;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabledReason: string | null;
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
    <div role="group" aria-label={gt`Quick actions`} className="flex flex-wrap gap-2">
      {actions.map((action, index) => (
        <ActionChip
          key={action.id}
          action={action}
          clock={clock}
          tinted={index === 0}
          disabledReason={disabledReason}
          onAction={onAction}
        />
      ))}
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
          <div className="flex max-w-full rounded-(--control-radius) bg-background *:shrink" />
        }
      >
        <Button
          size="chip"
          variant={tinted ? "primary-outline" : "outline"}
          disabled={disabledReason !== null}
          aria-description={explanation}
          onClick={() => onAction(action)}
        >
          <span className="min-w-0 wrap-anywhere text-start">
            {quickActionLabel(action, { clock })}
          </span>
        </Button>
      </TooltipTrigger>
      <TooltipPopup side="top" align="start">
        {explanation}
      </TooltipPopup>
    </Tooltip>
  );
}
