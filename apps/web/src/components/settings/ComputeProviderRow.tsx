import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { computeUnsavedOf } from "@t3tools/client-runtime/state/compute";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  COMPUTE_MICROS,
  type ComputeProviderSave,
  type ComputeSignIn,
  computeCapNote,
  computeChosenSizes,
  computeNewTotal,
  computeOfferedSizes,
  computeProviderChange,
  computeProviderCost,
  computeProviderFailureCopy,
  computeProviderTitle,
  computeProviderTrouble,
  computeSizeChoices,
} from "@t3tools/client-runtime/state/compute-providers";
import type {
  ComputeBudgetPolicy,
  ComputeProviderCheck,
  ComputeProviderEntry,
  ComputeProviders,
  ComputeSetup,
  EnvironmentId,
  ThreadId,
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
  ComputeProviderIcon,
  ComputeSignInField,
  ComputeSizesField,
  ComputeCheckResult,
  emptyKey,
  signInReady,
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
  const title = own
    ? name
    : gt`${{ provider: name }} on ${{ machine: hostName(entry.environmentId) }}`;
  const trouble = computeProviderTrouble(entry, m);
  const setsUpAgain = canSetUpAgain(docker, entry.state);
  const facts = (
    <>
      <ComputeProviderIcon
        provider={entry.provider}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <SharedTooltipTrigger
        render={
          <span className="min-w-0 flex-1 truncate text-sm font-medium @min-[34rem]/provider:w-60 @min-[34rem]/provider:flex-none @min-[34rem]/provider:shrink" />
        }
        label={title}
      >
        {title}
      </SharedTooltipTrigger>
      {trouble ? (
        <span className="w-full min-w-0 ps-6 text-sm text-destructive @min-[34rem]/provider:w-auto @min-[34rem]/provider:flex-1 @min-[34rem]/provider:truncate @min-[34rem]/provider:ps-0">
          {trouble}
        </span>
      ) : (
        <span className="flex w-full min-w-0 flex-wrap gap-x-4 ps-6 text-sm text-muted-foreground empty:hidden @min-[34rem]/provider:w-auto @min-[34rem]/provider:flex-1 @min-[34rem]/provider:flex-nowrap @min-[34rem]/provider:ps-0">
          {setup ? (
            <span className="min-w-0 @min-[34rem]/provider:flex-1 @min-[34rem]/provider:truncate">
              {computeProviderCost(setup, m)}
            </span>
          ) : null}
          <span className="shrink-0 truncate empty:hidden @min-[34rem]/provider:w-24 @min-[34rem]/provider:empty:block">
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
      <div className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-2 sm:px-4 @min-[34rem]/provider:flex-nowrap">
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
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 @min-[34rem]/provider:flex-nowrap rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={() => onOpenChange(!open)}
          >
            {facts}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 @min-[34rem]/provider:flex-nowrap">
            {facts}
          </div>
        )}
        {setup ? (
          <>
            {trouble === null || docker?.state || open ? null : (
              <span
                className={cn(
                  "order-last w-full @min-[34rem]/provider:order-none @min-[34rem]/provider:w-auto @min-[34rem]/provider:ps-0",
                  sortable ? "ps-14" : "ps-6",
                )}
              >
                {setsUpAgain ? (
                  <Button size="xs" variant="outline" onClick={() => onOpenChange(true)}>
                    {entry.state === "signed_out" ? gt`Sign in` : gt`Set up again`}
                  </Button>
                ) : entry.state === "signed_out" || entry.state === "needs_setting" ? (
                  <Button size="xs" variant="outline" onClick={() => onOpenChange(true)}>
                    {entry.state === "needs_setting"
                      ? gt`Show command`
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
  const { compute, entry, machine } = props;
  const gt = useGT();
  const { pending, error, save, offered, docker, setUpAgain } = useProviderChange(props);
  const [removing, setRemoving] = useState(false);
  const limits = compute.setup?.budget?.policy;
  const kind = compute.setup?.kinds.find(({ provider }) => provider === entry.provider);
  const paid = offered.some(({ hourlyMicros }) => hourlyMicros !== 0);
  return (
    <>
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
      <SettingsRow title={gt`Sizes`}>
        <ComputeSizesField
          sizes={computeSizeChoices(offered, setup.sizes)}
          disabled={pending}
          onChange={(sizes) => save({ sizes: computeChosenSizes(sizes) })}
        />
      </SettingsRow>
      <SettingsRow
        title={gt`Create without asking`}
        description={gt`Any thread in Auto or Full access may create these sizes, inside the limits.`}
        control={
          <Switch
            aria-label={gt`Create without asking`}
            checked={setup.createWithoutAsking}
            disabled={pending}
            onCheckedChange={(createWithoutAsking) => save({ createWithoutAsking })}
          />
        }
      />
      {paid && limits ? (
        <CapRow
          key={setup.capMicros}
          capMicros={setup.capMicros ?? null}
          limits={limits}
          pending={pending}
          onSave={(capMicros, total) => save({ capMicros, total })}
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
  const running = entry.running > 0;
  const remove = async (withoutSaving?: readonly ThreadId[]) => {
    setUnsaved(null);
    const result = await send(
      requests.removeProvider({
        adapterId: entry.adapterId,
        expectedRevision: setup.revision,
        stopRunning: running,
        ...(withoutSaving && { withoutSaving }),
      }),
      onClose,
    );
    if (result._tag === "Failure") setUnsaved(computeUnsavedOf(squashAtomCommandFailure(result)));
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
            {running
              ? gt`${plural({ count: entry.running }, { one: part`${{ count: entry.running }} sandbox still runs there.`, other: part`${{ count: entry.running }} sandboxes still run there.` })}`
              : setup.account?.by === "key"
                ? gt`Its API key is deleted from ${{ machine }}.`
                : gt`You can add it again at any time.`}
          </AlertDialogDescription>
          {unsaved ? (
            <UnsavedThreads environmentId={environmentId} unsaved={unsaved} />
          ) : (
            <ComputeError>{error}</ComputeError>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => void remove(unsaved?.map(({ threadId }) => threadId))}
          >
            {pending
              ? running
                ? gt`Stopping…`
                : gt`Removing…`
              : unsaved
                ? gt`Remove without saving`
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

function CapRow({
  capMicros,
  limits,
  pending,
  onSave,
}: {
  readonly capMicros: number | null;
  readonly limits: ComputeBudgetPolicy;
  readonly pending: boolean;
  readonly onSave: (capMicros: number | null, total: ComputeProviderSave["total"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const saved = capMicros === null ? "" : String(capMicros / COMPUTE_MICROS);
  const [draft, setDraft] = useState(saved);
  const none = draft.trim() === "";
  const next = none ? null : parseAmount(draft, COMPUTE_MICROS, 0);
  const invalid = !none && next === null;
  const total = computeNewTotal(limits, next, useNowMinuteMs());
  return (
    <SettingsRow
      title={gt`Spend at most`}
      status={computeCapNote(limits, total, formatLastDay, m)}
      control={
        <form
          className="flex items-center gap-2 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            if (!invalid && !pending) onSave(next, total);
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
          {draft !== saved ? (
            <Button type="submit" size="xs" disabled={invalid || pending}>
              <T context="button, save a changed limit">Save</T>
            </Button>
          ) : null}
        </form>
      }
    />
  );
}
