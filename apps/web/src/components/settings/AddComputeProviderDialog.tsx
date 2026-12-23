import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  type ComputeProviderDraft,
  computeCapNote,
  computeClosesBrowser,
  computeDraftSave,
  computeIsPaid,
  computeKindBusy,
  computeKindNote,
  computeProviderDraft,
  computeProviderFailureCopy,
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
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { formatLastDay } from "~/timestampFormat";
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
} from "./ComputeProviderFields";
import { DockerSetupNotes } from "./DockerSetup";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function AddComputeProviderDialog({
  environmentId,
  machine,
  compute,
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
  const { providers, observedAtMs } = compute;
  const { saveProvider, setUpProvider } = useComputeProviderRequests(environmentId);
  /** T3 Code installs this one itself. */
  const installs = ({ provider, problem }: (typeof kinds)[number]) =>
    provider === "sbx" &&
    problem === "not_installed" &&
    Boolean(docker?.installer) &&
    !providers.some((entry) => entry.provider === "sbx" && entry.environmentId === environmentId);
  const canAdd = (option: (typeof kinds)[number]) =>
    (option.problem === undefined || installs(option)) && !computeKindBusy(option, docker);
  const [provider, setProvider] = useState<ComputeProvider | undefined>(
    () => (kinds.find(({ problem }) => problem === undefined) ?? kinds.find(canAdd))?.provider,
  );
  const [draft, setDraft] = useState<ComputeProviderDraft | null>(null);
  const change = (next: Partial<ComputeProviderDraft>) =>
    setDraft((current) => current && { ...current, ...next });
  const { pending, error, send, clear } = useSandboxRequest((failure) =>
    provider && draft
      ? computeProviderFailureCopy(failure, provider, draft.signIn.by, compute, m)
      : null,
  );
  const limits = budget ?? undefined;
  const kind = kinds.find((candidate) => candidate.provider === provider);
  const missing = kinds.filter((kind) => kind.problem === "not_installed" && !installs(kind));
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const checking = askedAtMs === observedAtMs;
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);

  const now = useNowMinuteMs();
  const locale = useFormattingLocale();
  const setUp = () => {
    if (!kind) return;
    setDraft(computeProviderDraft(kind, compute, now, locale, m));
    clear();
  };

  const next = kind && draft ? computeDraftSave(kind, draft, limits, now, locale) : null;
  const add = () => {
    if (!kind || !next?.save || pending) return;
    const known = new Set(providers.map(({ adapterId }) => adapterId));
    if (kind.provider === "sbx" && docker) {
      void send(setUpProvider(next.save), onClose);
      return;
    }
    void send(saveProvider(next.save), (saved) => {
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
            currentStep={check ? 2 : draft ? 1 : 0}
            summaries={[title]}
            isStepDisabled={(chosen) => pending || check !== null || (chosen === 1 && !kind)}
            onStepChange={(chosen) => (chosen === 0 ? setDraft(null) : draft === null && setUp())}
          />
        </WizardHeader>
        <WizardPanel>
          {check ? (
            <div className="grid gap-1">
              <p className="text-sm font-medium">{gt`${{ provider: draft?.name ?? title }} is added.`}</p>
              <ComputeCheckResult check={check} />
            </div>
          ) : draft === null || next === null ? (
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
                        {installs(option) && !computeKindBusy(option, docker)
                          ? gt`Free. T3 Code installs it on ${{ machine }}.`
                          : computeKindNote(option, docker, machine, m)}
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
                    value={draft.name}
                    onChange={(event) => change({ name: event.currentTarget.value })}
                  />
                }
              />
              {kind.accounts ? (
                <SettingsRow title={gt`Account`}>
                  <div className="flex flex-col gap-2 pt-2 pb-2">
                    <ComputeSignInField
                      provider={kind.provider}
                      machineAccount={kind.machineAccount}
                      value={draft.signIn}
                      disabled={pending}
                      onChange={(signIn) => {
                        change({ signIn });
                        clear();
                      }}
                      onSubmit={add}
                    />
                    <ComputeError>{error}</ComputeError>
                  </div>
                </SettingsRow>
              ) : null}
              <SettingsRow title={gt`Sizes`}>
                <ComputeSizesField
                  sizes={draft.sizes}
                  disabled={pending}
                  onChange={(sizes) => change({ sizes })}
                />
              </SettingsRow>
              <SettingsRow
                title={gt`Create without asking`}
                description={gt`Any thread in Auto or Full access may create these sizes, inside the limits.`}
                control={
                  <Switch
                    aria-label={gt`Create without asking`}
                    checked={draft.createWithoutAsking}
                    disabled={pending}
                    onCheckedChange={(createWithoutAsking) => change({ createWithoutAsking })}
                  />
                }
              />
              {computeIsPaid(kind.sizes) ? (
                <SettingsRow
                  title={gt`Spend at most`}
                  status={
                    limits
                      ? computeCapNote(limits, next.total, now, formatLastDay, m)
                      : gt`For 30 days`
                  }
                  control={
                    <>
                      $
                      <ComputeAmountInput
                        label={gt`Spend at most, in dollars`}
                        value={draft.cap}
                        invalid={next.capInvalid}
                        reason={gt`Type an amount`}
                        disabled={pending}
                        onChange={(cap) => change({ cap })}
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
                        draft.createWithoutAsking && limits?.policy.startInSandbox !== false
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
                variant={draft ? "outline" : "ghost-muted"}
                size="sm"
                disabled={pending}
                onClick={() => (draft ? setDraft(null) : onClose())}
              >
                {draft ? gt`Back` : gt`Cancel`}
              </Button>
              {draft === null ? (
                <Button size="sm" disabled={!kind} onClick={setUp}>
                  <T>Next</T>
                </Button>
              ) : (
                <Button size="sm" disabled={!next?.save || pending} onClick={add}>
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
