import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  computeOverdueOf,
  computeUnsavedOf,
  formatMicros,
} from "@t3tools/client-runtime/state/compute";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  COMPUTE_FIRST_EXTRA_STARTS,
  COMPUTE_MICROS,
  type ComputeProviderSave,
  type ComputeSignIn,
  computeCapNote,
  computeLentLabel,
  computeChosenSizes,
  computeMonthStart,
  computeNewTotal,
  computeOfferedSizes,
  computeOverdueLabel,
  computePlanLeft,
  computeProviderChange,
  computeProviderCost,
  computeProviderFailureCopy,
  computeProviderTitle,
  computeProviderTrouble,
  computeReplaceable,
  computeSizeChoices,
  computeSizePrice,
} from "@t3tools/client-runtime/state/compute-providers";
import {
  COMPUTE_MACHINE,
  type ComputeBudget,
  type ComputeExtraStartLimits,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type ComputeProviders,
  type ComputeRemoveProviderInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ChevronDownIcon, GripVerticalIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { useComputeProviderRequests } from "~/state/computeProviders";
import { useSandboxHostName } from "~/state/compute";
import { formatLastDay } from "~/timestampFormat";
import { parseAmount } from "../compute/sandbox.logic";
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
  ComputeProviderIcon,
  ComputeSignInField,
  ComputeSizesField,
  ComputeCheckResult,
  ComputeNotAllowed,
  emptyKey,
  signInReady,
} from "./ComputeProviderFields";
import { SettingsRow } from "./settingsLayout";

interface RowProps {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
  readonly entry: ComputeProviderEntry;
}
type Setup = NonNullable<ComputeProviderEntry["setup"]>;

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
  return {
    ...request,
    requests,
    offered,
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
  const { pending, error, save } = useProviderChange(props);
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
  const problem = trouble ?? computeOverdueLabel(entry, m);
  const planLeft = setup?.check ? computePlanLeft(setup.check, formatLastDay, m) : null;
  const facts = (
    <>
      <ComputeProviderIcon
        provider={entry.provider}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <SharedTooltipTrigger
        render={<span className="w-60 min-w-0 shrink truncate text-sm font-medium" />}
        label={title}
      >
        {title}
      </SharedTooltipTrigger>
      {problem ? (
        <span className="min-w-0 flex-1 truncate text-sm text-destructive">{problem}</span>
      ) : (
        <span className="flex min-w-0 flex-1 gap-x-4 text-sm text-muted-foreground">
          {setup ? (
            <span className="min-w-0 flex-1 truncate">
              {entry.lent ? computeLentLabel(entry.lent, m) : computeProviderCost(setup, m)}
            </span>
          ) : null}
          <span className="w-24 shrink-0 truncate">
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
        "border-b border-border/50 last:border-b-0",
        isDragging && "relative z-10 bg-background shadow-md",
      )}
    >
      <div className="flex min-h-12 items-center gap-2 px-3 py-2 sm:px-4">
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
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={() => onOpenChange(!open)}
          >
            {facts}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">{facts}</div>
        )}
        {setup ? (
          <>
            {open || trouble === null ? null : entry.state === "signed_out" ||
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
  const { pending, error, save, offered } = useProviderChange(props);
  const [removing, setRemoving] = useState(false);
  const limits = compute.setup?.budget;
  const kind = compute.setup?.kinds.find(({ provider }) => provider === entry.provider);
  const paid = offered.some(({ hourlyMicros }) => hourlyMicros !== 0);
  const lending = entry.provider === COMPUTE_MACHINE;
  const hostName = useSandboxHostName(environmentId);
  const replaceable =
    lending && entry.enabled ? computeReplaceable(compute, environmentId, entry, m) : [];
  return (
    <>
      {overdue ? (
        <SettingsRow
          title={overdue}
          description={gt`T3 Code keeps asking ${{ provider: title }} to stop. Until it has, this can cost more than your limit.`}
        />
      ) : null}
      {entry.state === "new_link" ? (
        <SettingsRow
          title={gt`Is this still the same machine?`}
          description={gt`${{ machine: hostName(entry.environmentId) }} was linked again after its earlier link had ended. Once you confirm, new sandboxes are made there again, with a copy of the project.`}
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
        <Button size="sm" variant="ghost-destructive" onClick={() => setRemoving(true)}>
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
                  ? (computeProviderTrouble(one, m) ?? computeSizePrice(one.hourlyMicros, m))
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
  const { pending, error, send, requests } = useProviderChange(props);
  const [unsaved, setUnsaved] = useState<ReturnType<typeof computeUnsavedOf>>(null);
  const [overdue, setOverdue] = useState<ReturnType<typeof computeOverdueOf>>(null);
  const [agreed, setAgreed] = useState<
    Pick<ComputeRemoveProviderInput, "withoutSaving" | "overdueGone">
  >({});
  const running = entry.running > 0;
  const sandboxes = overdue?.map(({ name }) => name).join(", ");
  const listed = overdue?.some((one) => one.listed);
  const remove = async () => {
    const answers = {
      ...agreed,
      ...(unsaved && { withoutSaving: unsaved.threads.map(({ threadId }) => threadId) }),
      ...(overdue && {
        overdueGone: [...(agreed.overdueGone ?? []), ...overdue.map(({ targetId }) => targetId)],
      }),
    };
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
            {listed
              ? gt`${{ provider: title }} still lists ${{ sandboxes }} as running, although its time is up. Stop it there first. After this, T3 Code can’t stop it.`
              : overdue
                ? gt`T3 Code couldn’t see that these sandboxes have stopped: ${{ sandboxes }}. Check at ${{ provider: title }} that none of them runs. After this, T3 Code can’t stop them.`
                : running
                  ? gt`${plural({ count: entry.running }, { one: part`${{ count: entry.running }} sandbox still runs there.`, other: part`${{ count: entry.running }} sandboxes still run there.` })}`
                  : setup.account?.by === "key"
                    ? gt`Its API key is deleted from ${{ machine }}.`
                    : gt`You can add it again at any time.`}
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
                : listed
                  ? gt`Remove anyway`
                  : overdue
                    ? gt`None runs, remove`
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
  setup: { account = { by: "machine" } },
  machineAccount,
  ...props
}: RowProps & { readonly setup: Setup; readonly machineAccount: string | undefined }) {
  const { entry } = props;
  const gt = useGT();
  const m = useMessages();
  const signedOut = entry.state === "signed_out";
  const [signIn, setSignIn] = useState<ComputeSignIn | null>(signedOut ? emptyKey : null);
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
            {[account.name, computeProviderTrouble(entry, m)].filter(Boolean).join(" · ")}
          </span>
        ) : (
          [account.name, account.by === "key" ? gt`API key saved` : gt`This machine's sign-in`]
            .filter(Boolean)
            .join(" · ")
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
              onClick={() => start(account.by === "key" ? emptyKey : { by: "machine" })}
            >
              {account.by === "key" ? gt`Replace` : gt`Change`}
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
              <Button size="sm" disabled={pending || !signInReady(signIn)} onClick={submit}>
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
    <label className="flex items-center gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex items-center gap-1.5">
        $
        <DraftInput
          size="sm"
          className="w-20"
          inputMode="decimal"
          disabled={pending}
          value={String(micros / COMPUTE_MICROS)}
          onCommit={(text) => {
            const next = parseAmount(text, COMPUTE_MICROS, least);
            if (next !== null && next !== micros) onAmount(next);
          }}
        />
      </span>
    </label>
  );
  return (
    <SettingsRow
      title={gt`Use extra starts that cost money`}
      description={gt`When the plan has no starts left, new sandboxes are paid from the wallet of this account.`}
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
  const now = useNowMinuteMs();
  const saved = capMicros === undefined ? "" : String(capMicros / COMPUTE_MICROS);
  const [draft, setDraft] = useState(saved);
  const savedMonthly = monthlyFromMs !== undefined;
  const [monthly, setMonthly] = useState(savedMonthly);
  const none = draft.trim() === "";
  const next = none ? null : parseAmount(draft, COMPUTE_MICROS, 0);
  const invalid = !none && next === null;
  const total = computeNewTotal(limits, next, now);
  return (
    <SettingsRow
      title={gt`Spend at most`}
      status={computeCapNote(limits, total, formatLastDay, m, monthly ? renewsAtMs : undefined)}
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
