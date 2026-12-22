import {
  computeCostMicros,
  computeProviderName,
  computeResourcesLabel,
  computeShortName,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import type {
  ComputeAdapterId,
  ComputeEligibility,
  ComputeSandboxTarget,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { isActiveGrant, parseAmount } from "./sandbox.logic";
import { DurationField, SandboxView, useDurationLabel } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

const GIB = 1024 ** 3;

/** Keeps a running sandbox for this thread alone. Nothing reaches this step but its own button. */
export function ReserveSandboxForm({
  threadRef: { environmentId, threadId },
  option: { target, operations },
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly option: ComputeEligibility;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const duration = useDurationLabel();
  const lease = useAtomCommand(computeEnvironment.lease, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [seconds, setSeconds] = useState(3600);
  const { cost } = target;
  const price = cost.kind === "metered" ? computeCostMicros(cost.hourlyMicros, seconds) : 0;
  const allowed = operations.includes("lease");
  return (
    <SandboxView
      title={gt`Reserve ${{ sandbox: computeShortName(target.name) }}`}
      description={<T>No other thread can use it until the time is up or you release it.</T>}
      error={
        error ??
        (allowed ? null : gt`This thread may not reserve that sandbox. An admin can allow it.`)
      }
      onBack={onBack}
      footer={
        <Button
          size="sm"
          disabled={pending || !allowed}
          onClick={() =>
            void send(
              lease({
                environmentId,
                input: {
                  threadId,
                  target: { targetId: target.targetId, generation: target.generation },
                  ttlSeconds: seconds,
                  maxCostMicros: price,
                },
              }),
              onBack,
            )
          }
        >
          {price === 0
            ? gt`Reserve at no extra cost`
            : gt`Reserve for ${{ price: formatMicros(price) }}`}
        </Button>
      }
    >
      <DurationField
        value={seconds}
        onChange={setSeconds}
        {...(cost.kind === "included" ? { maxSeconds: cost.maxTtlSeconds } : {})}
      />
      {cost.kind === "metered" ? (
        <Price hourlyMicros={cost.hourlyMicros} duration={duration(seconds)} total={price} />
      ) : null}
    </SandboxView>
  );
}

function Price({
  hourlyMicros,
  duration,
  total,
}: {
  readonly hourlyMicros: number;
  readonly duration: string;
  readonly total: number;
}) {
  const gt = useGT();
  return (
    <p className="tabular-nums">
      {gt`At most ${{ total: formatMicros(total) }}: ${{ hourly: formatMicros(hourlyMicros) }} an hour for ${{ duration }}`}
    </p>
  );
}

/** Starts a new sandbox at a price the server's budget names. */
export function CreateSandboxForm({
  threadRef: { environmentId, threadId },
  onBack,
  onCreated,
  onGrant,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onBack: () => void;
  readonly onCreated: (target: ComputeSandboxTarget) => void;
  readonly onGrant: (adapterId: ComputeAdapterId, product: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const duration = useDurationLabel();
  const hostName = useSandboxHostName(environmentId);
  const shell = useQuietThreadShell({ environmentId, threadId });
  // Other threads get this from the one they came from, if at all, so they are offered a grant.
  const mayCreateUnasked =
    shell !== null &&
    shell.runtimeMode === "full-access" &&
    shell.lineage.parentThreadId === null &&
    !shell.forkedFrom &&
    !shell.delegatedFrom &&
    !shell.workflowRun &&
    !shell.linkOrigin;
  const inventory = useEnvironmentQueryData(computeEnvironment.inventory(environmentId));
  const grants = useEnvironmentQueryData(
    computeEnvironment.grants({ environmentId, input: { threadId } }),
  );
  const create = useAtomCommand(computeEnvironment.create, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [picked, setPicked] = useState<string | null>(null);
  const [cpu, setCpu] = useState("2");
  const [memory, setMemory] = useState("4");
  const [disk, setDisk] = useState("20");
  const [seconds, setSeconds] = useState(3600);

  const policy = inventory?.budget?.policy;
  const options = (policy?.rates ?? []).flatMap((rate) => {
    const adapter = inventory?.adapters.find(
      ({ adapterId, enabled, capabilities }) =>
        adapterId === rate.adapterId && enabled && capabilities.includes("create"),
    );
    return adapter
      ? [
          {
            rate,
            value: `${rate.adapterId}:${rate.product}`,
            label: `${rate.product} · ${computeProviderName(adapter.provider, m)} · ${hostName(adapter.environmentId)}`,
          },
        ]
      : [];
  });
  const chosen = options.find(({ value }) => value === picked) ?? options[0];
  const cpuMillicores = parseAmount(cpu, 1000);
  const memoryBytes = parseAmount(memory, GIB);
  const diskBytes = parseAmount(disk, GIB);
  const resources =
    cpuMillicores && memoryBytes && diskBytes ? { cpuMillicores, memoryBytes, diskBytes } : null;
  const overQuota =
    resources !== null &&
    policy !== undefined &&
    (resources.cpuMillicores > policy.quota.cpuMillicores ||
      resources.memoryBytes > policy.quota.memoryBytes ||
      resources.diskBytes > policy.quota.diskBytes);
  const price = chosen ? computeCostMicros(chosen.rate.hourlyMicros, seconds) : 0;
  const allowed =
    chosen !== undefined &&
    ((mayCreateUnasked && policy?.createWithoutAsking?.includes(chosen.rate.adapterId)) ||
      (grants ?? []).some(
        (grant) =>
          isActiveGrant(grant, now) &&
          grant.scope.kind === "create" &&
          grant.scope.adapterId === chosen.rate.adapterId &&
          grant.scope.products.includes(chosen.rate.product),
      ));

  return (
    <SandboxView
      title={gt`Create a sandbox`}
      description={
        <T>It runs until the time is up. This thread does not move into it by itself.</T>
      }
      error={error}
      onBack={onBack}
      footer={
        <Button
          size="sm"
          disabled={!allowed || resources === null || overQuota || pending}
          onClick={() => {
            if (chosen === undefined || resources === null) return;
            void send(
              create({
                environmentId,
                input: {
                  threadId,
                  adapterId: chosen.rate.adapterId,
                  product: chosen.rate.product,
                  resources,
                  ttlSeconds: seconds,
                  maxCostMicros: price,
                },
              }),
              onCreated,
            );
          }}
        >
          {pending ? gt`Creating…` : gt`Create for ${{ price: formatMicros(price) }}`}
        </Button>
      }
    >
      {chosen === undefined || policy === undefined ? (
        <p>
          <T>Set a price for a kind of sandbox in Settings, Connections first.</T>
        </p>
      ) : (
        <>
          <Select
            items={options}
            value={chosen.value}
            onValueChange={(next) => {
              if (next !== null) setPicked(next);
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Kind of sandbox`}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {options.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <div className="grid grid-cols-3 gap-3">
            <Amount label="CPU" value={cpu} onChange={setCpu} />
            <Amount label={<T>Memory, GB</T>} value={memory} onChange={setMemory} />
            <Amount label={<T>Disk, GB</T>} value={disk} onChange={setDisk} />
          </div>
          {overQuota ? (
            <p role="alert" className="text-destructive">
              {gt`The budget allows up to ${{ resources: computeResourcesLabel(policy.quota, m) }}.`}
            </p>
          ) : null}
          <DurationField value={seconds} onChange={setSeconds} maxSeconds={policy.maxTtlSeconds} />
          <Price
            hourlyMicros={chosen.rate.hourlyMicros}
            duration={duration(seconds)}
            total={price}
          />
          {!allowed && grants !== null ? (
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1">
                <T>This thread may not create these sandboxes.</T>
              </span>
              <Button
                variant="outline"
                size="xs"
                onClick={() => onGrant(chosen.rate.adapterId, chosen.rate.product)}
              >
                <T>Give access…</T>
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SandboxView>
  );
}

export function Amount({
  label,
  value,
  allowZero = false,
  onChange,
}: {
  readonly label: ReactNode;
  readonly value: string;
  readonly allowZero?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      {label}
      <Input
        size="sm"
        inputMode="decimal"
        value={value}
        aria-invalid={parseAmount(value, 1_000_000, allowZero ? 0 : 1) === null || undefined}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  );
}
