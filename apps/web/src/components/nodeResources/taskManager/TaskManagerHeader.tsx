import { part, plural, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { formatGiB } from "@t3tools/client-runtime/state/machineFormat";
import type { EnvironmentId, MachineStatusSnapshot } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import type { Atom } from "effect/reactivity";
import { SettingsIcon, TerminalIcon } from "lucide-react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Button } from "~/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useEnvironmentMachines } from "~/state/environments";
import { machineIndicator } from "~/state/machineResources";
import { serverEnvironment } from "~/state/server";

import { MachineVerdictLine } from "../MachineVerdictLine";
import { OS_LABELS } from "../osLabels";
import {
  TASK_MANAGER_RANGES,
  TASK_MANAGER_TICKS,
  type TaskManagerRange,
  type TaskManagerTick,
} from "../taskManagerPreferences";
import { type SnapshotResult, useSnapshotValue } from "./snapshotValue";

const tickLabel = (tick: TaskManagerTick) => `${tick / 1000} s`;
const rangeLabel = (range: TaskManagerRange) =>
  range >= 3_600_000 ? `${range / 3_600_000} h` : `${range / 60_000} min`;

/** Identity, verdict (nothing while ok), range and tick pickers, Open terminal and the settings gear. */
export function TaskManagerHeader({
  environmentId,
  label,
  source,
  tick,
  onTickChange,
  range,
  onRangeChange,
  onOpenTerminal,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Names the machine's size beside its label; omitted, only the label shows. */
  readonly source?: Atom.Atom<SnapshotResult>;
  readonly tick: TaskManagerTick;
  readonly onTickChange: (tick: TaskManagerTick) => void;
  /** How far back the graphs reach. */
  readonly range: TaskManagerRange;
  readonly onRangeChange: (range: TaskManagerRange) => void;
  /** Omitted while the terminal can't open here; the button is hidden. */
  readonly onOpenTerminal?: () => void;
}) {
  const gt = useGT();

  const view = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const kind = useEnvironmentMachines().get(environmentId) ?? "server";
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <EnvironmentMachineIcon
          kind={kind}
          environmentId={environmentId}
          className="size-4.5 shrink-0"
        />
        <h2 dir="auto" className="truncate text-base font-semibold">
          {label}
        </h2>
        {source ? <MachineSpecs environmentId={environmentId} source={source} /> : null}
      </div>
      <MachineVerdictLine view={view} className="min-w-0 text-xs" />
      <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        <ToggleGroup
          aria-label={gt`History`}
          variant="segmented"
          value={[String(range)]}
          onValueChange={(next) => {
            const picked = TASK_MANAGER_RANGES.find((value) => String(value) === next[0]);
            if (picked !== undefined) onRangeChange(picked);
          }}
        >
          {TASK_MANAGER_RANGES.map((value) => (
            <ToggleGroupItem key={value} value={String(value)}>
              {rangeLabel(value)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <span className="text-xs text-muted-foreground" aria-hidden>
          {gt`Tick`}
        </span>
        <ToggleGroup
          aria-label={gt`Tick`}
          variant="segmented"
          value={[String(tick)]}
          onValueChange={(next) => {
            const picked = TASK_MANAGER_TICKS.find((value) => String(value) === next[0]);
            if (picked !== undefined) onTickChange(picked);
          }}
        >
          {TASK_MANAGER_TICKS.map((value) => (
            <ToggleGroupItem key={value} value={String(value)}>
              {tickLabel(value)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {onOpenTerminal ? (
          <Button
            variant="outline"
            size="xs"
            aria-label={gt`Open terminal`}
            onClick={onOpenTerminal}
          >
            <TerminalIcon />
            {gt`Terminal`}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="icon-xs"
          aria-label={gt`Machine settings`}
          render={<Link to="/settings/connections" />}
        >
          <SettingsIcon />
        </Button>
      </div>
    </header>
  );
}

const selectCores = (snapshot: MachineStatusSnapshot | null) => snapshot?.totals?.cpuCount ?? null;
const selectMemory = (snapshot: MachineStatusSnapshot | null) =>
  snapshot?.totals ? formatGiB(snapshot.totals.memoryTotalBytes) : null;
const selectGpus = (snapshot: MachineStatusSnapshot | null) => {
  const counts = new Map<string, number>();
  for (const { name } of snapshot?.sample?.gpus ?? [])
    counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ");
};

/** "Linux · 32 cores · 128.0 GiB · RTX 4090"; renders again only when the hardware changes. */
function MachineSpecs({
  environmentId,
  source,
}: {
  readonly environmentId: EnvironmentId;
  readonly source: Atom.Atom<SnapshotResult>;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const cores = useSnapshotValue(source, selectCores);
  const memory = useSnapshotValue(source, selectMemory);
  const gpus = useSnapshotValue(source, selectGpus);
  const specs = [
    config ? OS_LABELS[config.environment.platform.os] : null,
    cores === null
      ? null
      : gt`${plural({ cores }, { one: part`${{ cores }} core`, other: part`${{ cores }} cores` })}`,
    memory === null ? null : `${memory} GiB`,
    gpus === "" ? null : gpus,
  ].filter((spec) => spec !== null);
  if (specs.length === 0) return null;
  return (
    <span className="min-w-0 truncate text-xs text-muted-foreground">{specs.join(" · ")}</span>
  );
}
