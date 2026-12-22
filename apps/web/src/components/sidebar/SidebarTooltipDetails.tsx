import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { CalendarPlusIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { machineIndicator } from "../../state/machineResources";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import { MachineVerdictLine } from "../nodeResources/MachineVerdictLine";

// All of these mount with the row's hover card, so the list itself never subscribes or queries.

export function ThreadStartedLine(props: { readonly createdAt: string }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <CalendarPlusIcon className="size-3 shrink-0 stroke-muted-foreground" />
      <div className="min-w-0 truncate text-foreground/75">
        <T>
          Started <Var>{formatDateTimeTimestamp(props.createdAt, timestampFormat)}</Var>
        </T>
      </div>
    </div>
  );
}

export function ThreadOpeningPrompt(props: {
  readonly thread: Pick<SidebarThreadSummary, "environmentId" | "id">;
}) {
  const text = useEnvironmentQuery(
    orchestrationEnvironment.threadOpeningPrompt({
      environmentId: props.thread.environmentId,
      input: { threadId: props.thread.id },
    }),
  ).data?.text;
  return text ? (
    <div className="line-clamp-4 border-t border-border/60 pt-2 pl-0.5 text-xs whitespace-pre-line text-foreground/75 wrap-break-word">
      {text}
    </div>
  ) : null;
}

export function ThreadMachineVerdict(props: { readonly environmentId: EnvironmentId }) {
  const machine = useAtomValue(machineIndicator.machineIndicatorAtom(props.environmentId));
  return machine.show ? <MachineVerdictLine view={machine} className="min-w-0" /> : null;
}
