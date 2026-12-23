import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_MICROS,
  type ComputeSignIn,
  computeCapNote,
  computeClosesBrowser,
  computeFirstLimits,
  computeFirstSizes,
  computeNewMachine,
  computeNewProvider,
  computeNewTotal,
  computeOwnLimits,
  computeProviderFailureCopy,
  computeProviderNewName,
  computeReplaceable,
} from "@t3tools/client-runtime/state/compute-providers";
import {
  COMPUTE_MACHINE,
  type ComputeAdapterId,
  type ComputeProvider,
  type ComputeProviderEntry,
  type ComputeProviders,
  type EnvironmentId,
} from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { formatLastDay } from "~/timestampFormat";
import { parseAmount } from "../compute/sandbox.logic";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { Switch } from "../ui/switch";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import {
  ComputeAmountInput,
  ComputeError,
  ComputeInstallLink,
  ComputeProviderIcon,
  ComputeSignInField,
  ComputeSizesField,
  ComputeCheckResult,
  ComputeNotAllowed,
  emptyKey,
  signInReady,
} from "./ComputeProviderFields";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function AddComputeProviderDialog({
  environmentId,
  machine,
  compute,
  setup: { kinds, links },
  onCheckAgain,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
  readonly setup: NonNullable<ComputeProviders["setup"]>;
  readonly onCheckAgain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { saveProvider } = useComputeProviderRequests(environmentId);
  const { providers, observedAtMs } = compute;
  const budget = computeOwnLimits(compute);
  const linked = useLinkedEnvironments(environmentId);
  const machines =
    links === undefined
      ? []
      : [...linked]
          .map(([id, name]) => ({ environmentId: id, name }))
          .filter(
            (one) =>
              !providers.some(
                (entry) =>
                  entry.provider === COMPUTE_MACHINE && entry.environmentId === one.environmentId,
              ),
          );
  /** A kind of provider, or the id of a linked machine. */
  const [choice, setChoice] = useState<string | undefined>(
    () => kinds.find(({ problem }) => problem === undefined)?.provider,
  );
  const kind = kinds.find((candidate) => candidate.provider === choice);
  const lender = machines.find((candidate) => candidate.environmentId === choice);
  const replaceable = lender ? computeReplaceable(compute, environmentId, lender, m) : [];
  const [signIn, setSignIn] = useState<ComputeSignIn>(emptyKey);
  const { pending, error, send, clear } = useSandboxRequest((failure) =>
    computeProviderFailureCopy(
      failure,
      kind?.provider ?? COMPUTE_MACHINE,
      signIn.by,
      { providers },
      m,
    ),
  );
  const paid = kind?.sizes.some(({ hourlyMicros }) => hourlyMicros !== 0) ?? false;
  const missing = kinds.filter(({ problem }) => problem === "not_installed");
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const checking = askedAtMs === observedAtMs;
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [sizes, setSizes] = useState(() => computeFirstSizes(kind?.sizes ?? []));
  const [createWithoutAsking, setCreateWithoutAsking] = useState(true);
  const [cap, setCap] = useState("");
  const [replaces, setReplaces] = useState<readonly ComputeAdapterId[]>([]);
  const [added, setAdded] = useState<ComputeProviderEntry | null>(null);

  const setUp = () => {
    clear();
    if (lender) {
      setName(lender.name);
      setReplaces(replaceable.map(({ adapterId }) => adapterId));
      setStep(1);
    }
    if (!kind) return;
    // A total of $0 leaves nothing to suggest, and the provider could never start anything.
    const left = budget?.policy.capMicros
      ? Math.max(0, budget.policy.capMicros - budget.committedMicros - budget.reservedMicros)
      : computeFirstLimits(Date.now()).capMicros;
    setName(computeProviderNewName(kind.provider, providers, m));
    setSizes(computeFirstSizes(kind.sizes));
    setSignIn(emptyKey);
    setCap(String(left / COMPUTE_MICROS));
    setStep(1);
  };

  const capMicros = paid && cap.trim() !== "" ? parseAmount(cap, COMPUTE_MICROS, 0) : null;
  const capInvalid = paid && (cap.trim() === "" ? budget === null : capMicros === null);
  const total = computeNewTotal(budget ?? undefined, capMicros, useNowMinuteMs());
  const ready =
    name.trim() !== "" &&
    (lender !== undefined ||
      (kind !== undefined &&
        !capInvalid &&
        sizes.some(({ on }) => on) &&
        (!kind.accounts || signInReady(signIn))));
  const add = () => {
    if (!ready || pending) return;
    if (lender)
      void send(
        saveProvider(
          computeNewMachine(lender.environmentId, { name, createWithoutAsking, replaces }),
        ),
        (saved) => {
          const entry = saved.providers.find(
            (one) => one.provider === COMPUTE_MACHINE && one.environmentId === lender.environmentId,
          );
          if (entry?.state === "not_allowed") setAdded(entry);
          else onClose();
        },
      );
    if (!kind) return;
    const known = new Set(providers.map(({ adapterId }) => adapterId));
    void send(
      saveProvider(
        computeNewProvider(
          kind,
          { name, signIn, sizes, createWithoutAsking, capMicros, total },
          budget !== null,
          Date.now(),
        ),
      ),
      (saved) => {
        const entry = saved.providers.find(({ adapterId }) => !known.has(adapterId));
        if (kind.accounts && entry?.setup?.check) setAdded(entry);
        else onClose();
      },
    );
  };
  const title = kind ? computeProviderName(kind.provider, m) : (lender?.name ?? "");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={gt`Add provider`}
          description={
            <T>
              Add a place where threads on <Var>{machine}</Var> can get a sandbox.
            </T>
          }
        >
          <WizardSteps
            steps={[
              gt({ context: "wizard step" })`Provider`,
              gt({ context: "wizard step" })`Set up`,
            ]}
            currentStep={added ? 2 : step}
            summaries={[title]}
            isStepDisabled={(next) => pending || added !== null || (next === 1 && !kind && !lender)}
            onStepChange={(next) => (next === 0 ? setStep(0) : step === 0 && setUp())}
          />
        </WizardHeader>
        <WizardPanel>
          {added ? (
            <div className="grid gap-1">
              <p className="text-sm font-medium">{gt`${{ provider: name }} is added.`}</p>
              {added.setup?.check ? (
                <ComputeCheckResult check={added.setup.check} />
              ) : (
                <ComputeNotAllowed machine={title} />
              )}
            </div>
          ) : step === 0 ? (
            <>
              <RadioGroup
                value={choice ?? null}
                onValueChange={(next) => setChoice(next as string)}
                className="grid grid-cols-1 sm:grid-cols-2"
                aria-label={gt({ context: "wizard step" })`Provider`}
              >
                {kinds.map((option) => (
                  <Choice
                    key={option.provider}
                    value={option.provider}
                    provider={option.provider}
                    disabled={option.problem !== undefined}
                    title={computeProviderName(option.provider, m)}
                    note={
                      option.problem === "not_installed"
                        ? gt`Not installed on ${{ machine }}`
                        : option.problem === "added"
                          ? gt`Already added`
                          : option.sizes.some(({ hourlyMicros }) => hourlyMicros !== 0)
                            ? gt`Paid by the hour`
                            : gt`Free, runs on ${{ machine }}`
                    }
                  />
                ))}
                {machines.map((option) => (
                  <Choice
                    key={option.environmentId}
                    value={option.environmentId}
                    provider={COMPUTE_MACHINE}
                    title={option.name}
                    note={gt`Linked machine, uses its providers and limits`}
                  />
                ))}
              </RadioGroup>
              {missing.length > 0 ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-4 text-sm">
                  <ul className="grid min-w-0 flex-1 gap-1">
                    {missing.map(({ provider: absent }) => (
                      <li key={absent} className="flex flex-wrap items-center gap-x-2">
                        {computeProviderName(absent, m)}
                        <ComputeInstallLink provider={absent} />
                      </li>
                    ))}
                  </ul>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={checking}
                    onClick={() => {
                      setAskedAtMs(observedAtMs);
                      onCheckAgain();
                    }}
                  >
                    {checking ? gt`Checking…` : gt`Check again`}
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <SettingsGroup variant="plain">
              <SettingsRow
                title={gt`Name`}
                control={
                  <Input
                    size="sm"
                    className="w-full @min-[32rem]/settings-row:w-56"
                    aria-label={gt`Name`}
                    disabled={pending}
                    value={name}
                    onChange={(event) => setName(event.currentTarget.value)}
                  />
                }
              />
              {kind?.accounts ? (
                <SettingsRow title={gt`Account`}>
                  <div className="flex flex-col gap-2 pt-2 pb-2">
                    <ComputeSignInField
                      provider={kind.provider}
                      machineAccount={kind.machineAccount}
                      value={signIn}
                      disabled={pending}
                      onChange={(next) => {
                        setSignIn(next);
                        clear();
                      }}
                      onSubmit={add}
                    />
                    <ComputeError>{error}</ComputeError>
                  </div>
                </SettingsRow>
              ) : null}
              {lender ? null : (
                <SettingsRow title={gt`Sizes`}>
                  <ComputeSizesField sizes={sizes} disabled={pending} onChange={setSizes} />
                </SettingsRow>
              )}
              <SettingsRow
                title={gt`Create without asking`}
                description={
                  lender
                    ? gt`Any thread in Auto or Full access may create sandboxes there, inside that machine's limits.`
                    : gt`Any thread in Auto or Full access may create these sizes, inside the limits.`
                }
                control={
                  <Switch
                    aria-label={gt`Create without asking`}
                    checked={createWithoutAsking}
                    disabled={pending}
                    onCheckedChange={setCreateWithoutAsking}
                  />
                }
              />
              {paid ? (
                <SettingsRow
                  title={gt`Spend at most`}
                  status={
                    budget ? computeCapNote(budget, total, formatLastDay, m) : gt`For 30 days`
                  }
                  control={
                    <>
                      $
                      <ComputeAmountInput
                        label={gt`Spend at most, in dollars`}
                        value={cap}
                        invalid={capInvalid}
                        reason={gt`Type an amount`}
                        disabled={pending}
                        onChange={setCap}
                      />
                    </>
                  }
                />
              ) : null}
              {kind?.provider === "sbx" ? (
                <p className="px-4 py-2 text-muted-foreground text-xs">
                  {computeClosesBrowser(machine, m)}
                </p>
              ) : null}
              {lender && replaceable.length > 0 ? (
                <SettingsRow
                  title={gt`Replaces`}
                  description={gt`Turned off here. What was spent moves along and counts under the limit of ${{ machine: lender.name }}.`}
                >
                  <div className="grid gap-2 pt-2 pb-2">
                    {replaceable.map((one) => (
                      <label key={one.adapterId} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={replaces.includes(one.adapterId)}
                          disabled={pending}
                          onCheckedChange={(on) =>
                            setReplaces((current) => [
                              ...current.filter((id) => id !== one.adapterId),
                              ...(on ? [one.adapterId] : []),
                            ])
                          }
                        />
                        {one.title}
                      </label>
                    ))}
                  </div>
                </SettingsRow>
              ) : null}
              {kind?.accounts ? null : <ComputeError>{error}</ComputeError>}
            </SettingsGroup>
          )}
        </WizardPanel>
        <WizardFooter>
          {added ? (
            <Button size="sm" onClick={onClose}>
              <T>Done</T>
            </Button>
          ) : (
            <>
              <Button
                variant={step === 0 ? "ghost-muted" : "outline"}
                size="sm"
                disabled={pending}
                onClick={() => (step === 0 ? onClose() : setStep(0))}
              >
                {step === 0 ? gt`Cancel` : gt`Back`}
              </Button>
              {step === 0 ? (
                <Button size="sm" disabled={!kind && !lender} onClick={setUp}>
                  <T>Next</T>
                </Button>
              ) : (
                <Button size="sm" disabled={!ready || pending} onClick={add}>
                  {!pending ? gt`Add` : kind?.accounts ? gt`Trying the account…` : gt`Adding...`}
                </Button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

function Choice({
  value,
  provider,
  disabled = false,
  title,
  note,
}: {
  readonly value: string;
  readonly provider: ComputeProvider;
  readonly disabled?: boolean;
  readonly title: string;
  readonly note: string;
}) {
  return (
    <RadioPrimitive.Root
      value={value}
      disabled={disabled}
      className="relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-disabled:cursor-default data-disabled:opacity-64 data-disabled:hover:bg-card data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
    >
      <ComputeProviderIcon provider={provider} className="size-4" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm font-medium text-foreground">{title}</span>
        <span className="truncate text-xs text-muted-foreground">{note}</span>
      </span>
      <RadioPrimitive.Indicator
        className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
        aria-hidden
      >
        <CheckIcon className="size-3.5 shrink-0" />
      </RadioPrimitive.Indicator>
    </RadioPrimitive.Root>
  );
}
