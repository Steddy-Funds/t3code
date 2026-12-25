import type { ComposerAction } from "@t3tools/contracts";
import { quickActionLabel } from "@t3tools/shared/quickActions";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface ComposerActionRowProps {
  readonly actions: ReadonlyArray<ComposerAction>;
  readonly onAction: (action: ComposerAction) => void;
  readonly disabled?: boolean;
}

export function ComposerActionRow({ actions, onAction, disabled = false }: ComposerActionRowProps) {
  const gt = useGT();
  if (actions.length === 0) return null;
  return (
    <div role="group" aria-label={gt`Quick actions`} className="flex flex-wrap gap-2">
      {actions.map((action, index) => (
        <ActionChip
          key={action.id}
          action={action}
          tinted={index === 0}
          disabled={disabled}
          onAction={onAction}
        />
      ))}
    </div>
  );
}

function ActionChip({
  action,
  tinted,
  disabled,
  onAction,
}: {
  readonly action: ComposerAction;
  readonly tinted: boolean;
  readonly disabled: boolean;
  readonly onAction: (action: ComposerAction) => void;
}) {
  const chip = (
    <Button
      size="chip"
      variant={tinted ? "primary-outline" : "outline"}
      disabled={disabled}
      aria-description={action.says}
      onClick={() => onAction(action)}
    >
      <span className="min-w-0 wrap-anywhere text-start">{quickActionLabel(action)}</span>
    </Button>
  );
  return (
    <div className="flex max-w-full rounded-(--control-radius) bg-background *:shrink">
      {action.says === undefined ? (
        chip
      ) : (
        <Tooltip>
          <TooltipTrigger render={chip} />
          <TooltipPopup side="top" align="start">
            {action.says}
          </TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}
