import { useAtomValue } from "@effect/atom-react";
import {
  computeCostLabel,
  computeProviderName,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import { formatAge, formatGiB } from "@t3tools/client-runtime/state/machineFormat";
import type { ComputeInventory, ComputeInventoryItem, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, plural, part } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { computeAdminAtom, computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { MachineSection, MachineSectionMessage } from "../nodeResources/primitives/MachineSection";
import { Badge } from "../ui/badge";
import { SandboxName } from "./SandboxView";

/** Every sandbox this server manages, for its administrators only. Asks nothing for anyone else. */
export function SandboxInventory({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const admin = useAtomValue(computeAdminAtom(environmentId));
  return admin ? <Inventory environmentId={environmentId} /> : null;
}

function Inventory({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const query = useEnvironmentQuery(computeEnvironment.inventory(environmentId));
  const hostName = useSandboxHostName(environmentId);
  if (query.data === null)
    return query.error === null ? null : (
      <MachineSectionMessage tone="error">
        {gt`Could not read the sandboxes: ${{ reason: query.error }}`}
      </MachineSectionMessage>
    );
  return <SandboxInventoryRows inventory={query.data} hostName={hostName} />;
}

/** One section a host, apart from the host's own totals, which already hold what guests use. */
function SandboxInventoryRows({
  inventory,
  hostName,
}: {
  readonly inventory: ComputeInventory;
  readonly hostName: (environmentId: EnvironmentId) => string;
}) {
  const gt = useGT();
  const items = inventory.items.filter(
    ({ target, holds, activeJobs }) =>
      target.status !== "deleted" &&
      (target.status !== "stopped" || holds.length > 0 || activeJobs > 0),
  );
  const hosts = [...new Set(items.map(({ target }) => target.environmentId))];
  const { budget } = inventory;
  return hosts.map((host, index) => (
    <MachineSection
      key={host}
      title={gt`Sandboxes on ${{ machine: hostName(host) }}`}
      {...(budget && index === 0
        ? {
            detail: gt`${{ spent: formatMicros(budget.committedMicros + budget.reservedMicros) }} of ${{ cap: formatMicros(budget.policy.capMicros) }} spent or reserved`,
          }
        : {})}
    >
      <ul className="flex flex-col gap-3 text-xs">
        {items
          .filter(({ target }) => target.environmentId === host)
          .map((item) => (
            <SandboxRow
              key={item.target.targetId}
              item={item}
              emptying={inventory.adapters.some(
                ({ adapterId, draining }) => draining && adapterId === item.target.adapterId,
              )}
              nowMs={inventory.observedAtMs}
            />
          ))}
      </ul>
    </MachineSection>
  ));
}

function SandboxRow({
  item: { target, stale, activeJobs, distinctThreads, holds },
  emptying,
  nowMs,
}: {
  readonly item: ComputeInventoryItem;
  readonly emptying: boolean;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const { sample } = target;
  const usage = sample && {
    cpu: ((sample.total.cpuMillicores - sample.available.cpuMillicores) / 1000).toFixed(1),
    cpuTotal: (sample.total.cpuMillicores / 1000).toFixed(1),
    memory: formatGiB(sample.total.memoryBytes - sample.available.memoryBytes),
    memoryTotal: formatGiB(sample.total.memoryBytes),
    disk: formatGiB(sample.total.diskBytes - sample.available.diskBytes),
    diskTotal: formatGiB(sample.total.diskBytes),
  };
  return (
    <li className="flex min-w-0 flex-col gap-1">
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="flex min-w-0 font-medium">
          <SandboxName name={target.name} />
        </span>
        <span className="text-muted-foreground">{computeProviderName(target.provider, m)}</span>
        {target.status === "running" ? null : (
          <Badge variant="warning" size="sm">
            <SandboxTargetStatus status={target.status} />
          </Badge>
        )}
        {stale && target.status === "running" ? (
          <Badge variant="warning" size="sm">
            <T context="a sandbox that stopped sending measurements">Not reporting</T>
          </Badge>
        ) : null}
        {target.status === "running" && !stale && activeJobs === 0 && distinctThreads === 0 ? (
          <Badge variant="secondary" size="sm">
            <T context="a sandbox nothing runs in">Idle</T>
          </Badge>
        ) : null}
        {emptying ? (
          <Badge variant="info" size="sm">
            <T context="a sandbox whose provider takes nothing new and stops the quiet ones">
              Emptying
            </T>
          </Badge>
        ) : null}
        <span className="ms-auto text-muted-foreground tabular-nums">
          {computeCostLabel(target.cost, m)}
        </span>
      </span>
      <span className="flex flex-wrap gap-x-3 text-muted-foreground tabular-nums">
        {usage ? (
          <>
            <span>{gt`CPU ${{ used: usage.cpu }} of ${{ total: usage.cpuTotal }}`}</span>
            <span>{gt`Memory ${{ used: usage.memory }} of ${{ total: usage.memoryTotal }} GB`}</span>
            <span>{gt`Disk ${{ used: usage.disk }} of ${{ total: usage.diskTotal }} GB`}</span>
          </>
        ) : null}
        <span>
          {gt`${plural(
            { count: distinctThreads },
            {
              one: part`${{ count: distinctThreads }} thread`,
              other: part`${{ count: distinctThreads }} threads`,
            },
          )}`}
        </span>
        <span>
          {gt`${plural(
            { count: activeJobs },
            {
              one: part`${{ count: activeJobs }} running job`,
              other: part`${{ count: activeJobs }} running jobs`,
            },
          )}`}
        </span>
        <span>
          {target.lastPingAtMs === null
            ? gt`Never reported`
            : gt`Reported ${{ age: formatAge(Math.max(0, nowMs - target.lastPingAtMs)) }} ago`}
        </span>
      </span>
      {holds.map((hold) => {
        const until = formatDateTimeTimestamp(new Date(hold.expiresAtMs).toISOString(), format);
        const price = formatMicros(hold.reservedMicros);
        return (
          <span key={hold.holdId} className="text-muted-foreground tabular-nums">
            {hold.kind === "exclusive"
              ? hold.reservedMicros > 0
                ? gt`Reserved by one thread until ${{ until }}, up to ${{ price }}`
                : gt`Reserved by one thread until ${{ until }}`
              : gt`Shared use until ${{ until }}, up to ${{ price }}`}
          </span>
        );
      })}
    </li>
  );
}

export function SandboxTargetStatus({
  status,
}: {
  readonly status: Exclude<ComputeInventoryItem["target"]["status"], "running">;
}) {
  switch (status) {
    case "starting":
      return <T context="sandbox status">Starting</T>;
    case "stopping":
      return <T context="sandbox status">Stopping</T>;
    case "stopped":
      return <T context="sandbox status">Stopped</T>;
    case "failed":
      return <T context="sandbox status">Failed</T>;
    case "deleted":
      return <T context="sandbox status">Deleted</T>;
    case "unknown":
      return <T context="sandbox status">Unknown</T>;
  }
}
