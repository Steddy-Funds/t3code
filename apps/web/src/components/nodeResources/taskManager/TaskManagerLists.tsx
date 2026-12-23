import { type Msg, msg, useGT, useMessages } from "gt-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, type Atom } from "effect/reactivity";

import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { serverEnvironment } from "~/state/server";

import { MachineListCard } from "../primitives/MachineListCard";
import type { ProcessViewMode } from "../primitives/ProcessViewToggle";
import {
  MachineProcessList,
  type MachineProcessListState,
  type ProcessesResult,
  type TaskManagerTab,
} from "../processTable/MachineProcessList";
import { runningThreadCountAtom } from "../runningThreads";
import { TaskManagerBuckets } from "./TaskManagerBuckets";
import { TaskManagerThreads } from "./TaskManagerThreads";

const LISTS = [
  { value: "processes", label: msg("Processes") },
  { value: "threads", label: msg("Threads") },
  { value: "buckets", label: msg("Buckets & claims") },
] as const satisfies ReadonlyArray<{ value: TaskManagerTab; label: string | Msg }>;

function isTaskManagerTab(value: unknown): value is TaskManagerTab {
  return LISTS.some((list) => list.value === value);
}

/** Tabs for the lists only, so the graphs and grids above stay in view while sorting. */
export function TaskManagerLists({
  environmentId,
  focus,
  processes,
  processListState,
  hasGpu,
  processesUnavailable,
  viewMode,
  onViewModeChange,
}: {
  readonly environmentId: EnvironmentId;
  /** The focused thread's lineage, picked out and listed first. */
  readonly focus: ReadonlySet<ThreadId> | null;
  /** The page's one process stream, shared with the memory pool; the page closes it on Threads. */
  readonly processes: Atom.Atom<ProcessesResult>;
  /** Held by the page, with the open tab, so sort, columns and filter survive the other tabs. */
  readonly processListState: MachineProcessListState;
  /** The machine has a GPU that can be read; per-process GPU columns are offered only then. */
  readonly hasGpu: boolean | null;
  /** Why the process list can't open, such as an unreachable machine. */
  readonly processesUnavailable: string | null;
  readonly viewMode: ProcessViewMode;
  readonly onViewModeChange: (mode: ProcessViewMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  const list = processListState.tab;
  const tabs = (
    <ToggleGroup
      aria-label={gt`List`}
      variant="segmented"
      value={[list]}
      onValueChange={(next) => {
        const value = next[0];
        if (isTaskManagerTab(value)) processListState.setTab(value);
      }}
    >
      {LISTS.map((option) => (
        <ToggleGroupItem key={option.value} value={option.value}>
          {m(option.label)}
          <TabCount tab={option.value} environmentId={environmentId} processes={processes} />
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
  if (list === "processes") {
    return (
      <MachineProcessList
        tabs={tabs}
        environmentId={environmentId}
        focus={focus}
        processes={processes}
        hasGpu={hasGpu}
        unavailable={processesUnavailable}
        state={processListState}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
      />
    );
  }
  return (
    <MachineListCard tabs={tabs}>
      {list === "threads" ? (
        <TaskManagerThreads environmentId={environmentId} focus={focus} />
      ) : (
        <TaskManagerBuckets environmentId={environmentId} processes={processes} />
      )}
    </MachineListCard>
  );
}

/** How many entries a tab holds; nothing while none, or while its stream is closed. */
function TabCount({
  tab,
  environmentId,
  processes,
}: {
  readonly tab: TaskManagerTab;
  readonly environmentId: EnvironmentId;
  readonly processes: Atom.Atom<ProcessesResult>;
}) {
  const processCount = useAtomValue(processes, selectProcessCount);
  const claimCount = useAtomValue(processes, selectClaimCount);
  const threadCount = useAtomValue(runningThreadCountAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const bucketCount = Object.keys(config?.settings.machineResources.buckets ?? {}).length;
  const count = {
    processes: processCount,
    threads: threadCount,
    buckets: bucketCount + claimCount,
  }[tab];
  return count === 0 ? null : (
    <span className="text-muted-foreground tabular-nums max-sm:hidden">{count}</span>
  );
}

const selectProcessCount = (result: ProcessesResult) => {
  const table = Option.getOrNull(AsyncResult.value(result));
  return table === null ? 0 : table.rows.length + table.truncated;
};
const selectClaimCount = (result: ProcessesResult) =>
  Option.getOrNull(AsyncResult.value(result))?.claims?.length ?? 0;
