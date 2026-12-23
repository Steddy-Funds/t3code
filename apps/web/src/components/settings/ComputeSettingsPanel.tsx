import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  computeDurationLabel,
  SANDBOX_DURATIONS,
} from "@t3tools/client-runtime/state/compute-choice";
import {
  COMPUTE_MICROS,
  COMPUTE_STRATEGY_LABELS,
  computeAmount,
  computeAmountText,
  computeClosesBrowser,
  computeCapUsedUp,
  computeQuotaUsedUp,
  computeCreatesUnasked,
  computeLimitChange,
  computeLimitsEnded,
  computeMonthStart,
  computeOwnLimits,
  computePeriodStart,
  computeSpentLabel,
  computeStartsInSandbox,
  computeStrategies,
  computeTurnOn,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeGiB } from "@t3tools/client-runtime/state/compute";
import type {
  ComputeBudget,
  ComputeBudgetPolicy,
  ComputeProviders,
  ComputeSetBudgetInput,
  EnvironmentId,
} from "@t3tools/contracts";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useComputeProvidersSupported } from "~/state/compute";
import { useComputeProviderRequests, useComputeProviders } from "~/state/computeProviders";
import { endOfDayMs, lastDayOf } from "../compute/sandbox.logic";
import { formatLastDay } from "~/timestampFormat";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { AddComputeProviderDialog } from "./AddComputeProviderDialog";
import {
  ComputeAmountInput,
  ComputeError,
  ComputePeriodSelect,
  ComputeProviderIcon,
} from "./ComputeProviderFields";
import { ComputeProviderRow } from "./ComputeProviderRow";
import { DockerSetupNotes, DockerSetupProgress } from "./DockerSetup";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const GIB = 1024 ** 3;

/** Where threads on one machine get their sandboxes, and what those may use together. */
export function ComputeSettingsPanel({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}) {
  const supported = useComputeProvidersSupported(environmentId);
  const { data: compute, error, refresh } = useComputeProviders(supported ? environmentId : null);
  const budget = compute?.setup?.budget;
  const limits = compute && computeOwnLimits(compute);
  if (!supported) return <NotSupported machine={machine} />;
  return (
    <SettingsPageContainer className="gap-8">
      {compute === null ? (
        <NotLoaded error={error} onRetry={refresh} />
      ) : (
        <>
          {compute.setup ? null : <NotAnAdministrator machine={machine} />}
          {budget && compute.providers.length > 0 ? (
            <NewThreads environmentId={environmentId} compute={compute} policy={budget.policy} />
          ) : null}
          <Providers
            environmentId={environmentId}
            machine={machine}
            compute={compute}
            onCheckAgain={refresh}
          />
          {limits && compute.setup ? (
            <Limits
              environmentId={environmentId}
              machine={machine}
              budget={limits}
              inUse={compute.setup.inUse}
            />
          ) : null}
          {compute.setup?.links?.length ? (
            <UsedBy
              environmentId={environmentId}
              links={compute.setup.links}
              ready={limits !== null}
            />
          ) : null}
        </>
      )}
    </SettingsPageContainer>
  );
}

function NotSupported({ machine }: { readonly machine: string }) {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection title={<T>Providers</T>}>
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>{gt`Update T3 Code on ${{ machine }} to use sandboxes`}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function NotLoaded({
  error,
  onRetry,
}: {
  readonly error: string | null;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={<T>Providers</T>}>
      {error === null ? (
        <div role="status" aria-label={gt`Loading providers`} className="grid gap-4 p-4">
          <Skeleton className="h-5" />
          <Skeleton className="h-5" />
          <Skeleton className="h-5" />
        </div>
      ) : (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyTitle>
              <T>Couldn't load compute settings</T>
            </EmptyTitle>
            <EmptyDescription>{error}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={onRetry}>
              <T>Try again</T>
            </Button>
          </EmptyContent>
        </Empty>
      )}
    </SettingsSection>
  );
}

/** Saves the limits with something changed. */
function useLimitChange(environmentId: EnvironmentId, policy: ComputeBudgetPolicy) {
  const { setBudget } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useSandboxRequest();
  return {
    pending,
    error,
    save: (
      change: Partial<ComputeBudgetPolicy>,
      month: Pick<ComputeSetBudgetInput, "monthlyFromMs"> = {},
    ) => {
      if (!pending) void send(setBudget({ ...computeLimitChange(policy, change), ...month }));
    },
  };
}

function NotAnAdministrator({ machine }: { readonly machine: string }) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1 px-3 text-sm sm:px-4">
      <p className="font-medium">{gt`Only an administrator of ${{ machine }} can change this.`}</p>
      <p className="text-muted-foreground">
        {gt`Use the desktop app on ${{ machine }}, or stop T3 Code there, run ${{ command: "t3 serve" }} in a terminal, and open the pairing link it prints.`}
      </p>
    </div>
  );
}

function NewThreads({
  environmentId,
  compute,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
  readonly policy: ComputeBudgetPolicy;
}) {
  const gt = useGT();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const covered = computeCreatesUnasked(compute);
  const control = (
    <Switch
      aria-label={gt`Start new threads in a sandbox`}
      checked={computeStartsInSandbox(compute)}
      disabled={!covered || pending}
      onCheckedChange={(startInSandbox) => save({ startInSandbox })}
    />
  );
  return (
    <SettingsSection title={<T>New threads</T>}>
      <SettingsRow
        title={gt`Start new threads in a sandbox`}
        status={error ? <ComputeError>{error}</ComputeError> : null}
        control={
          covered ? (
            control
          ) : (
            <SharedTooltipTrigger
              render={<span className="inline-flex">{control}</span>}
              label={gt`Turn on Create without asking for a provider first.`}
            />
          )
        }
      />
    </SettingsSection>
  );
}

function Providers({
  environmentId,
  machine,
  compute,
  onCheckAgain,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
  readonly onCheckAgain: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchable = useSearchableSetting()("sandboxes");
  const { orderProviders, saveProvider, setUpProvider } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useSandboxRequest();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const { setup } = compute;
  const [arranged, setArranged] = useState<Pick<ComputeProviders, "providers" | "strategy"> | null>(
    null,
  );
  const { providers, strategy } = arranged ?? compute;
  const several = setup !== undefined && providers.length > 1;
  const strategies = computeStrategies(setup).map((value) => ({
    value,
    label: m(COMPUTE_STRATEGY_LABELS[value]),
  }));
  const arrange = (entries: typeof providers, next = strategy) => {
    setArranged({ providers: entries, strategy: next });
    void send(
      orderProviders({ adapterIds: entries.map(({ adapterId }) => adapterId), strategy: next }),
    ).then(() => setArranged(null));
  };
  const docker = setup?.kinds.find(({ provider }) => provider === "sbx");
  const installed = docker !== undefined && docker.problem === undefined;
  const dockerSetup = setup?.docker;
  const inProgress = dockerSetup?.state ?? null;
  const offered = inProgress === null && (installed || Boolean(dockerSetup?.installer));
  const startsInSandbox = setup?.budget?.policy.startInSandbox !== false;
  return (
    <SettingsSection
      id={searchable.id}
      title={<T>Providers</T>}
      headerAction={
        <div className="flex flex-wrap items-center gap-2">
          {several ? (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <T context="which of several providers gets the next sandbox">Use</T>
              <Select
                items={strategies}
                value={strategy}
                onValueChange={(next) => {
                  if (next !== null) arrange(providers, next);
                }}
              >
                <SelectTrigger size="sm" className="w-44" aria-label={gt`Which provider to use`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {strategies.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
          ) : null}
          {setup && providers.length > 0 ? (
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <PlusIcon />
              <T>Add provider</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {dockerSetup && inProgress ? (
        <DockerSetupProgress
          environmentId={environmentId}
          machine={machine}
          installer={dockerSetup.installer}
          state={inProgress}
        />
      ) : null}
      {providers.length === 0 ? (
        <Empty size="compact">
          <EmptyMedia variant="icon">
            <ComputeProviderIcon provider="sbx" />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No compute yet</T>
            </EmptyTitle>
            <EmptyDescription>
              {gt`Threads run on ${{ machine }}.`}
              {installed ? (
                <> {gt`Docker Sandboxes is installed.`}</>
              ) : dockerSetup?.installer === null ? (
                <>
                  {" "}
                  {gt`Docker Sandboxes needs Ubuntu 24.04 or later, macOS 14 or later on Apple silicon, or Windows 11 on an Intel or AMD processor.`}
                </>
              ) : null}
            </EmptyDescription>
          </EmptyHeader>
          {setup && offered ? (
            <EmptyContent>
              <div className="text-muted-foreground text-xs">
                {dockerSetup ? (
                  <DockerSetupNotes
                    machine={machine}
                    installer={dockerSetup.installer}
                    installed={installed}
                    startsInSandbox={startsInSandbox}
                  />
                ) : (
                  <>
                    {computeClosesBrowser(machine, m)}
                    {startsInSandbox ? (
                      <> {gt`Once it is on, new threads start in a sandbox.`}</>
                    ) : null}
                  </>
                )}
              </div>
            </EmptyContent>
          ) : null}
          {setup ? (
            <EmptyContent className="flex-row flex-wrap justify-center">
              {docker && offered ? (
                <Button
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    const save = computeTurnOn(docker, compute, Date.now(), m);
                    if (save) void send((dockerSetup ? setUpProvider : saveProvider)(save));
                  }}
                >
                  {pending ? (
                    <T>Turning on…</T>
                  ) : installed ? (
                    <T>Turn on</T>
                  ) : (
                    <T>Install and turn on</T>
                  )}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={offered ? "outline" : "default"}
                onClick={() => setAdding(true)}
              >
                <PlusIcon />
                <T>Add provider</T>
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          onDragEnd={({ active, over }) => {
            const from = providers.findIndex(({ adapterId }) => adapterId === active.id);
            const to = providers.findIndex(({ adapterId }) => adapterId === over?.id);
            if (from !== -1 && to !== -1 && from !== to)
              arrange(arrayMove([...providers], from, to));
          }}
        >
          <SortableContext
            items={providers.map(({ adapterId }) => adapterId)}
            strategy={verticalListSortingStrategy}
          >
            <div>
              {providers.map((entry) => (
                <ComputeProviderRow
                  key={entry.adapterId}
                  environmentId={environmentId}
                  machine={machine}
                  compute={compute}
                  entry={entry}
                  sortable={several && strategy === "order"}
                  open={open === entry.adapterId}
                  onOpenChange={(next) => setOpen(next ? entry.adapterId : null)}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      )}
      {error ? (
        <div className="px-4 py-2">
          <ComputeError>{error}</ComputeError>
        </div>
      ) : null}
      {adding && setup ? (
        <AddComputeProviderDialog
          environmentId={environmentId}
          machine={machine}
          compute={compute}
          setup={setup}
          onCheckAgain={onCheckAgain}
          onClose={() => setAdding(false)}
        />
      ) : null}
    </SettingsSection>
  );
}

function Limits({
  environmentId,
  machine,
  budget,
  inUse,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly budget: ComputeBudget;
  readonly inUse: NonNullable<ComputeProviders["setup"]>["inUse"];
}) {
  const gt = useGT();
  const { policy } = budget;
  return (
    <SettingsSection title={gt`Limits for everything on ${{ machine }}`}>
      <QuotaRow
        key={JSON.stringify(policy.quota)}
        environmentId={environmentId}
        policy={policy}
        status={
          computeQuotaUsedUp(policy.quota, inUse) ? (
            <span className="text-warning-foreground">
              {gt`${{ cpu: inUse.cpuMillicores / 1000 }} CPU · ${{ memory: computeGiB(inUse.memoryBytes) }} GB in use. No room for another sandbox.`}
            </span>
          ) : (
            gt`${{ cpu: inUse.cpuMillicores / 1000 }} CPU · ${{ memory: computeGiB(inUse.memoryBytes) }} GB in use`
          )
        }
      />
      <SpendRow
        key={`${policy.capMicros}:${policy.endsAtMs}:${budget.monthlyFromMs}`}
        environmentId={environmentId}
        budget={budget}
      />
      <LongestRunRow environmentId={environmentId} policy={policy} />
    </SettingsSection>
  );
}

/** The linked machines whose threads get sandboxes here, and those that asked to. */
function UsedBy({
  environmentId,
  links,
  ready,
}: {
  readonly environmentId: EnvironmentId;
  readonly links: NonNullable<NonNullable<ComputeProviders["setup"]>["links"]>;
  readonly ready: boolean;
}) {
  const gt = useGT();
  const { allowLink } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useSandboxRequest();
  const [asked, setAsked] = useState<string | null>(null);
  return (
    <SettingsSection
      title={<T>Used by</T>}
      description={gt`Linked machines you turn on get sandboxes from the providers here that have Create without asking on. The threads they start here get one too, instead of working in the project’s folder. What they use counts under the limits above.`}
    >
      {links.map(({ link, name, allowed, running }) => {
        const control = (
          <Switch
            aria-label={name}
            checked={allowed}
            disabled={pending || !ready}
            onCheckedChange={(next) => {
              setAsked(link);
              void send(allowLink({ link, allowed: next }));
            }}
          />
        );
        return (
          <SettingsRow
            key={link}
            title={name}
            status={
              error && asked === link ? (
                <ComputeError>{error}</ComputeError>
              ) : running > 0 ? (
                gt`${{ count: running }} running`
              ) : allowed ? null : (
                gt`Not allowed`
              )
            }
            control={
              ready ? (
                control
              ) : (
                <SharedTooltipTrigger
                  render={<span className="inline-flex">{control}</span>}
                  label={gt`Add a provider first.`}
                />
              )
            }
          />
        );
      })}
    </SettingsSection>
  );
}

function SaveButton({ next, pending }: { readonly next: boolean; readonly pending: boolean }) {
  return (
    <Button type="submit" size="xs" disabled={!next || pending}>
      <T context="button, save a changed limit">Save</T>
    </Button>
  );
}

/** A number and its unit stay on one line. */
const AMOUNT = "inline-flex items-center gap-2 whitespace-nowrap";

function QuotaRow({
  environmentId,
  policy,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly policy: ComputeBudgetPolicy;
  readonly status: ReactNode;
}) {
  const gt = useGT();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const locale = useFormattingLocale();
  const { quota } = policy;
  const saved = {
    cpu: computeAmountText(quota.cpuMillicores / 1000, locale),
    memory: computeAmountText(quota.memoryBytes / GIB, locale),
    disk: computeAmountText(quota.diskBytes / GIB, locale),
  };
  const [draft, setDraft] = useState(saved);
  const cpuMillicores = computeAmount(draft.cpu, locale, 1000);
  const memoryBytes = computeAmount(draft.memory, locale, GIB);
  const diskBytes = computeAmount(draft.disk, locale, GIB);
  const next =
    cpuMillicores !== null && memoryBytes !== null && diskBytes !== null
      ? { cpuMillicores, memoryBytes, diskBytes }
      : null;
  const changed =
    draft.cpu !== saved.cpu || draft.memory !== saved.memory || draft.disk !== saved.disk;
  const reason = gt`Type a number above 0`;
  return (
    <SettingsRow
      title={gt`In use together`}
      status={error ? <ComputeError>{error}</ComputeError> : status}
      control={
        <form
          className="flex flex-wrap items-center gap-2 text-sm @min-[32rem]/settings-row:justify-end"
          onSubmit={(event) => {
            event.preventDefault();
            if (next) save({ quota: next });
          }}
        >
          <span className={AMOUNT}>
            <ComputeAmountInput
              label="CPU"
              value={draft.cpu}
              invalid={cpuMillicores === null}
              reason={reason}
              onChange={(cpu) => setDraft((current) => ({ ...current, cpu }))}
            />
            CPU
          </span>
          <span className={AMOUNT}>
            <ComputeAmountInput
              label={gt`Memory, GB`}
              value={draft.memory}
              invalid={memoryBytes === null}
              reason={reason}
              onChange={(memory) => setDraft((current) => ({ ...current, memory }))}
            />
            <T>GB memory</T>
          </span>
          <span className={AMOUNT}>
            <ComputeAmountInput
              label={gt`Disk, GB`}
              value={draft.disk}
              invalid={diskBytes === null}
              reason={reason}
              onChange={(disk) => setDraft((current) => ({ ...current, disk }))}
            />
            <T>GB disk</T>
          </span>
          {changed ? <SaveButton next={next !== null} pending={pending} /> : null}
        </form>
      }
    />
  );
}

function SpendRow({
  environmentId,
  budget,
}: {
  readonly environmentId: EnvironmentId;
  readonly budget: ComputeBudget;
}) {
  const { policy, monthlyFromMs } = budget;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const saved = {
    cap: computeAmountText(policy.capMicros / COMPUTE_MICROS, locale),
    lastDay: lastDayOf(policy.endsAtMs),
    monthly: monthlyFromMs !== undefined,
  };
  const [draft, setDraft] = useState(saved);
  const capMicros = computeAmount(draft.cap, locale, COMPUTE_MICROS, 0);
  const endsAtMs = endOfDayMs(draft.lastDay);
  const dayInvalid = endsAtMs === null || endsAtMs <= now;
  const usedUp = computeCapUsedUp(
    policy.capMicros - budget.committedMicros - budget.reservedMicros,
    policy.rates,
    policy.maxTtlSeconds,
  );
  const changed =
    draft.cap !== saved.cap ||
    draft.monthly !== saved.monthly ||
    (!draft.monthly && draft.lastDay !== saved.lastDay);
  const submit = () => {
    if (capMicros === null) return;
    if (draft.monthly)
      save({ capMicros }, saved.monthly ? {} : { monthlyFromMs: computeMonthStart(budget, now) });
    else if (endsAtMs !== null && !dayInvalid)
      save(
        { capMicros, endsAtMs, startsAtMs: computePeriodStart(policy, now) },
        saved.monthly ? { monthlyFromMs: null } : {},
      );
  };
  return (
    <SettingsRow
      title={gt`Spend at most`}
      status={
        error ? (
          <ComputeError>{error}</ComputeError>
        ) : computeLimitsEnded(budget, now) ? (
          <ComputeError>
            {gt`Ended ${{ day: formatLastDay(policy.endsAtMs) }}. No new sandboxes.`}
          </ComputeError>
        ) : usedUp ? (
          <span className="flex flex-col text-warning-foreground">
            <span>{computeSpentLabel(budget, formatLastDay, m)}</span>
            <span>{gt`Too little is left for another paid sandbox.`}</span>
          </span>
        ) : (
          computeSpentLabel(budget, formatLastDay, m)
        )
      }
      control={
        <form
          className="flex flex-wrap items-center gap-2 text-sm @min-[32rem]/settings-row:justify-end"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          $
          <ComputeAmountInput
            label={gt`Spend at most, in dollars`}
            value={draft.cap}
            invalid={capMicros === null}
            reason={gt`Type an amount`}
            onChange={(cap) => setDraft((current) => ({ ...current, cap }))}
          />
          <ComputePeriodSelect
            once={gt({ context: "between an amount and a date" })`until`}
            monthly={draft.monthly}
            onChange={(monthly) => setDraft((current) => ({ ...current, monthly }))}
          />
          {draft.monthly ? null : (
            <Input
              type="date"
              className="w-36"
              size="sm"
              nativeInput
              aria-label={gt`Last day`}
              aria-invalid={dayInvalid || undefined}
              title={dayInvalid ? gt`Pick today or a later day` : undefined}
              value={draft.lastDay}
              onChange={(event) => {
                const lastDay = event.currentTarget.value;
                setDraft((current) => ({ ...current, lastDay }));
              }}
            />
          )}
          {changed ? (
            <SaveButton
              next={capMicros !== null && (draft.monthly || !dayInvalid)}
              pending={pending}
            />
          ) : null}
        </form>
      }
    />
  );
}

function LongestRunRow({
  environmentId,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly policy: ComputeBudgetPolicy;
}) {
  const gt = useGT();
  const m = useMessages();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const items = [...new Set([...SANDBOX_DURATIONS, policy.maxTtlSeconds])]
    .sort((a, b) => a - b)
    .map((value) => ({ value, label: computeDurationLabel(value, m) }));
  return (
    <SettingsRow
      title={gt`Longest run`}
      status={error ? <ComputeError>{error}</ComputeError> : null}
      control={
        <Select
          items={items}
          value={policy.maxTtlSeconds}
          disabled={pending}
          onValueChange={(maxTtlSeconds) => {
            if (maxTtlSeconds !== null) save({ maxTtlSeconds });
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`Longest run`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {items.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
