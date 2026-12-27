import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_EMPTY_KEY,
  type ComputeProviderDraft,
  computeCapNote,
  computeClosesBrowser,
  computeDraftSave,
  computeIsPaid,
  computeKindBusy,
  computeKindNote,
  computeNewMachine,
  computeOwnLimits,
  computeProviderDraft,
  computeProviderFailureCopy,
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
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { formatLastDay } from "~/timestampFormat";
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
} from "./ComputeProviderFields";
import { DockerSetupNotes } from "./DockerSetup";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

export function AddComputeProviderDialog({
  environmentId,
  machine,
  compute,
  setup: { kinds, docker, links },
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
    () => (kinds.find(({ problem }) => problem === undefined) ?? kinds.find(canAdd))?.provider,
  );
  const kind = kinds.find((candidate) => candidate.provider === choice);
  const lender = machines.find((candidate) => candidate.environmentId === choice);
  const replaceable = lender ? computeReplaceable(compute, environmentId, lender, m) : [];
  const [replaces, setReplaces] = useState<readonly ComputeAdapterId[]>([]);
  const [draft, setDraft] = useState<ComputeProviderDraft | null>(null);
  const change = (next: Partial<ComputeProviderDraft>) =>
    setDraft((current) => current && { ...current, ...next });
  const { pending, error, send, clear } = useSandboxRequest((failure) =>
    draft
      ? computeProviderFailureCopy(
          failure,
          kind?.provider ?? COMPUTE_MACHINE,
          draft.signIn.by,
          compute,
          m,
        )
      : null,
  );
  const limits = computeOwnLimits(compute) ?? undefined;
  const missing = kinds.filter((kind) => kind.problem === "not_installed" && !installs(kind));
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const checking = askedAtMs === observedAtMs;
  const [added, setAdded] = useState<ComputeProviderEntry | null>(null);

  const now = useNowMinuteMs();
  const locale = useFormattingLocale();
  const setUp = () => {
    clear();
    if (kind) setDraft(computeProviderDraft(kind, compute, now, locale, m));
    if (!lender) return;
    // It takes nothing over before it allows this machine, and only adding it tells whether it does.
    setReplaces([]);
    setDraft({
      name: lender.name,
      signIn: COMPUTE_EMPTY_KEY,
      sizes: [],
      createWithoutAsking: true,
      cap: "",
    });
  };

  const next = kind && draft ? computeDraftSave(kind, draft, limits, now, locale) : null;
  const save =
    lender && draft?.name.trim()
      ? computeNewMachine(lender.environmentId, {
          name: draft.name,
          createWithoutAsking: draft.createWithoutAsking,
          replaces,
        })
      : next?.save;
  const add = () => {
    if (!save || pending) return;
    if (lender) {
      void send(saveProvider(save), (saved) => {
        const entry = saved.providers.find(
          (one) => one.provider === COMPUTE_MACHINE && one.environmentId === lender.environmentId,
        );
        if (entry?.state === "not_allowed") setAdded(entry);
        else onClose();
      });
      return;
    }
    if (!kind) return;
    const known = new Set(providers.map(({ adapterId }) => adapterId));
    if (kind.provider === "sbx" && docker) {
      void send(setUpProvider(save), onClose);
      return;
    }
    void send(saveProvider(save), (saved) => {
      const entry = saved.providers.find(({ adapterId }) => !known.has(adapterId));
      if (kind.accounts && entry?.setup?.check) setAdded(entry);
      else onClose();
    });
  };
  // A machine that was just added is no longer among those to choose from.
  const title = kind ? computeProviderName(kind.provider, m) : (lender?.name ?? added?.name ?? "");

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
            currentStep={added ? 2 : draft ? 1 : 0}
            summaries={[title]}
            isStepDisabled={(chosen) =>
              pending || added !== null || (chosen === 1 && !kind && !lender)
            }
            onStepChange={(chosen) => (chosen === 0 ? setDraft(null) : draft === null && setUp())}
          />
        </WizardHeader>
        <WizardPanel>
          {added ? (
            <div className="grid gap-1">
              <p className="text-sm font-medium">{gt`${{ provider: draft?.name ?? title }} is added.`}</p>
              {added.setup?.check ? (
                <ComputeCheckResult check={added.setup.check} />
              ) : (
                <ComputeNotAllowed machine={title} />
              )}
            </div>
          ) : draft === null ? (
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
                    disabled={!canAdd(option)}
                    title={computeProviderName(option.provider, m)}
                    note={
                      installs(option) && !computeKindBusy(option, docker)
                        ? gt`Free. T3 Code installs it on ${{ machine }}.`
                        : computeKindNote(option, docker, machine, m)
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
                    value={draft.name}
                    onChange={(event) => change({ name: event.currentTarget.value })}
                  />
                }
              />
              {kind?.accounts ? (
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
              {lender ? null : (
                <SettingsRow title={gt`Sizes`}>
                  <ComputeSizesField
                    sizes={draft.sizes}
                    disabled={pending}
                    onChange={(sizes) => change({ sizes })}
                  />
                </SettingsRow>
              )}
              <SettingsRow
                title={gt`Create without asking`}
                descriptionInline
                description={
                  lender
                    ? gt`Any thread in Auto or Full access may create sandboxes there, inside that machine's limits.`
                    : gt`Any thread in Auto or Full access may create these sizes, inside the limits.`
                }
                control={
                  <Switch
                    aria-label={gt`Create without asking`}
                    checked={draft.createWithoutAsking}
                    disabled={pending}
                    onCheckedChange={(createWithoutAsking) => change({ createWithoutAsking })}
                  />
                }
              />
              {kind && next && computeIsPaid(kind.sizes) ? (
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
              {kind?.provider === "sbx" ? (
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
              {lender && replaceable.length > 0 ? (
                <SettingsRow
                  title={gt`Replaces`}
                  descriptionInline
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
                variant={draft ? "outline" : "ghost-muted"}
                size="sm"
                disabled={pending}
                onClick={() => (draft ? setDraft(null) : onClose())}
              >
                {draft ? gt`Back` : gt`Cancel`}
              </Button>
              {draft === null ? (
                <Button size="sm" disabled={!kind && !lender} onClick={setUp}>
                  <T>Next</T>
                </Button>
              ) : (
                <Button size="sm" disabled={!save || pending} onClick={add}>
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
