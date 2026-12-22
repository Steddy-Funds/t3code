import { useAtomValue } from "@effect/atom-react";
import {
  computeProviderName,
  computeResourcesLabel,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import { computeSandboxesLeft } from "@t3tools/client-runtime/state/compute-start";
import {
  type ComputeAdapter,
  type ComputeBudget,
  type ComputeBudgetPolicy,
  type ComputeConfigureAdapterInput,
  type ComputeInventory,
  type ComputeProvider,
  ComputeProviderInstanceId,
  type EnvironmentId,
} from "@t3tools/contracts";
import { PlusIcon, XIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { randomUUID } from "~/lib/utils";
import {
  computeAdminAtom,
  computeEnvironment,
  sandboxSettingsEnvironmentIdsAtom,
  useSandboxHostName,
  useSandboxSettingsId,
} from "~/state/compute";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Amount } from "../compute/SandboxSpend";
import { DurationField } from "../compute/SandboxView";
import { budgetDraft, budgetPolicy, takesNew } from "../compute/sandbox.logic";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { useSearchableSetting } from "./settingsSearch";

const PROVIDERS: readonly ComputeProvider[] = ["sbx", "boat"];
/** The kinds new prices start with: the one T3 Code makes for several threads, then a smaller one. */
const PRODUCTS: Partial<Record<ComputeProvider, readonly string[]>> = {
  sbx: ["shell"],
  boat: ["default", "small"],
};

/** Where sandboxes may run and what they may cost, for each server that has them. */
export function SandboxSettings() {
  const servers = useAtomValue(sandboxSettingsEnvironmentIdsAtom);
  return servers.map((environmentId) => (
    <ServerSandboxSettings
      key={environmentId}
      environmentId={environmentId}
      named={servers.length > 1}
    />
  ));
}

function ServerSandboxSettings({
  environmentId,
  named,
}: {
  readonly environmentId: EnvironmentId;
  readonly named: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting()("sandboxes");
  const id = useSandboxSettingsId(environmentId);
  const hostName = useSandboxHostName(environmentId);
  const machine = hostName(environmentId);
  const title = named ? gt`Sandboxes, ${{ machine }}` : setting.title;
  if (!useAtomValue(computeAdminAtom(environmentId)))
    return (
      <FoldedSettingsSection id={id} title={title} summary={gt`Needs administrator access`}>
        <p className="px-3 py-2.5 text-sm sm:px-4">
          <T>
            You need administrator access to change this. Use the desktop app on{" "}
            <Var name="machine">{machine}</Var>, or stop T3 Code there, run{" "}
            <code className="font-mono">t3 serve</code> in a terminal, and open the pairing link it
            prints.
          </T>
        </p>
      </FoldedSettingsSection>
    );
  return <AdministeredSandboxes environmentId={environmentId} id={id} title={title} />;
}

function AdministeredSandboxes({
  environmentId,
  id,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly title: string;
}) {
  const gt = useGT();
  const { data: inventory, error } = useEnvironmentQuery(
    computeEnvironment.inventory(environmentId),
  );
  const budget = inventory?.budget;
  const {
    revision: _,
    createWithoutAsking: __,
    startInSandbox: ___,
    ...limits
  } = budget?.policy ?? {};
  return (
    <FoldedSettingsSection
      id={id}
      title={title}
      summary={
        budget
          ? gt`${{ spent: formatMicros(budget.committedMicros + budget.reservedMicros) }} of ${{ cap: formatMicros(budget.policy.capMicros) }} spent or reserved`
          : null
      }
    >
      {inventory ? (
        <>
          <SandboxHosts environmentId={environmentId} adapters={inventory.adapters} />
          <BudgetForm
            // Saved or changed limits start the form over. The switches below keep what is typed.
            key={JSON.stringify(limits)}
            environmentId={environmentId}
            adapters={inventory.adapters}
            budget={budget ?? null}
            inUse={inventory.inUse}
          />
          <CreateWithoutAsking
            environmentId={environmentId}
            adapters={inventory.adapters}
            policy={budget?.policy ?? null}
          />
        </>
      ) : (
        <div className="px-3 py-2.5 text-sm sm:px-4">
          {error ? (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          ) : (
            <Spinner size="sm" />
          )}
        </div>
      )}
    </FoldedSettingsSection>
  );
}

function SandboxHosts({
  environmentId,
  adapters,
}: {
  readonly environmentId: EnvironmentId;
  readonly adapters: ComputeInventory["adapters"];
}) {
  const gt = useGT();
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  const linked = useLinkedEnvironments(environmentId);
  const configure = useAtomCommand(computeEnvironment.configureAdapter, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const hosts = new Set([
    environmentId,
    ...linked.keys(),
    ...adapters.map((adapter) => adapter.environmentId),
  ]);
  const change = (
    host: EnvironmentId,
    provider: ComputeProvider,
    revision: number,
    next: Pick<ComputeConfigureAdapterInput, "enabled" | "draining">,
  ) =>
    void send(
      configure({
        environmentId,
        input: {
          expectedRevision: revision,
          environmentId: host,
          provider,
          instanceId: ComputeProviderInstanceId.make(provider),
          ...next,
        },
      }),
    );
  return (
    <div className="flex flex-col gap-3 px-3 py-3 text-sm sm:px-4">
      {[...hosts].map((host) => (
        <div key={host} className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="min-w-0 flex-1 basis-40 truncate font-medium">{hostName(host)}</span>
          {PROVIDERS.map((provider) => {
            const adapter = adapters.find(
              (candidate) => candidate.environmentId === host && candidate.provider === provider,
            );
            const name = computeProviderName(provider, m);
            return (
              <label key={provider} className="flex items-center gap-2">
                {name}
                <Switch
                  size="sm"
                  aria-label={gt`${{ provider: name }} on ${{ machine: hostName(host) }}`}
                  checked={adapter?.enabled ?? false}
                  disabled={pending}
                  onCheckedChange={(enabled) =>
                    change(host, provider, adapter?.revision ?? 0, { enabled })
                  }
                />
              </label>
            );
          })}
          {adapters
            .filter(({ enabled, environmentId: on }) => enabled && on === host)
            .map(({ adapterId, provider, revision, draining = false }) => (
              <label key={adapterId} className="flex basis-full items-center gap-4">
                <span className="flex min-w-0 flex-1 flex-col">
                  <T context="verb, get every sandbox off this provider">
                    Empty <Var name="provider">{computeProviderName(provider, m)}</Var>
                  </T>
                  <span className="text-muted-foreground text-xs">
                    <T>
                      It takes no new sandboxes or threads. Quiet sandboxes are saved and stopped
                      once their threads can go on at another provider.
                    </T>
                  </span>
                </span>
                <Switch
                  size="sm"
                  checked={draining}
                  disabled={pending}
                  onCheckedChange={(next) =>
                    change(host, provider, revision, {
                      enabled: true,
                      ...(next && { draining: true }),
                    })
                  }
                />
              </label>
            ))}
        </div>
      ))}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function BudgetForm({
  environmentId,
  adapters,
  budget,
  inUse,
}: {
  readonly environmentId: EnvironmentId;
  readonly adapters: readonly ComputeAdapter[];
  readonly budget: ComputeBudget | null;
  readonly inUse: ComputeInventory["inUse"];
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const hostName = useSandboxHostName(environmentId);
  const save = useAtomCommand(computeEnvironment.setBudget, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [draft, setDraft] = useState(() => budgetDraft(budget?.policy));
  const policy = budgetPolicy(draft, budget?.policy, now);
  const creating = adapters.filter(
    ({ enabled, capabilities }) => enabled && capabilities.includes("create"),
  );
  const adapterName = (adapterId: ComputeAdapter["adapterId"]) => {
    const adapter = adapters.find((candidate) => candidate.adapterId === adapterId);
    return adapter
      ? `${computeProviderName(adapter.provider, m, adapter.name)} · ${hostName(adapter.environmentId)}`
      : adapterId;
  };
  const room = policy === null ? null : computeSandboxesLeft(policy.quota, inUse);
  const setRate = (key: string, change: { product?: string; hourly?: string }) =>
    setDraft((current) => ({
      ...current,
      rates: current.rates.map((rate) => (rate.key === key ? { ...rate, ...change } : rate)),
    }));
  return (
    <form
      className="flex max-w-xl flex-col gap-4 px-3 py-3 text-sm sm:px-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (policy === null || pending) return;
        void send(
          save({
            environmentId,
            input: { expectedRevision: budget?.policy.revision ?? 0, policy },
          }),
        );
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Amount
          label={<T>Spend at most, $</T>}
          value={draft.cap}
          allowZero
          onChange={(cap) => setDraft((current) => ({ ...current, cap }))}
        />
        <label className="flex min-w-0 flex-col gap-1.5">
          <T context="the last day a spending limit covers">Until</T>
          <Input
            type="date"
            size="sm"
            nativeInput
            value={draft.lastDay}
            onChange={(event) => {
              const lastDay = event.currentTarget.value;
              setDraft((current) => ({ ...current, lastDay }));
            }}
          />
        </label>
      </div>
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 font-medium">
          <T>All sandboxes together</T>
        </legend>
        <div className="grid grid-cols-3 gap-3">
          <Amount
            label="CPU"
            value={draft.cpu}
            onChange={(cpu) => setDraft((current) => ({ ...current, cpu }))}
          />
          <Amount
            label={<T>Memory, GB</T>}
            value={draft.memory}
            onChange={(memory) => setDraft((current) => ({ ...current, memory }))}
          />
          <Amount
            label={<T>Disk, GB</T>}
            value={draft.disk}
            onChange={(disk) => setDraft((current) => ({ ...current, disk }))}
          />
        </div>
        <p className="text-muted-foreground text-xs">
          {gt`In use now: ${{ resources: computeResourcesLabel(inUse, m) }}.`}
          {room === null ? null : (
            <>
              {" "}
              {gt`${plural(
                { room },
                {
                  one: part`Room for ${{ room }} more of 4 CPU and 8 GB, the size T3 Code gives a new one. It is smaller when less is left.`,
                  other: part`Room for ${{ room }} more of 4 CPU and 8 GB, the size T3 Code gives a new one. It is smaller when less is left.`,
                },
              )}`}
            </>
          )}
        </p>
      </fieldset>
      <DurationField
        value={draft.maxTtlSeconds}
        onChange={(maxTtlSeconds) => setDraft((current) => ({ ...current, maxTtlSeconds }))}
      />
      <fieldset className="flex flex-col gap-3">
        <legend className="mb-3 font-medium">
          <T>Prices for new sandboxes, $ an hour</T>
        </legend>
        {draft.rates.map((rate) => (
          <div key={rate.key} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 basis-40 truncate">{adapterName(rate.adapterId)}</span>
            <Input
              size="sm"
              className="w-28"
              aria-label={gt`Kind of sandbox`}
              value={rate.product}
              onChange={(event) => setRate(rate.key, { product: event.currentTarget.value })}
            />
            <Input
              size="sm"
              className="w-24"
              inputMode="decimal"
              aria-label={gt`Price an hour in dollars`}
              value={rate.hourly}
              onChange={(event) => setRate(rate.key, { hourly: event.currentTarget.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={gt`Remove the price for ${{ product: rate.product }}`}
              onClick={() =>
                setDraft((current) => ({
                  ...current,
                  rates: current.rates.filter(({ key }) => key !== rate.key),
                }))
              }
            >
              <XIcon />
            </Button>
          </div>
        ))}
        {creating.map(({ adapterId, provider }) => (
          <Button
            key={adapterId}
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() =>
              setDraft((current) => ({
                ...current,
                rates: [
                  ...current.rates,
                  {
                    key: randomUUID(),
                    adapterId,
                    product:
                      PRODUCTS[provider]?.find(
                        (product) =>
                          !current.rates.some(
                            (rate) => rate.adapterId === adapterId && rate.product === product,
                          ),
                      ) ?? "",
                    hourly: "",
                  },
                ],
              }))
            }
          >
            <PlusIcon />
            {gt`Price for ${{ sandbox: adapterName(adapterId) }}`}
          </Button>
        ))}
      </fieldset>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="sm" className="self-start" disabled={policy === null || pending}>
        <T context="button, save spending limits">Save limits</T>
      </Button>
    </form>
  );
}

/** Lets full-access threads create sandboxes and use them, for each provider that can create. */
function CreateWithoutAsking({
  environmentId,
  adapters,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly adapters: readonly ComputeAdapter[];
  readonly policy: ComputeBudgetPolicy | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const hostName = useSandboxHostName(environmentId);
  const save = useAtomCommand(computeEnvironment.setBudget, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const creating = adapters.filter(
    ({ enabled, capabilities }) => enabled && capabilities.includes("create"),
  );
  if (creating.length === 0) return null;
  const allowed = policy?.createWithoutAsking ?? [];
  const ended = policy !== null && policy.endsAtMs <= now;
  const usable = ended
    ? []
    : creating.filter(
        ({ adapterId }) =>
          allowed.includes(adapterId) && policy?.rates.some((rate) => rate.adapterId === adapterId),
      );
  const covered = usable.length > 0;
  const starts = covered && policy?.startInSandbox !== false;
  const change = (next: Pick<ComputeBudgetPolicy, "createWithoutAsking" | "startInSandbox">) => {
    if (policy === null) return;
    void send(
      save({
        environmentId,
        input: {
          expectedRevision: policy.revision,
          policy: { ...policy, revision: policy.revision + 1, ...next },
        },
      }),
    );
  };
  return (
    <fieldset className="flex max-w-xl flex-col gap-3 px-3 py-3 text-sm sm:px-4">
      <legend className="mb-1 font-medium">
        <T>Create without asking</T>
      </legend>
      <p className="text-muted-foreground text-xs">
        <T>
          Threads with full access, and the threads they start, can create sandboxes and work in
          them on their own, within the limits above.
        </T>
      </p>
      {creating.map(({ adapterId, provider, environmentId: host, draining }) => {
        const on = allowed.includes(adapterId);
        const priced = policy?.rates.some((rate) => rate.adapterId === adapterId) ?? false;
        return (
          <label key={adapterId} className="flex items-center gap-4">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">
                {`${computeProviderName(provider, m)} · ${hostName(host)}`}
              </span>
              {ended || !priced || draining ? (
                <span className="text-muted-foreground text-xs">
                  {ended
                    ? gt`The spending limits have ended. Save a later date first.`
                    : priced
                      ? gt`It takes no new sandboxes while you empty it.`
                      : gt`Save a price for it first.`}
                </span>
              ) : null}
            </span>
            <Switch
              size="sm"
              checked={on}
              disabled={policy === null || ended || pending || (!priced && !on)}
              onCheckedChange={(next) =>
                change({
                  createWithoutAsking: next
                    ? [...allowed, adapterId]
                    : allowed.filter((id) => id !== adapterId),
                })
              }
            />
          </label>
        );
      })}
      <label className="flex items-center gap-4 border-t pt-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">
            <T>Start new threads in a sandbox</T>
          </span>
          <span className="text-muted-foreground text-xs">
            {!covered
              ? gt`Turn on a provider above first.`
              : starts && !usable.some(takesNew)
                ? gt`New threads start on the machine while you empty the provider above.`
                : gt`Each thread you start gets its own, and you can pick another workspace for it.`}
          </span>
        </span>
        <Switch
          size="sm"
          checked={starts}
          disabled={!covered || pending}
          onCheckedChange={(startInSandbox) => change({ startInSandbox })}
        />
      </label>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
