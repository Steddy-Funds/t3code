import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  computeOverdueOf,
  computeUnsavedOf,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  COMPUTE_EMPTY_KEY,
  COMPUTE_FIRST_EXTRA_STARTS,
  COMPUTE_MICROS,
  type ComputeProviderSave,
  type ComputeRemoveAnswers,
  type ComputeSignIn,
  computeAccountLabel,
  computeAmount,
  computeAmountText,
  computeCapNote,
  computeCapUsedUp,
  computeLentLabel,
  computeLentPrice,
  computeChosenSizes,
  computeIsPaid,
  computeMonthStart,
  computeNewLinkNote,
  computeNewTotal,
  computeOfferedSizes,
  computeOverdueConfirm,
  computeOverdueLabel,
  computeOverdueNote,
  computePlanLeft,
  computeProviderChange,
  computeProviderCost,
  computeProviderFailureCopy,
  computeProviderTitle,
  computeProviderTrouble,
  computeRemoveAnswers,
  computeRemoveNote,
  computeReplaceable,
  computeSignInReady,
  computeSizeChoices,
} from "@t3tools/client-runtime/state/compute-providers";
import {
  COMPUTE_MACHINE,
  type ComputeBudget,
  type ComputeExtraStartLimits,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type ComputeProviders,
  type ComputeSetup,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ChevronDownIcon, GripVerticalIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { cn } from "~/lib/utils";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { useSandboxHostName } from "~/state/compute";
import { formatLastDay } from "~/timestampFormat";
import { UnsavedThreads } from "../compute/UnsavedThreads";
import { useSandboxRequest } from "../compute/useSandboxRequest";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import {
  ComputeAmountInput,
  ComputeError,
  ComputePeriodSelect,
  ComputePriceInput,
  ComputeProviderIcon,
  ComputeSignInField,
  ComputeSizesField,
  ComputeCheckResult,
  ComputeNotAllowed,
} from "./ComputeProviderFields";
import { DockerSetupNotes } from "./DockerSetup";
import { SettingsRow } from "./settingsLayout";

interface RowProps {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
  readonly entry: ComputeProviderEntry;
}
type Setup = NonNullable<ComputeProviderEntry["setup"]>;

/** What T3 Code's own set-up can put right. */
const canSetUpAgain = (docker: ComputeSetup | undefined, state: ComputeProviderEntry["state"]) =>
  docker !== undefined &&
  (state === "signed_out" ||
    state === "not_running" ||
    (state === "not_installed" && docker.installer !== null));

/** Changes one provider, a request at a time. */
function useProviderChange(
  { environmentId, compute, entry }: Omit<RowProps, "machine">,
  typedSignIn?: ComputeSignIn["by"],
) {
  const m = useMessages();
  const requests = useComputeProviderRequests(environmentId);
  const signInBy = typedSignIn ?? entry.setup?.account?.by ?? "machine";
  const request = useSandboxRequest((failure) =>
    computeProviderFailureCopy(failure, entry.provider, signInBy, compute, m),
  );
  const offered = computeOfferedSizes(entry, compute.setup?.kinds ?? []);
  const docker =
    entry.provider === "sbx" && entry.environmentId === environmentId
      ? compute.setup?.docker
      : undefined;
  return {
    ...request,
    // A set-up saves the provider as it was at the press, so nothing else may change it meanwhile.
    pending: request.pending || Boolean(docker?.state),
    requests,
    offered,
    /** Where T3 Code sets this one up itself. */
    docker,
    setUpAgain: () => {
      if (entry.setup)
        void request.send(
          requests.setUpProvider({
            ...computeProviderChange(entry, entry.setup, offered, {}),
            ...(entry.state === "not_installed" && { closeBrowser: true as const }),
          }),
        );
    },
    save: (
      change: Parameters<typeof computeProviderChange>[3],
      onDone?: (saved: ComputeProviders) => void,
    ) => {
      if (entry.setup)
        void request.send(
          requests.saveProvider(computeProviderChange(entry, entry.setup, offered, change)),
          onDone,
        );
    },
  };
}

/** One provider in the list. Opened, it shows its own settings in place. */
export function ComputeProviderRow({
  sortable,
  open,
  onOpenChange,
  ...props
}: RowProps & {
  readonly sortable: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { entry } = props;
  const { setup } = entry;
  const gt = useGT();
  const m = useMessages();
  const panelId = useId();
  const { pending, error, save, docker } = useProviderChange(props);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: entry.adapterId, disabled: !sortable });
  const hostName = useSandboxHostName(props.environmentId);
  const own = entry.environmentId === props.environmentId;
  const name = computeProviderTitle(entry, m);
  const title =
    own || entry.provider === COMPUTE_MACHINE
      ? name
      : gt`${{ provider: name }} on ${{ machine: hostName(entry.environmentId) }}`;
  const trouble = computeProviderTrouble(entry, m);
  const setsUpAgain = canSetUpAgain(docker, entry.state);
  const problem = trouble ?? computeOverdueLabel(entry, m);
  const planLeft = setup?.check ? computePlanLeft(setup.check, formatLastDay, m) : null;
  const limits = props.compute.setup?.budget?.policy;
  const usedUp =
    setup?.capMicros !== undefined &&
    limits !== undefined &&
    computeCapUsedUp(setup.capMicros - setup.usedMicros, setup.sizes, limits.maxTtlSeconds);
  const facts = (
    <>
      <ComputeProviderIcon
        provider={entry.provider}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <SharedTooltipTrigger
        onlyWhenTruncated
        render={
          <span className="min-w-0 flex-1 truncate text-sm font-medium @min-[44rem]/provider:w-48 @min-[44rem]/provider:flex-none @min-[44rem]/provider:shrink" />
        }
        label={title}
      >
        {title}
      </SharedTooltipTrigger>
      {problem ? (
        <span className="w-full min-w-0 ps-6 text-sm text-destructive @min-[44rem]/provider:w-auto @min-[44rem]/provider:flex-1 @min-[44rem]/provider:truncate @min-[44rem]/provider:ps-0">
          {problem}
        </span>
      ) : (
        <span className="flex w-full min-w-0 flex-wrap gap-x-4 ps-6 text-sm text-muted-foreground empty:hidden @min-[44rem]/provider:w-auto @min-[44rem]/provider:flex-1 @min-[44rem]/provider:flex-nowrap @min-[44rem]/provider:ps-0">
          {setup ? (
            <span
              className={cn(
                "min-w-0 @min-[44rem]/provider:flex-1",
                // Its price ends with who pays, which has to stay readable.
                entry.lent ? "wrap-anywhere" : "@min-[44rem]/provider:truncate",
                usedUp && "text-warning-foreground",
              )}
            >
              {entry.lent
                ? computeLentLabel(entry.lent, entry.name, m)
                : computeProviderCost(setup, m, usedUp)}
            </span>
          ) : null}
          <span className="shrink-0 truncate empty:hidden @min-[44rem]/provider:w-24 @min-[44rem]/provider:empty:block">
            {entry.running > 0 ? gt`${{ count: entry.running }} running` : null}
          </span>
        </span>
      )}
    </>
  );
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        "@container/provider border-b border-border/50 last:border-b-0",
        isDragging && "relative z-10 bg-background shadow-md",
      )}
    >
      <div className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-2 sm:px-4 @min-[44rem]/provider:flex-nowrap">
        {sortable ? (
          <button
            ref={setActivatorNodeRef}
            type="button"
            className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
            aria-label={gt`Reorder ${{ label: title }}`}
            {...attributes}
            {...listeners}
          >
            <GripVerticalIcon aria-hidden className="size-4" />
          </button>
        ) : null}
        {setup ? (
          <button
            type="button"
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 @min-[44rem]/provider:flex-nowrap rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={() => onOpenChange(!open)}
          >
            {facts}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 @min-[44rem]/provider:flex-nowrap">
            {facts}
          </div>
        )}
        {setup ? (
          <>
            {trouble === null || docker?.state || open ? null : (
              <span
                className={cn(
                  "order-last w-full @min-[44rem]/provider:order-none @min-[44rem]/provider:w-auto @min-[44rem]/provider:ps-0",
                  sortable ? "ps-14" : "ps-6",
                )}
              >
                {setsUpAgain ? (
                  <Button size="xs" variant="outline" onClick={() => onOpenChange(true)}>
                    {entry.state === "signed_out" ? gt`Sign in` : gt`Set up again`}
                  </Button>
                ) : entry.state === "signed_out" ||
                  entry.state === "needs_setting" ||
                  entry.state === "new_link" ? (
                  <Button size="xs" variant="outline" onClick={() => onOpenChange(true)}>
                    {entry.state === "needs_setting"
                      ? gt`Show command`
                      : entry.state === "new_link"
                        ? gt`Confirm…`
                        : setup.account?.by === "key"
                          ? gt`Replace key`
                          : gt`Sign in`}
                  </Button>
                ) : (
                  <CheckAgain {...props} />
                )}
              </span>
            )}
            <Switch
              aria-label={title}
              checked={entry.enabled}
              disabled={pending}
              onCheckedChange={(enabled) => save({ enabled })}
            />
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={open ? gt`Close ${{ label: title }}` : gt`Open ${{ label: title }}`}
              onClick={() => onOpenChange(!open)}
            >
              <ChevronDownIcon className={cn("transition-transform", !open && "-rotate-90")} />
            </Button>
          </>
        ) : null}
      </div>
      {planLeft ? (
        <p
          className={cn(
            "-mt-1.5 pe-4 pb-2.5 text-xs text-muted-foreground",
            sortable ? "ps-17 sm:ps-18" : "ps-9 sm:ps-10",
          )}
        >
          {planLeft}
        </p>
      ) : null}
      {error ? (
        <div className="px-4 pb-2">
          <ComputeError>{error}</ComputeError>
        </div>
      ) : null}
      {setup && open ? (
        <div id={panelId} className="px-1 pb-3 sm:ps-8">
          <ProviderEditor {...props} setup={setup} title={title} own={own} />
        </div>
      ) : null}
    </div>
  );
}

/** The row itself says whether that helped. */
function CheckAgain({ environmentId, entry }: RowProps) {
  const gt = useGT();
  const { testProvider } = useComputeProviderRequests(environmentId);
  const { pending, send } = useSandboxRequest();
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={pending}
      onClick={() => void send(testProvider({ adapterId: entry.adapterId }))}
    >
      {pending ? gt`Checking…` : gt`Check again`}
    </Button>
  );
}

function ProviderEditor({
  setup,
  title,
  own,
  ...props
}: RowProps & { readonly setup: Setup; readonly title: string; readonly own: boolean }) {
  const { compute, entry, environmentId, machine } = props;
  const gt = useGT();
  const m = useMessages();
  const overdue = computeOverdueLabel(entry, m);
  const { pending, error, save, offered, docker, setUpAgain } = useProviderChange(props);
  const [removing, setRemoving] = useState(false);
  const limits = compute.setup?.budget;
  const kind = compute.setup?.kinds.find(({ provider }) => provider === entry.provider);
  const paid = computeIsPaid(offered);
  const lending = entry.provider === COMPUTE_MACHINE;
  const hostName = useSandboxHostName(environmentId);
  const replaceable =
    lending && entry.enabled ? computeReplaceable(compute, environmentId, entry, m) : [];
  return (
    <>
      {overdue ? (
        <SettingsRow
          title={overdue}
          descriptionInline
          description={gt`T3 Code keeps asking ${{ provider: title }} to stop. Until it has, this can cost more than your limit.`}
        />
      ) : null}
      {entry.state === "new_link" ? (
        <SettingsRow
          title={gt`Is this still the same machine?`}
          descriptionInline
          description={computeNewLinkNote(hostName(entry.environmentId), m)}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => save({ newLink: true })}
            >
              {gt`Use the new link`}
            </Button>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Name`}
        control={
          <DraftInput
            size="sm"
            className="w-full @min-[32rem]/settings-row:w-56"
            aria-label={gt`Name`}
            disabled={pending}
            value={entry.name}
            onCommit={(name) => {
              if (name.trim() !== "") save({ name: name.trim() });
            }}
          />
        }
      />
      {entry.command ? (
        <SettingsRow
          title={gt`Run this on ${{ machine }}`}
          status={
            <code className="rounded-md border bg-code px-2 py-1 font-mono wrap-anywhere select-text">
              {entry.command}
            </code>
          }
          control={
            <>
              <MessageCopyButton
                text={entry.command}
                label={gt`Copy command`}
                size="icon-xs"
                variant="ghost"
              />
              <CheckAgain {...props} />
            </>
          }
        />
      ) : null}
      {docker && docker.state === null && canSetUpAgain(docker, entry.state) ? (
        <SettingsRow
          title={
            entry.state === "not_installed"
              ? gt`Install it again`
              : entry.state === "signed_out"
                ? gt`Sign in to Docker`
                : gt`Set up again`
          }
          status={
            <DockerSetupNotes
              machine={machine}
              installer={docker.installer}
              installed={entry.state !== "not_installed"}
              startsInSandbox={false}
              keepsBrowser={entry.state !== "not_installed"}
            />
          }
          control={
            <Button size="sm" disabled={pending} onClick={setUpAgain}>
              {entry.state === "not_installed"
                ? gt`Install`
                : entry.state === "signed_out"
                  ? gt`Sign in`
                  : gt`Set up again`}
            </Button>
          }
        />
      ) : null}
      {own && kind?.accounts ? (
        <AccountRow {...props} setup={setup} machineAccount={kind.machineAccount} />
      ) : null}
      {lending ? (
        <Lent entry={entry} />
      ) : (
        <>
          {entry.state === "not_allowed" ? (
            <SettingsRow
              title={computeProviderTrouble(entry, m)}
              status={<ComputeNotAllowed machine={hostName(entry.environmentId)} />}
            />
          ) : null}
          <SettingsRow title={gt`Sizes`}>
            <ComputeSizesField
              sizes={computeSizeChoices(offered, setup.sizes)}
              disabled={pending}
              onChange={(sizes) => save({ sizes: computeChosenSizes(sizes) })}
            />
          </SettingsRow>
        </>
      )}
      <SettingsRow
        title={gt`Create without asking`}
        descriptionInline
        description={
          lending
            ? gt`Any thread in Auto or Full access may create sandboxes there, inside that machine's limits.`
            : gt`Any thread in Auto or Full access may create these sizes, inside the limits.`
        }
        control={
          <Switch
            aria-label={gt`Create without asking`}
            checked={setup.createWithoutAsking}
            disabled={pending}
            onCheckedChange={(createWithoutAsking) => save({ createWithoutAsking })}
          />
        }
      />
      {replaceable.length > 0 ? (
        <SettingsRow
          title={gt`Replaces`}
          descriptionInline
          description={gt`Turns off ${{ providers: replaceable.map((one) => one.title).join(", ") }} here. What was spent moves along and counts under the limit of ${{ machine: title }}.`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => save({ replaces: replaceable.map(({ adapterId }) => adapterId) })}
            >
              {pending ? gt`Moving…` : gt`Turn off and move`}
            </Button>
          }
        />
      ) : null}
      {paid && limits ? (
        <CapRow
          key={`${setup.capMicros}:${setup.monthlyFromMs}`}
          setup={setup}
          limits={limits}
          pending={pending}
          onSave={save}
        />
      ) : null}
      {setup.extraStarts && limits ? (
        <ExtraStartsRow
          extraStarts={setup.extraStarts}
          pending={pending}
          onSave={(extraStarts) => save({ extraStarts })}
        />
      ) : null}
      <div className="flex flex-col items-start gap-2 px-3 pt-2 sm:px-4">
        <ComputeError>{error}</ComputeError>
        <Button
          size="sm"
          variant="ghost-destructive"
          className="-ms-2.5"
          disabled={pending}
          onClick={() => setRemoving(true)}
        >
          <T>Remove…</T>
        </Button>
      </div>
      {removing ? (
        <RemoveDialog {...props} setup={setup} title={title} onClose={() => setRemoving(false)} />
      ) : null}
    </>
  );
}

/** What a linked machine lends, each with its lowest price or what is wrong with it. */
function Lent({ entry: { name, lent } }: { readonly entry: ComputeProviderEntry }) {
  const gt = useGT();
  const m = useMessages();
  if (!lent) return null;
  if (!lent.allowed)
    return <SettingsRow title={gt`Providers`} status={<ComputeNotAllowed machine={name} />} />;
  return (
    <SettingsRow
      title={gt`Providers`}
      status={
        lent.providers.length === 0 ? (
          gt`None there has Create without asking on.`
        ) : (
          <ul className="grid gap-1">
            {lent.providers.map((one) => (
              <li key={`${one.provider}:${one.name}`}>
                {computeProviderTitle(one, m)}
                {" · "}
                {one.enabled
                  ? (computeProviderTrouble(one, m) ??
                    computeLentPrice([one.hourlyMicros], name, m))
                  : gt({ context: "a provider that is turned off" })`Off`}
              </li>
            ))}
          </ul>
        )
      }
    />
  );
}

function RemoveDialog({
  setup,
  title,
  onClose,
  ...props
}: RowProps & {
  readonly setup: Setup;
  readonly title: string;
  readonly onClose: () => void;
}) {
  const { environmentId, entry, machine } = props;
  const gt = useGT();
  const m = useMessages();
  const { pending, error, send, requests } = useProviderChange(props);
  const [unsaved, setUnsaved] = useState<ReturnType<typeof computeUnsavedOf>>(null);
  const [overdue, setOverdue] = useState<ReturnType<typeof computeOverdueOf>>(null);
  const [agreed, setAgreed] = useState<ComputeRemoveAnswers>({});
  const running = entry.running > 0;
  const remove = async () => {
    const answers = computeRemoveAnswers(agreed, unsaved, overdue);
    setUnsaved(null);
    setOverdue(null);
    const result = await send(
      requests.removeProvider({
        adapterId: entry.adapterId,
        expectedRevision: setup.revision,
        stopRunning: running,
        ...answers,
      }),
      onClose,
    );
    if (result._tag !== "Failure") return;
    const failure = squashAtomCommandFailure(result);
    const asked = computeUnsavedOf(failure);
    const asksOverdue = computeOverdueOf(failure);
    setUnsaved(asked);
    setOverdue(asksOverdue);
    // A yes counts for the questions of one removal, not for a later try.
    setAgreed(asked || asksOverdue ? answers : {});
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{gt`Remove ${{ provider: title }}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {overdue ? computeOverdueNote(overdue, title, m) : computeRemoveNote(entry, machine, m)}
          </AlertDialogDescription>
          {unsaved ? (
            <UnsavedThreads environmentId={environmentId} unsaved={unsaved} />
          ) : overdue ? null : (
            <ComputeError>{error}</ComputeError>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={pending} onClick={() => void remove()}>
            {pending
              ? running
                ? gt`Stopping…`
                : gt`Removing…`
              : unsaved
                ? gt`Remove without saving`
                : overdue
                  ? computeOverdueConfirm(overdue, m)
                  : running
                    ? gt`Stop them and remove`
                    : gt`Remove`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** Who the provider is signed in as, a test of it, and the way to another key or account. */
function AccountRow({
  setup,
  machineAccount,
  ...props
}: RowProps & { readonly setup: Setup; readonly machineAccount: string | undefined }) {
  const { entry } = props;
  const { account } = setup;
  const byKey = account?.by === "key";
  const gt = useGT();
  const m = useMessages();
  const signedOut = entry.state === "signed_out";
  const [signIn, setSignIn] = useState<ComputeSignIn | null>(signedOut ? COMPUTE_EMPTY_KEY : null);
  const { pending, error, save, send, requests, clear } = useProviderChange(props, signIn?.by);
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);
  const start = (next: ComputeSignIn | null) => {
    setSignIn(next);
    setCheck(null);
    clear();
  };
  const submit = () => {
    if (!signIn || pending) return;
    save({ account: signIn }, ({ providers }) => {
      setSignIn(null);
      setCheck(
        providers.find(({ adapterId }) => adapterId === entry.adapterId)?.setup?.check ?? null,
      );
    });
  };
  return (
    <SettingsRow
      title={gt`Account`}
      status={
        signedOut ? (
          <span className="text-destructive">
            {[account?.name, computeProviderTrouble(entry, m)].filter(Boolean).join(" · ")}
          </span>
        ) : (
          computeAccountLabel(setup, m)
        )
      }
      control={
        signIn === null ? (
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => {
                setCheck(null);
                void send(requests.testProvider({ adapterId: entry.adapterId }), setCheck);
              }}
            >
              {pending ? gt`Testing…` : gt({ context: "button, try an account" })`Test`}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => start(COMPUTE_EMPTY_KEY)}
            >
              {byKey ? gt`Replace` : gt`Change`}
            </Button>
          </>
        ) : null
      }
    >
      {signIn || check || error ? (
        <div className="flex flex-col gap-3 pt-2 pb-2">
          {signIn ? (
            <ComputeSignInField
              provider={entry.provider}
              machineAccount={machineAccount}
              value={signIn}
              disabled={pending}
              onChange={(next) => {
                setSignIn(next);
                clear();
              }}
              onSubmit={submit}
            />
          ) : null}
          <ComputeError>{error}</ComputeError>
          {check ? <ComputeCheckResult check={check} /> : null}
          {signIn ? (
            <div className="flex gap-2">
              <Button size="sm" disabled={pending || !computeSignInReady(signIn)} onClick={submit}>
                {pending
                  ? gt`Trying the account…`
                  : gt({ context: "button, save an API key or account" })`Save`}
              </Button>
              {signedOut ? null : (
                <Button
                  size="sm"
                  variant="ghost-muted"
                  disabled={pending}
                  onClick={() => start(null)}
                >
                  <T>Cancel</T>
                </Button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

/** Starts past the plan's, which cost money of their own. */
function ExtraStartsRow({
  extraStarts: { limits, usedMicros },
  pending,
  onSave,
}: {
  readonly extraStarts: NonNullable<Setup["extraStarts"]>;
  readonly pending: boolean;
  readonly onSave: (next: ComputeExtraStartLimits | null) => void;
}) {
  const gt = useGT();
  const used = formatMicros(usedMicros);
  const amount = (
    label: string,
    micros: number,
    least: 0 | 1,
    onAmount: (next: number) => void,
  ) => (
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground">{label}</span>
      <ComputePriceInput
        label={label}
        micros={micros}
        min={least}
        disabled={pending}
        onCommit={(next) => {
          if (next !== null && next !== micros) onAmount(next);
        }}
      />
    </div>
  );
  return (
    <SettingsRow
      title={gt`Use extra starts that cost money`}
      descriptionInline
      description={gt`When the plan has no starts left, new sandboxes are paid from the wallet of this account. While that is possible, agents’ tasks also use the last starts of the day, which T3 Code otherwise keeps for your own threads.`}
      status={
        limits
          ? gt`${{ used }} of ${{ cap: formatMicros(limits.capMicros) }} spent this month`
          : usedMicros > 0
            ? gt`${{ used }} spent this month`
            : null
      }
      control={
        <Switch
          aria-label={gt`Use extra starts that cost money`}
          checked={limits !== null}
          disabled={pending}
          onCheckedChange={(on) => onSave(on ? COMPUTE_FIRST_EXTRA_STARTS : null)}
        />
      }
    >
      {limits ? (
        <div className="flex flex-wrap gap-x-6 gap-y-2 pt-2 pb-2 text-sm">
          {amount(gt`Most for one start`, limits.maxMicros, 1, (maxMicros) =>
            onSave({ ...limits, maxMicros }),
          )}
          {amount(gt`Most for a month`, limits.capMicros, 0, (capMicros) =>
            onSave({ ...limits, capMicros }),
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function CapRow({
  setup: { capMicros, monthlyFromMs, renewsAtMs },
  limits,
  pending,
  onSave,
}: {
  readonly setup: Setup;
  readonly limits: ComputeBudget;
  readonly pending: boolean;
  readonly onSave: (
    change: Pick<ComputeProviderSave, "monthlyFromMs"> & {
      readonly capMicros: number | null;
      readonly total: ComputeProviderSave["total"];
    },
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const saved =
    capMicros === undefined ? "" : computeAmountText(capMicros / COMPUTE_MICROS, locale);
  const [draft, setDraft] = useState(saved);
  const savedMonthly = monthlyFromMs !== undefined;
  const [monthly, setMonthly] = useState(savedMonthly);
  const none = draft.trim() === "";
  const next = none ? null : computeAmount(draft, locale, COMPUTE_MICROS, 0);
  const invalid = !none && next === null;
  const total = draft === saved ? undefined : computeNewTotal(limits, next, now);
  return (
    <SettingsRow
      title={gt`Spend at most`}
      status={computeCapNote(
        limits,
        total,
        now,
        formatLastDay,
        m,
        monthly ? renewsAtMs : undefined,
      )}
      control={
        <form
          className="flex flex-wrap items-center gap-2 text-sm @min-[32rem]/settings-row:justify-end"
          onSubmit={(event) => {
            event.preventDefault();
            if (!invalid && !pending)
              onSave({
                capMicros: next,
                total,
                ...(monthly !== savedMonthly && {
                  monthlyFromMs: monthly ? computeMonthStart(limits, now) : null,
                }),
              });
          }}
        >
          $
          <ComputeAmountInput
            label={gt`Spend at most, in dollars`}
            value={draft}
            invalid={invalid}
            reason={gt`Type an amount`}
            onChange={setDraft}
          />
          {/* Without a month of its own it follows the total, which may be monthly itself. */}
          {none || (limits.monthlyFromMs !== undefined && !savedMonthly) ? null : (
            <ComputePeriodSelect
              once={
                limits.monthlyFromMs === undefined
                  ? gt`until ${{ day: formatLastDay((total ?? limits.policy).endsAtMs) }}`
                  : gt({ context: "how long a limit lasts" })`with everything`
              }
              monthly={monthly}
              disabled={pending}
              onChange={setMonthly}
            />
          )}
          {draft !== saved || (!none && monthly !== savedMonthly) ? (
            <Button type="submit" size="xs" disabled={invalid || pending}>
              <T context="button, save a changed limit">Save</T>
            </Button>
          ) : null}
        </form>
      }
    />
  );
}
