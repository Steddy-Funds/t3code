import { T, useGT } from "gt-react";

import type { OutageCheck } from "../../state/providerOutages";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

export function OutageCheckButton({
  check,
  short = false,
}: {
  readonly check: OutageCheck;
  readonly short?: boolean;
}) {
  const gt = useGT();
  const { checking, canCheck } = check;
  const button = (
    <Button
      size="xs"
      variant="outline"
      aria-disabled={!canCheck || checking || undefined}
      aria-busy={checking || undefined}
      onClick={() => void check.check()}
    >
      <span className="grid place-items-center *:col-start-1 *:row-start-1">
        <span className={checking ? "invisible" : undefined}>
          {short ? gt({ context: "button, look again whether a model answers" })`Check` : null}
          {short ? null : <T>Check again</T>}
        </span>
        <span className={checking ? "flex items-center gap-1.5" : "invisible flex gap-1.5"}>
          <Spinner size="xs" aria-hidden />
          <T>Checking</T>
        </span>
      </span>
    </Button>
  );
  return canCheck ? (
    button
  ) : (
    <SharedTooltipTrigger
      render={button}
      label={gt`This connection can't start a check on this machine.`}
    />
  );
}
