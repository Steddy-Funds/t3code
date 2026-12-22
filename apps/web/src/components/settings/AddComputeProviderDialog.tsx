import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_MICROS,
  type ComputeSignIn,
  computeCapNote,
  computeClosesBrowser,
  computeFirstLimits,
  computeFirstSizes,
  computeNewProvider,
  computeNewTotal,
  computeProviderFailureCopy,
  computeProviderNewName,
} from "@t3tools/client-runtime/state/compute-providers";
import type {
  ComputeProvider,
  ComputeProviderCheck,
  ComputeProviders,
  EnvironmentId,
} from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { formatLastDay } from "~/timestampFormat";
import { parseAmount } from "../compute/sandbox.logic";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import { Button } from "../ui/button";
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
  emptyKey,
  signInReady,
} from "./ComputeProviderFields";
import { DockerSetupNotes } from "./DockerSetup";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function AddComputeProviderDialog({
  environmentId,
  machine,
  compute: { providers, observedAtMs },
  setup: { budget, kinds, docker },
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
  const { saveProvider, setUpProvider } = useComputeProviderRequests(environmentId);
  const settingUp = docker?.state?.kind === "running";
  /** T3 Code installs this one itself. */
  const installs = ({ provider, problem }: (typeof kinds)[number]) =>
    provider === "sbx" &&
    problem === "not_installed" &&
    Boolean(docker?.installer) &&
    !providers.some((entry) => entry.provider === "sbx" && entry.environmentId === environmentId);
  const canAdd = (option: (typeof kinds)[number]) =>
    (option.problem === undefined || installs(option)) && !(option.provider === "sbx" && settingUp);
  const [provider, setProvider] = useState<ComputeProvider | undefined>(
    () => (kinds.find(({ problem }) => problem === undefined) ?? kinds.find(canAdd))?.provider,
  );
  const [signIn, setSignIn] = useState<ComputeSignIn>(emptyKey);
  const { pending, error, send, clear } = useSandboxRequest((failure) =>
    provider ? computeProviderFailureCopy(failure, provider, signIn.by, { providers }, m) : null,
  );
  const kind = kinds.find((candidate) => candidate.provider === provider);
  const paid = kind?.sizes.some(({ hourlyMicros }) => hourlyMicros !== 0) ?? false;
  const missing = kinds.filter((kind) => kind.problem === "not_installed" && !installs(kind));
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const checking = askedAtMs === observedAtMs;
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [sizes, setSizes] = useState(() => computeFirstSizes(kind?.sizes ?? []));
  const [createWithoutAsking, setCreateWithoutAsking] = useState(true);
  const [cap, setCap] = useState("");
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);

  const setUp = () => {
    if (!kind) return;
    // A total of $0 leaves nothing to suggest, and the provider could never start anything.
    const left = budget?.policy.capMicros
      ? Math.max(0, budget.policy.capMicros - budget.committedMicros - budget.reservedMicros)
      : computeFirstLimits(Date.now()).capMicros;
    setName(computeProviderNewName(kind.provider, providers, m));
    setSizes(computeFirstSizes(kind.sizes));
    setSignIn(emptyKey);
    setCap(String(left / COMPUTE_MICROS));
    clear();
    setStep(1);
  };

  const capMicros = paid && cap.trim() !== "" ? parseAmount(cap, COMPUTE_MICROS, 0) : null;
  const capInvalid = paid && (cap.trim() === "" ? budget === null : capMicros === null);
  const total = computeNewTotal(budget ?? undefined, capMicros, useNowMinuteMs());
  const ready =
    kind !== undefined &&
    name.trim() !== "" &&
    !capInvalid &&
    sizes.some(({ on }) => on) &&
    (!kind.accounts || signInReady(signIn));
  const add = () => {
    if (!kind || !ready || pending) return;
    const known = new Set(providers.map(({ adapterId }) => adapterId));
    const save = computeNewProvider(
      kind,
      { name, signIn, sizes, createWithoutAsking, capMicros, total },
      budget !== null,
      Date.now(),
    );
    if (kind.provider === "sbx" && docker) {
      void send(setUpProvider(save), onClose);
      return;
    }
    void send(saveProvider(save), (saved) => {
      const added = saved.providers.find(({ adapterId }) => !known.has(adapterId));
      if (kind.accounts && added?.setup?.check) setCheck(added.setup.check);
      else onClose();
    });
  };
  const title = kind ? computeProviderName(kind.provider, m) : "";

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
            currentStep={check ? 2 : step}
            summaries={[title]}
            isStepDisabled={(next) => pending || check !== null || (next === 1 && !kind)}
            onStepChange={(next) => (next === 0 ? setStep(0) : step === 0 && setUp())}
          />
        </WizardHeader>
        <WizardPanel>
          {check ? (
            <div className="grid gap-1">
              <p className="text-sm font-medium">{gt`${{ provider: name }} is added.`}</p>
              <ComputeCheckResult check={check} />
            </div>
          ) : step === 0 ? (
            <>
              <RadioGroup
                value={provider ?? null}
                onValueChange={(next) => setProvider(next as ComputeProvider)}
                className="grid grid-cols-1 sm:grid-cols-2"
                aria-label={gt({ context: "wizard step" })`Provider`}
              >
                {kinds.map((option) => (
                  <RadioPrimitive.Root
                    key={option.provider}
                    value={option.provider}
                    disabled={!canAdd(option)}
                    className="relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-disabled:cursor-default data-disabled:opacity-64 data-disabled:hover:bg-card data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
                  >
                    <ComputeProviderIcon provider={option.provider} className="size-4" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium text-foreground">
                        {computeProviderName(option.provider, m)}
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {option.provider === "sbx" && settingUp
                          ? gt`Being set up`
                          : installs(option)
                            ? gt`Free. T3 Code installs it on ${{ machine }}.`
                            : option.problem === "not_installed"
                              ? gt`Not installed on ${{ machine }}`
                              : option.problem === "added"
                                ? gt`Already added`
                                : option.sizes.some(({ hourlyMicros }) => hourlyMicros !== 0)
                                  ? gt`Paid by the hour`
                                  : gt`Free, runs on ${{ machine }}`}
                      </span>
                    </span>
                    <RadioPrimitive.Indicator
                      className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                      aria-hidden
                    >
                      <CheckIcon className="size-3.5 shrink-0" />
                    </RadioPrimitive.Indicator>
                  </RadioPrimitive.Root>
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
          ) : kind ? (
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
              {kind.accounts ? (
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
              <SettingsRow title={gt`Sizes`}>
                <ComputeSizesField sizes={sizes} disabled={pending} onChange={setSizes} />
              </SettingsRow>
              <SettingsRow
                title={gt`Create without asking`}
                description={gt`Any thread in Auto or Full access may create these sizes, inside the limits.`}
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
              {kind.provider === "sbx" ? (
                <div className="px-4 py-2 text-muted-foreground text-xs">
                  {docker ? (
                    <DockerSetupNotes
                      machine={machine}
                      installer={docker.installer}
                      installed={!installs(kind)}
                      startsInSandbox={
                        createWithoutAsking && budget?.policy.startInSandbox !== false
                      }
                    />
                  ) : (
                    computeClosesBrowser(machine, m)
                  )}
                </div>
              ) : null}
              {kind.accounts ? null : <ComputeError>{error}</ComputeError>}
            </SettingsGroup>
          ) : null}
        </WizardPanel>
        <WizardFooter>
          {check ? (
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
                <Button size="sm" disabled={!kind} onClick={setUp}>
                  <T>Next</T>
                </Button>
              ) : (
                <Button size="sm" disabled={!ready || pending} onClick={add}>
                  {!pending
                    ? kind && installs(kind)
                      ? gt`Install and add`
                      : gt`Add`
                    : kind?.accounts
                      ? gt`Trying the account…`
                      : gt`Adding...`}
                </Button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
