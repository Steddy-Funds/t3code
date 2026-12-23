import {
  computeCostLabel,
  computeCostMicros,
  computeFailureCopy,
  computeOutcomeUnknown,
  computeProviderName,
  computeShortName,
  formatHourly,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import {
  computeDurationLabel,
  computePriceLabel,
  computeReservation,
  computeReserveLabel,
  UNTIL_STOP,
} from "@t3tools/client-runtime/state/compute-choice";
import { takesNew } from "@t3tools/client-runtime/state/compute-start";
import {
  computeAmount,
  computeAmountReading,
} from "@t3tools/client-runtime/state/compute-providers";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  isRuntimeModeAbove,
  type ComputeAdapterId,
  type ComputeEligibility,
  type ComputeSandboxTarget,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useClientSettings } from "~/hooks/useSettings";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { computeAdminAtom, computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { isActiveGrant } from "./sandbox.logic";
import { DurationField, SandboxView } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

const GIB = 1024 ** 3;

/** Keeps a running sandbox for this thread alone. Nothing reaches this step but its own button. */
export function ReserveSandboxForm({
  threadRef: { environmentId, threadId },
  option,
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly option: ComputeEligibility;
  readonly onBack: () => void;
}) {
  const { target } = option;
  const gt = useGT();
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const inventory = useEnvironmentQueryData(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const lease = useAtomCommand(computeEnvironment.lease, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const now = toServerClock(environmentId, useNowSecond());
  const [picked, setPicked] = useState(3600);
  // Only the same time asks about an attempt whose answer was lost, instead of reserving again.
  const [sent, setSent] = useState<number | null>(null);
  const { cost, expiresAtMs } = target;
  const { durations, choice, seconds, price, problem, input } = computeReservation(
    option,
    inventory?.budget ?? undefined,
    picked,
    sent,
    now,
    m,
  );
  return (
    <SandboxView
      title={gt`Reserve ${{ sandbox: computeShortName(target.name) }}`}
      description={<T>No other thread can use it until the time is up or you release it.</T>}
      error={error ?? problem}
      onBack={onBack}
      footer={
        <Button
          size="sm"
          disabled={pending || input === null}
          onClick={() => {
            if (input === null) return;
            const request = lease({ environmentId, input: { threadId, ...input } });
            setSent(seconds);
            void request.then((result) => {
              if (result._tag === "Success" || !computeOutcomeUnknown(result.cause)) setSent(null);
            });
            void send(request, onBack);
          }}
        >
          {computeReserveLabel(price, m)}
        </Button>
      }
    >
      {choice === undefined ? null : (
        <DurationField
          value={choice}
          onChange={(next) => {
            setPicked(next);
            setSent(null);
          }}
          durations={durations}
        />
      )}
      {cost.kind !== "metered" || choice === undefined ? null : cost.paidBy ? (
        <p className="wrap-anywhere">{computeCostLabel(cost, m)}</p>
      ) : choice === UNTIL_STOP && expiresAtMs !== null ? (
        <p className="tabular-nums">
          {computePriceLabel(
            cost.hourlyMicros,
            price,
            { until: formatDateTimeTimestamp(new Date(expiresAtMs).toISOString(), format) },
            m,
          )}
        </p>
      ) : (
        <Price
          hourlyMicros={cost.hourlyMicros}
          duration={computeDurationLabel(seconds, m)}
          total={price}
        />
      )}
    </SandboxView>
  );
}

function Price({
  hourlyMicros,
  duration,
  total,
  startMicros = 0,
}: {
  readonly hourlyMicros: number;
  readonly duration: string;
  readonly total: number;
  /** The most its start may cost, once the plan has none left. */
  readonly startMicros?: number;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <p className="tabular-nums">
      {startMicros > 0
        ? gt`At most ${{ total: formatMicros(total) }}: ${{ hourly: formatHourly(hourlyMicros) }} an hour for ${{ duration }}, and up to ${{ start: formatMicros(startMicros) }} to start it if the plan has no starts left`
        : computePriceLabel(hourlyMicros, total, { duration }, m)}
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
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const hostName = useSandboxHostName(environmentId);
  const shell = useQuietThreadShell({ environmentId, threadId });
  // Other threads get this from the one they came from, if at all, so they are offered a grant.
  const mayCreateUnasked =
    shell !== null &&
    !isRuntimeModeAbove("auto", shell.runtimeMode) &&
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
  const [disk, setDisk] = useState("10");
  const [seconds, setSeconds] = useState(3600);

  const policy = inventory?.budget?.policy;
  const options = (policy?.rates ?? []).flatMap((rate) => {
    const adapter = inventory?.adapters.find(
      (candidate) => candidate.adapterId === rate.adapterId && takesNew(candidate),
    );
    return adapter
      ? [
          {
            rate,
            value: `${rate.adapterId}:${rate.product}`,
            label: `${rate.product} · ${computeProviderName(adapter.provider, m, adapter.name)} · ${hostName(adapter.environmentId)}`,
          },
        ]
      : [];
  });
  const chosen = options.find(({ value }) => value === picked) ?? options[0];
  const cpuMillicores = computeAmount(cpu, locale, 1000);
  const memoryBytes = computeAmount(memory, locale, GIB);
  const diskBytes = computeAmount(disk, locale, GIB);
  const resources =
    cpuMillicores && memoryBytes && diskBytes ? { cpuMillicores, memoryBytes, diskBytes } : null;
  const inUse = inventory?.inUse;
  const overQuota =
    resources !== null &&
    policy !== undefined &&
    inUse !== undefined &&
    (inUse.cpuMillicores + resources.cpuMillicores > policy.quota.cpuMillicores ||
      inUse.memoryBytes + resources.memoryBytes > policy.quota.memoryBytes ||
      inUse.diskBytes + resources.diskBytes > policy.quota.diskBytes)
      ? { asked: resources, inUse, limit: policy.quota, sandboxes: 0 }
      : undefined;
  const startMicros =
    inventory?.budget?.providers?.find(({ adapterId }) => adapterId === chosen?.rate.adapterId)
      ?.extraStarts?.maxMicros ?? 0;
  const price = chosen ? computeCostMicros(chosen.rate.hourlyMicros, seconds) + startMicros : 0;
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
          disabled={!allowed || resources === null || overQuota !== undefined || pending}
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
                  maxCostMicros: price - startMicros,
                  ...(startMicros > 0 && { maxStartMicros: startMicros }),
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
          <T>Turn on a size for a provider in Settings → Compute first.</T>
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
              {computeFailureCopy(
                { code: "budget_exceeded", reason: "quota", quota: overQuota },
                m,
              )}
            </p>
          ) : null}
          <DurationField value={seconds} onChange={setSeconds} maxSeconds={policy.maxTtlSeconds} />
          <Price
            hourlyMicros={chosen.rate.hourlyMicros}
            duration={computeDurationLabel(seconds, m)}
            total={price}
            startMicros={startMicros}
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

function Amount({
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const reading = computeAmountReading(value, locale, m);
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      {label}
      <Input
        size="sm"
        inputMode="decimal"
        value={value}
        aria-invalid={
          computeAmount(value, locale, 1_000_000, allowZero ? 0 : 1) === null || undefined
        }
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {reading ? (
        <span role="status" className="text-xs text-muted-foreground">
          {reading}
        </span>
      ) : null}
    </label>
  );
}
