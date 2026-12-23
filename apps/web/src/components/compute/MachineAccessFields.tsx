import {
  COMPUTE_ACCESS_LEVELS,
  computeAccessLevelLabel,
  computeAccessReach,
} from "@t3tools/client-runtime/state/compute-start-access";
import type { ComputeMachineLevel } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import { Radio, RadioGroup } from "../ui/radio-group";

/** What a thread may do on a whole machine, and how far that reaches. */
export function MachineAccessFields({
  machine,
  level,
  onChange,
}: {
  readonly machine: string;
  readonly level: ComputeMachineLevel;
  readonly onChange: (level: ComputeMachineLevel) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      <RadioGroup
        aria-label={gt`What the thread may do there`}
        value={level}
        onValueChange={(next) => onChange(next as ComputeMachineLevel)}
      >
        {COMPUTE_ACCESS_LEVELS.map((option) => (
          <label key={option} className="flex items-center gap-2.5">
            <Radio value={option} />
            {computeAccessLevelLabel(option, m)}
            {option === "run" ? (
              <Badge variant="error" size="sm">
                <T>Whole machine</T>
              </Badge>
            ) : null}
          </label>
        ))}
      </RadioGroup>
      <p role="status" className={level === "run" ? "text-destructive" : "text-muted-foreground"}>
        {computeAccessReach(level, machine, m)}
      </p>
    </>
  );
}
