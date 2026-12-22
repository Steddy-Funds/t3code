import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_APPROVAL_NOTE,
  COMPUTE_NOT_SAVED,
  computeActions,
  computeApprovalFiles,
  computeLeftOutFile,
  computeMoving,
  computeProviderName,
  computeShortName,
  computeWithheldLabel,
  formatMicros,
  grantableTargets,
  sameComputeTarget,
} from "@t3tools/client-runtime/state/compute";
import { computeTargetStatusLabel } from "@t3tools/client-runtime/state/compute-fleet";
import { computeMoveNote, computeSwitchCost } from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeEligibility,
  ComputeHold,
  ComputeInventory,
  ComputeMoveTo,
  ComputeReturnResult,
  ComputeSandboxTarget,
  ComputeSnapshotPage,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  computeAdminAtom,
  computeEnvironment,
  computeReturnAtom,
  type openSandboxDialog,
  sandboxDialog,
  useSandboxHostName,
  useSandboxSettingsId,
} from "~/state/compute";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp, formatDayAwareTimestamp } from "~/timestampFormat";
import { DialogWindow } from "../DialogWindow";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { GrantForm, type GrantPreset, SandboxAccess } from "./SandboxAccess";
import { SandboxCommits } from "./SandboxCommits";
import { CreateSandboxForm, ReserveSandboxForm } from "./SandboxSpend";
import { newSandboxes, takesNew } from "./sandbox.logic";
import { SandboxStart, useSandboxStart } from "./SandboxStart";
import {
  SandboxMoveActions,
  SandboxNote,
  SandboxState,
  SaveToo,
  useSandboxSnapshot,
  useSandboxSwitch,
  useSandboxTime,
  useSaveProblem,
} from "./SandboxStatus";
import { SandboxTargets } from "./SandboxTargets";
import { Fact, SandboxName, SandboxView } from "./SandboxView";
import { useSandboxCapture, useSandboxRequest } from "./useSandboxRequest";

type Step =
  | { readonly kind: "overview" }
  | { readonly kind: "access" }
  | { readonly kind: "grant"; readonly preset: GrantPreset }
  | { readonly kind: "reserve"; readonly option: ComputeEligibility; readonly back: Step }
  | { readonly kind: "stop"; readonly option: ComputeEligibility }
  | { readonly kind: "create"; readonly back: Step }
  | {
      readonly kind: "approve";
      readonly exceptions: ComputeCaptureExceptions;
      readonly back: Step;
    }
  | { readonly kind: "move" }
  | { readonly kind: "return" }
  | { readonly kind: "commits" };

interface StepProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly go: (step: Step) => void;
  readonly onClose: () => void;
}
type BoundProps = StepProps & { readonly binding: ComputeBinding };

export function SandboxDialogHost() {
  const request = useAtomValue(sandboxDialog.atom);
  if (request === null) return null;
  const close = () => sandboxDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <SandboxDialog
        threadRef={request.threadRef}
        initial={request.step ?? "overview"}
        onClose={close}
      />
    </DialogWindow>
  );
}

function SandboxDialog({
  threadRef,
  initial,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initial: NonNullable<Parameters<typeof openSandboxDialog>[1]> | "overview";
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const [step, setStep] = useState<Step>(
    typeof initial === "string" ? { kind: initial } : { ...initial, back: { kind: "overview" } },
  );
  const [created, setCreated] = useState<ComputeSandboxTarget | null>(null);
  const query = useEnvironmentQuery(
    computeEnvironment.binding({ environmentId, input: { threadId } }),
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        {query.data === null ? (
          <SandboxView
            title={gt`Run in a sandbox`}
            error={query.error}
            footer={
              query.error === null ? null : (
                <Button size="sm" onClick={query.refresh}>
                  <T>Try again</T>
                </Button>
              )
            }
          >
            {query.error === null ? <Spinner size="sm" /> : null}
          </SandboxView>
        ) : (
          <SandboxStep
            step={step}
            threadRef={threadRef}
            status={query.data}
            go={setStep}
            onClose={onClose}
            created={created}
            onCreated={setCreated}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function SandboxStep({
  step,
  created,
  onCreated,
  ...props
}: StepProps & {
  readonly step: Step;
  readonly created: ComputeSandboxTarget | null;
  readonly onCreated: (target: ComputeSandboxTarget) => void;
}) {
  const { status, threadRef, go } = props;
  const { binding } = status;
  const bringsWork = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const back = () => go({ kind: "overview" });
  switch (step.kind) {
    case "access":
      return (
        <SandboxAccess
          threadRef={threadRef}
          onBack={back}
          onGrant={() => go({ kind: "grant", preset: { kind: "sandbox" } })}
        />
      );
    case "grant":
      return <GrantForm threadRef={threadRef} preset={step.preset} onBack={back} />;
    case "reserve":
      return (
        <ReserveSandboxForm
          threadRef={threadRef}
          option={step.option}
          onBack={() => go(step.back)}
        />
      );
    case "stop":
      return <StopSandbox threadRef={threadRef} option={step.option} onBack={back} />;
    case "create":
      return (
        <CreateSandboxForm
          threadRef={threadRef}
          onBack={() => go(step.back)}
          onCreated={(target) => {
            onCreated(target);
            go(step.back);
          }}
          onGrant={(adapterId, product) =>
            go({ kind: "grant", preset: { kind: "create", adapterId, product } })
          }
        />
      );
  }
  // The thread can leave its sandbox from elsewhere while a step is open.
  if (binding === null) return <ChooseSandbox {...props} created={created} />;
  switch (step.kind) {
    case "overview":
      return <CurrentSandbox {...props} binding={binding} />;
    case "approve":
      return (
        <ApproveFiles {...props} binding={binding} exceptions={step.exceptions} back={step.back} />
      );
    case "move":
      return <MoveSandbox {...props} binding={binding} created={created} />;
    case "return":
      return bringsWork ? (
        <LeaveSandbox {...props} binding={binding} />
      ) : (
        <UnbindSandbox {...props} binding={binding} />
      );
    case "commits":
      return <SandboxCommits {...props} binding={binding} />;
  }
}

/** The running sandboxes the thread may use. The server lists only those that report now. */
function useTargets({ environmentId, threadId }: ScopedThreadRef) {
  return useEnvironmentQuery(computeEnvironment.targets({ environmentId, input: { threadId } }));
}

/** Sandboxes that have not answered yet. A new one is known before the inventory lists it. */
function startingTargets(
  inventory: ComputeInventory | null,
  created: ComputeSandboxTarget | null,
  ready: readonly ComputeEligibility[],
) {
  const known = (inventory?.items ?? []).map(({ target }) => target);
  if (created && !known.some((target) => sameComputeTarget(target, created))) known.push(created);
  return known.filter(
    (target) =>
      (target.status === "starting" ||
        (target.status === "running" && target.lastPingAtMs === null)) &&
      !ready.some((option) => sameComputeTarget(option.target, target)),
  );
}

/**
 * What the thread may move into, except the sandbox it is in, and which one is chosen. One it
 * reserved comes first, also on the way back from the step that reserved it.
 */
function useSandboxChoice(
  threadRef: ScopedThreadRef,
  { binding, holds = [] }: ComputeBindingStatus,
  created: ComputeSandboxTarget | null,
) {
  const { environmentId } = threadRef;
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const targets = useTargets(threadRef);
  const inventory = useEnvironmentQueryData(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const [picked, setPicked] = useState<string | null>(created?.targetId ?? null);

  const options = (targets.data ?? []).filter(
    ({ target }) => binding === null || !sameComputeTarget(target, binding.target),
  );
  const holdOn = (option: ComputeEligibility | undefined) =>
    holds.find(
      ({ kind, state, target }) =>
        kind === "exclusive" &&
        (state === "held" || state === "consumed") &&
        option !== undefined &&
        sameComputeTarget(target, option.target),
    );
  const chosen =
    options.find(({ target }) => target.targetId === picked) ?? options.find(holdOn) ?? options[0];
  const hold = holdOn(chosen);
  const starting = startingTargets(inventory, created, targets.data ?? []);
  const waits = starting.length > 0 && !targets.isPending;
  const checkAgain = useEffectEvent(targets.refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server again until a starting sandbox answers, which nothing announces
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => checkAgain(), 3000);
    return () => clearTimeout(timer);
  }, [waits]);
  return {
    admin,
    targets,
    inventory,
    options,
    chosen,
    picked,
    setPicked,
    hold,
    starting,
    // Using a metered sandbox spends money, so it starts with a reservation whose price was shown.
    // One made for another thread is paid for already.
    reserveFirst: chosen?.target.cost.kind === "metered" && !chosen.shared && hold === undefined,
  };
}

function ChooseSandbox({
  threadRef,
  status,
  go,
  onClose,
  created,
}: StepProps & { readonly created: ComputeSandboxTarget | null }) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const canBind = useAtomValue(computeEnvironment.bind.permissionAtom(environmentId));
  const hostName = useSandboxHostName(environmentId);
  const { admin, targets, inventory, options, chosen, setPicked, hold, starting, reserveFirst } =
    useSandboxChoice(threadRef, status, created);
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const others = grantableTargets(
    inventory,
    options.map(({ target }) => target),
  );
  const { source, field } = useSandboxStart(
    threadRef,
    chosen?.roots ?? [],
    status.revision === 0,
    chosen?.shared,
  );

  const use = () => {
    if (chosen === undefined || source === null) return;
    const { targetId, generation } = chosen.target;
    void send(
      bind({
        environmentId,
        input: {
          threadId,
          expectedRevision: status.revision,
          target: { targetId, generation },
          source,
          ...(hold ? { holdId: hold.holdId } : {}),
        },
      }),
      onClose,
    );
  };

  return (
    <SandboxView
      title={gt`Run in a sandbox`}
      description={
        <T>
          The agent&apos;s commands and file changes and this thread&apos;s terminals move to the
          sandbox. The conversation stays here.
        </T>
      }
      error={error ?? targets.error}
      footer={
        <>
          {admin ? (
            <Button variant="ghost" size="sm" onClick={() => go({ kind: "access" })}>
              <T context="noun, what a thread may use">Access</T>
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {chosen && reserveFirst ? (
            <ReserveFirst
              environmentId={environmentId}
              onClick={() => go({ kind: "reserve", option: chosen, back: { kind: "overview" } })}
            />
          ) : (
            <Button
              size="sm"
              disabled={!canBind || pending || chosen === undefined || source === null}
              onClick={use}
            >
              <T>Use this sandbox</T>
            </Button>
          )}
        </>
      }
    >
      {targets.data === null && targets.error === null ? (
        <Spinner size="sm" />
      ) : options.length > 0 ? (
        <>
          <SandboxTargets
            options={options}
            value={chosen?.target.targetId}
            onChange={setPicked}
            hostName={hostName}
          />
          {chosen ? <Folders roots={chosen.roots} /> : null}
          {chosen?.shared ? <SharedSandbox /> : null}
          {chosen &&
          !reserveFirst &&
          chosen.operations.some((op) => op === "lease" || op === "stop") ? (
            <div className="flex flex-wrap gap-2">
              {chosen.operations.includes("lease") && hold === undefined ? (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    go({ kind: "reserve", option: chosen, back: { kind: "overview" } })
                  }
                >
                  <T context="button that opens a step with the price">Reserve…</T>
                </Button>
              ) : null}
              {chosen.operations.includes("stop") ? (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => go({ kind: "stop", option: chosen })}
                >
                  <T context="button that opens a confirmation">Stop…</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          <SandboxStart {...field} />
        </>
      ) : targets.error === null && others.length === 0 && starting.length === 0 ? (
        <p>
          {admin
            ? gt`No sandbox is running.`
            : gt`No running sandbox is available to this thread. An administrator has to set one up or give it access.`}
        </p>
      ) : null}
      <StartingSandboxes starting={starting} hostName={hostName} />
      <Reservations threadRef={threadRef} status={status} />
      {others.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label={gt`Running, without access`}>
          {others.map(({ target }) => (
            <li key={target.targetId} className="flex items-center gap-3">
              <SandboxPlace target={target} hostName={hostName} />
              <Button
                variant="outline"
                size="xs"
                aria-label={gt`Give access to ${{ sandbox: computeShortName(target.name) }}`}
                onClick={() => go({ kind: "grant", preset: { kind: "sandbox", target } })}
              >
                <T>Give access…</T>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <CreateSandbox
        environmentId={environmentId}
        inventory={inventory}
        onCreate={() => go({ kind: "create", back: { kind: "overview" } })}
        onClose={onClose}
      />
    </SandboxView>
  );
}

function SharedSandbox() {
  return (
    <p>
      <T>
        This sandbox runs for another thread. Each thread has its own folder, but threads in one
        sandbox can read and change each other’s files.
      </T>
    </p>
  );
}

function ReserveFirst({
  environmentId,
  onClick,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClick: () => void;
}) {
  const allowed = useAtomValue(computeEnvironment.lease.permissionAtom(environmentId));
  return (
    <Button size="sm" disabled={!allowed} onClick={onClick}>
      <T context="button that opens a step with the price">Reserve…</T>
    </Button>
  );
}

function StartingSandboxes({
  starting,
  hostName,
}: {
  readonly starting: readonly ComputeSandboxTarget[];
  readonly hostName: (environmentId: EnvironmentId) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  if (starting.length === 0) return null;
  return (
    <ul className="flex flex-col gap-2" aria-label={gt`Starting sandboxes`}>
      {starting.map((target) => (
        <li key={target.targetId} role="status" className="flex items-center gap-3">
          <SandboxPlace target={target} hostName={hostName} />
          <Badge variant="secondary" size="sm">
            <Spinner size="xs" />
            {computeTargetStatusLabel("starting", m)}
          </Badge>
        </li>
      ))}
    </ul>
  );
}

/** For administrators only: nobody else gets an inventory. */
function CreateSandbox({
  environmentId,
  inventory,
  onCreate,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly inventory: ComputeInventory | null;
  readonly onCreate: () => void;
  readonly onClose: () => void;
}) {
  if (inventory === null) return null;
  return inventory.budget !== null && inventory.adapters.some(takesNew) ? (
    <div>
      <Button variant="outline" size="xs" onClick={onCreate}>
        <T>Create a sandbox…</T>
      </Button>
    </div>
  ) : (
    <SetUpFirst environmentId={environmentId} onClose={onClose} />
  );
}

function SandboxPlace({
  target,
  hostName,
}: {
  readonly target: ComputeSandboxTarget;
  readonly hostName: (environmentId: EnvironmentId) => string;
}) {
  const m = useMessages();
  return (
    <span className="flex min-w-0 flex-1 flex-col text-muted-foreground">
      <SandboxName name={target.name} />
      <span className="truncate text-xs">
        {computeProviderName(target.provider, m)} · {hostName(target.environmentId)}
      </span>
    </span>
  );
}

function SetUpFirst({
  environmentId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const view = useOwnerWindow();
  const hash = useSandboxSettingsId(environmentId);
  return (
    <p>
      <T>To create one, first turn on a provider and save spending limits.</T>{" "}
      <Link
        to="/settings/connections"
        hash={hash}
        className="underline"
        onClick={() => {
          if (view !== window) void window.desktopBridge?.revealWindow();
          onClose();
        }}
      >
        <T>Open Settings</T>
      </Link>
    </p>
  );
}

function Folders({ roots }: { readonly roots: readonly string[] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
      <Fact term={<T>Folders</T>}>
        {roots.map((root) => (
          <span key={root} className="block font-mono text-xs leading-5 wrap-anywhere">
            {root}
          </span>
        ))}
      </Fact>
    </dl>
  );
}

/** Everything the thread has reserved, also a sandbox it left or may no longer use. */
function Reservations({ threadRef, status }: Pick<StepProps, "threadRef" | "status">) {
  const holds = (status.holds ?? []).filter(
    ({ kind, state }) => kind === "exclusive" && state !== "released",
  );
  return holds.length === 0 ? null : <ReservationList threadRef={threadRef} holds={holds} />;
}

function ReservationList({
  threadRef,
  holds,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly holds: readonly ComputeHold[];
}) {
  const { environmentId } = threadRef;
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const targets = useTargets(threadRef);
  const inventory = useEnvironmentQueryData(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const known = [...(targets.data ?? []), ...(inventory?.items ?? [])];
  return holds.map((hold) => (
    <Reservation
      key={hold.holdId}
      threadRef={threadRef}
      hold={hold}
      name={known.find(({ target }) => sameComputeTarget(target, hold.target))?.target.name}
    />
  ));
}

function Reservation({
  threadRef: { environmentId, threadId },
  hold,
  name,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hold: ComputeHold;
  readonly name: string | undefined;
}) {
  const gt = useGT();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const release = useAtomCommand(computeEnvironment.release, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const until = formatDateTimeTimestamp(new Date(hold.expiresAtMs).toISOString(), format);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1">
          {name === undefined ? null : (
            <span className="block truncate font-medium">{computeShortName(name)}</span>
          )}
          {hold.reservedMicros > 0
            ? gt`Reserved until ${{ until }} for up to ${{ price: formatMicros(hold.reservedMicros) }}`
            : gt`Reserved until ${{ until }}`}
        </span>
        <Button
          variant="outline"
          size="xs"
          disabled={pending}
          onClick={() =>
            void send(release({ environmentId, input: { threadId, holdId: hold.holdId } }))
          }
        >
          <T context="verb, end a reservation">Release</T>
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CurrentSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  const hostName = useSandboxHostName(environmentId);
  const onApproval = (exceptions: ComputeCaptureExceptions) =>
    go({ kind: "approve", exceptions, back: { kind: "overview" } });
  const capture = useSandboxCapture({ threadRef, binding, onApproval });
  const problem = useSaveProblem(status);
  const connection = status.connection;
  const actions = computeActions(binding, connection);
  const moving = computeMoving(status);
  const note = computeMoveNote(status, hostName(environmentId), m);
  const change = useSandboxSwitch(threadRef, status);
  const formatTime = useSandboxTime();
  // A sandbox that never got ready holds no work yet, so the same one can be tried again.
  const retry =
    binding.state === "blocked" && binding.snapshotDigest === null && connection !== "stopped";
  return (
    <SandboxView
      title={status.targetName ? computeShortName(status.targetName) : gt`Sandbox`}
      error={capture.error ?? change.error}
      footer={
        <>
          {admin ? (
            <Button variant="ghost" size="sm" onClick={() => go({ kind: "access" })}>
              <T context="noun, what a thread may use">Access</T>
            </Button>
          ) : null}
          <Button size="sm" onClick={onClose}>
            <T context="button that closes the dialog">Done</T>
          </Button>
        </>
      }
    >
      <SandboxNote status={status} binding={binding} />
      {problem ? (
        <p role="status" className="text-warning-foreground">
          {problem}
        </p>
      ) : null}
      {note ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div role="status" className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium">{note.title}</span>
            <span className="text-muted-foreground wrap-anywhere">{note.detail}</span>
          </div>
          <SandboxMoveActions threadRef={threadRef} status={status} binding={binding} />
        </div>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        <Fact term={<T context="noun, the state something is in">Status</T>}>
          <SandboxState status={status} binding={binding} />
        </Fact>
        {status.targetName ? (
          <Fact term={<T context="noun, what something is called">Name</T>}>
            <span className="select-all">
              <Var>{status.targetName}</Var>
            </span>
          </Fact>
        ) : null}
        <Fact term={<T context="noun, the product that runs a sandbox">Provider</T>}>
          {computeProviderName(binding.provider, m, status.adapterName)}
        </Fact>
        <Fact term={<T>Runs on</T>}>{hostName(binding.environmentId)}</Fact>
        <Fact term={<T>Folders</T>}>
          {binding.roots.map((root) => (
            <span key={root} className="block font-mono text-xs leading-5">
              {root}
            </span>
          ))}
        </Fact>
        <Fact term={<T>Last snapshot</T>}>
          <LastSnapshot threadRef={threadRef} digest={binding.snapshotDigest} />
        </Fact>
        {status.leftOut ? (
          <Fact
            term={
              connection === "stopped" ? (
                <T context="about files that are gone">Lost</T>
              ) : (
                m(COMPUTE_NOT_SAVED)
              )
            }
          >
            <LeftOutFiles leftOut={status.leftOut} roots={binding.roots} />
            <SaveToo
              threadRef={threadRef}
              status={status}
              binding={binding}
              onApproval={onApproval}
            />
          </Fact>
        ) : null}
      </dl>
      <Reservations threadRef={threadRef} status={status} />
      {allowed && retry ? <TryAgain threadRef={threadRef} binding={binding} /> : null}
      {allowed ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!actions.has("capture") || capture.pending}
            onClick={() => void capture.save()}
          >
            <T>Take snapshot</T>
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={moving || !(actions.has("move") || actions.has("replace"))}
            onClick={() => go({ kind: "move" })}
          >
            <T>Move to another sandbox…</T>
          </Button>
          <Button variant="outline" size="sm" onClick={() => go({ kind: "return" })}>
            {gt`Return to ${{ machine: hostName(environmentId) }}…`}
          </Button>
        </div>
      ) : null}
      {change.allowed && binding.state === "bound" && !moving && !status.switching ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="min-w-0 flex-1 text-muted-foreground">
            {computeSwitchCost(status, hostName(environmentId), formatTime, m)}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={change.pending}
            onClick={() => change.switchTo("machine", { onDone: onClose })}
          >
            {gt`Switch to ${{ machine: hostName(environmentId) }}`}
          </Button>
        </div>
      ) : null}
    </SandboxView>
  );
}

function TryAgain({ threadRef, binding }: Pick<BoundProps, "threadRef" | "binding">) {
  const { source, field } = useSandboxStart(threadRef, binding.roots, binding.revision === 1);
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  return (
    <div className="flex flex-col items-start gap-3">
      <SandboxStart {...field} />
      <Button
        size="sm"
        disabled={pending || source === null}
        onClick={() => {
          if (source === null) return;
          void send(
            bind({
              environmentId: threadRef.environmentId,
              input: {
                threadId: binding.threadId,
                expectedRevision: binding.revision,
                target: binding.target,
                source,
              },
            }),
          );
        }}
      >
        <T>Try again</T>
      </Button>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function LastSnapshot({
  threadRef,
  digest,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly digest: ComputeBinding["snapshotDigest"];
}) {
  const gt = useGT();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const page = useSandboxSnapshot(threadRef, digest);
  if (digest === null) return gt({ context: "no snapshot was taken yet" })`None yet`;
  if (page === null) return digest.slice(0, 12);
  const { verifiedAtMs, pathCount } = page.snapshot;
  const at = formatDateTimeTimestamp(new Date(verifiedAtMs).toISOString(), format);
  return (
    <>
      {gt`${plural(
        { count: pathCount },
        {
          one: part`${{ at }}, ${{ count: pathCount }} changed file`,
          other: part`${{ at }}, ${{ count: pathCount }} changed files`,
        },
      )}`}
      <Withheld page={page} />
    </>
  );
}

function StopSandbox({
  threadRef: { environmentId, threadId },
  option: { target },
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly option: ComputeEligibility;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const stop = useAtomCommand(computeEnvironment.stop, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  return (
    <SandboxView
      title={gt`Stop ${{ sandbox: computeShortName(target.name) }}?`}
      error={error}
      onBack={onBack}
      footer={
        <Button
          variant="destructive"
          size="sm"
          disabled={pending}
          onClick={() =>
            void send(
              stop({
                environmentId,
                input: {
                  threadId,
                  target: { targetId: target.targetId, generation: target.generation },
                },
              }),
              onBack,
            )
          }
        >
          <T>Stop sandbox</T>
        </Button>
      }
    >
      <p>
        <T>No thread can use it afterwards. It cannot be started again from here.</T>
      </p>
    </SandboxView>
  );
}

/** Files with why each is not saved, below their folders where the thread has several. */
function LeftOutFiles({
  leftOut: { count, files },
  roots,
}: {
  readonly leftOut: ReturnType<typeof computeApprovalFiles>;
  readonly roots: readonly string[];
}) {
  const gt = useGT();
  const m = useMessages();
  const rest = count - files.length;
  return (
    <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto font-mono text-xs leading-5">
      {files.map((file) => (
        <li key={`${file.root}:${file.path}`} className="wrap-anywhere">
          {computeLeftOutFile(
            roots.length > 1
              ? { ...file, path: `${roots[file.root] ?? file.root}/${file.path}` }
              : file,
            m,
          )}
        </li>
      ))}
      {rest > 0 ? <li>{gt`and ${{ rest }} more`}</li> : null}
    </ul>
  );
}

function ApproveFiles({
  threadRef,
  status,
  binding,
  go,
  exceptions,
  back,
}: BoundProps & Omit<Extract<Step, { readonly kind: "approve" }>, "kind">) {
  const gt = useGT();
  const m = useMessages();
  const { pending, error, save } = useSandboxCapture({
    threadRef,
    binding,
    onSaved: () => go(back),
    // The files changed meanwhile, so the answer has to be given again.
    onApproval: (changed) => go({ kind: "approve", exceptions: changed, back }),
  });
  return (
    <SandboxView
      title={gt`Include these files in the snapshot?`}
      description={m(COMPUTE_APPROVAL_NOTE)}
      error={error}
      onBack={() => go(back)}
      footer={
        <Button size="sm" disabled={pending} onClick={() => void save(exceptions)}>
          <T>Include and take snapshot</T>
        </Button>
      }
    >
      <LeftOutFiles
        leftOut={computeApprovalFiles(exceptions, status.leftOut)}
        roots={binding.roots}
      />
    </SandboxView>
  );
}

function MoveSandbox({
  threadRef,
  status,
  binding,
  go,
  onClose,
  created,
}: BoundProps & { readonly created: ComputeSandboxTarget | null }) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const hostName = useSandboxHostName(environmentId);
  const {
    admin,
    targets,
    inventory,
    options,
    chosen,
    picked,
    setPicked,
    hold,
    starting,
    reserveFirst,
  } = useSandboxChoice(threadRef, status, created);
  const move = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const replace = useAtomCommand(computeEnvironment.replace, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [accepted, setAccepted] = useState(false);
  const { snapshotDigest, revision: bindingRevision } = binding;
  const { leftOut } = status;
  // While the sandbox answers, everything in it comes along. Otherwise only a snapshot is left.
  const planned = computeActions(binding, status.connection).has("move");
  const fresh = planned && inventory ? newSandboxes(inventory) : [];
  const madeNew =
    picked === null && hold === undefined ? fresh[0] : fresh.find(({ key }) => key === picked);
  const existing = madeNew ? undefined : chosen;
  const target = existing && {
    targetId: existing.target.targetId,
    generation: existing.target.generation,
  };
  const to: ComputeMoveTo | null = madeNew
    ? { kind: "new", adapterId: madeNew.adapter.adapterId }
    : target
      ? { kind: "sandbox", target }
      : null;
  const request = () => {
    if (planned)
      return (
        to &&
        move({
          environmentId,
          input: { threadId, bindingRevision, to, ...(leftOut ? { withoutFiles: leftOut } : {}) },
        })
      );
    return target && snapshotDigest !== null && accepted
      ? replace({
          environmentId,
          input: { threadId, bindingRevision, snapshotDigest, target, acceptRecoveryGap: true },
        })
      : null;
  };
  return (
    <SandboxView
      title={gt`Move to another sandbox`}
      description={
        planned ? (
          <T>
            The thread moves once no turn is running, with its files, commits, branches and stashes.
            Running commands and terminals end.
          </T>
        ) : (
          <T>The new sandbox starts from the last snapshot. Running commands and terminals end.</T>
        )
      }
      error={error ?? targets.error}
      onBack={() => go({ kind: "overview" })}
      footer={
        existing && reserveFirst ? (
          <ReserveFirst
            environmentId={environmentId}
            onClick={() => go({ kind: "reserve", option: existing, back: { kind: "move" } })}
          />
        ) : (
          <Button
            size="sm"
            disabled={
              pending ||
              (planned
                ? to === null || computeMoving(status)
                : target === undefined || snapshotDigest === null || !accepted)
            }
            onClick={() => {
              const sent = request();
              if (sent) void send(sent, onClose);
            }}
          >
            <T context="verb, move the thread to the chosen sandbox">Move</T>
          </Button>
        )
      }
    >
      {targets.data === null && targets.error === null ? (
        <Spinner size="sm" />
      ) : options.length > 0 || fresh.length > 0 ? (
        <>
          <SandboxTargets
            options={options}
            fresh={fresh}
            value={madeNew?.key ?? existing?.target.targetId}
            onChange={setPicked}
            hostName={hostName}
          />
          {existing?.shared ? <SharedSandbox /> : null}
        </>
      ) : targets.error === null && starting.length === 0 ? (
        <p>
          {admin ? (
            <T>No other sandbox is ready for this thread.</T>
          ) : (
            <T>
              No other running sandbox is available to this thread. An administrator has to set one
              up or give it access.
            </T>
          )}
        </p>
      ) : null}
      <StartingSandboxes starting={starting} hostName={hostName} />
      <CreateSandbox
        environmentId={environmentId}
        inventory={inventory}
        onCreate={() => go({ kind: "create", back: { kind: "move" } })}
        onClose={onClose}
      />
      {planned ? (
        <>
          <LeftBehind threadRef={threadRef} status={status} digest={snapshotDigest} />
          {leftOut ? (
            <div className="flex flex-col items-start gap-1">
              <p>
                <T>Not saved, so these don’t come along either:</T>
              </p>
              <LeftOutFiles leftOut={leftOut} roots={binding.roots} />
              <SaveToo
                threadRef={threadRef}
                status={status}
                binding={binding}
                onApproval={(exceptions) =>
                  go({ kind: "approve", exceptions, back: { kind: "move" } })
                }
              />
            </div>
          ) : null}
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4">
            <Fact term={<T>Last snapshot</T>}>
              <LastSnapshot threadRef={threadRef} digest={snapshotDigest} />
            </Fact>
          </dl>
          <p>
            <T>
              The current branch comes along, with its last 100 commits. So do other local branches
              and stashes.
            </T>
          </p>
          {leftOut ? (
            <div className="flex flex-col gap-1">
              <p>
                <T>Not in the snapshot, so these are lost too:</T>
              </p>
              <LeftOutFiles leftOut={leftOut} roots={binding.roots} />
            </div>
          ) : null}
          <label className="flex cursor-pointer items-start gap-2.5">
            <Checkbox
              className="mt-0.5"
              checked={accepted}
              onCheckedChange={(checked) => setAccepted(checked === true)}
            />
            <T>Lose the changes made since that snapshot</T>
          </label>
        </>
      )}
    </SandboxView>
  );
}

/** What a move leaves in the old sandbox, and what becomes of it. */
function LeftBehind({
  threadRef,
  status,
  digest,
}: Pick<BoundProps, "threadRef" | "status"> & {
  readonly digest: ComputeBinding["snapshotDigest"];
}) {
  const page = useSandboxSnapshot(threadRef, digest);
  return (
    <div className="flex flex-col gap-1">
      <p>
        {status.sharedWith?.length ? (
          <T>
            Files Git ignores and files that hold credentials don’t come along. This sandbox runs on
            while other threads use it.
          </T>
        ) : (
          <T>
            Files Git ignores and files that hold credentials don’t come along. They are lost when
            this sandbox stops after the move.
          </T>
        )}
      </p>
      {page ? <Withheld page={page} /> : null}
    </div>
  );
}

function Withheld({ page }: { readonly page: ComputeSnapshotPage }) {
  const m = useMessages();
  const { withheldCount } = page.snapshot;
  return withheldCount > 0 ? (
    <span className="block text-warning-foreground">
      {computeWithheldLabel(
        withheldCount,
        page.withheld.map(({ path }) => path),
        m,
      )}
    </span>
  ) : null;
}

/** The return on a server without `compute.return`: nothing comes along. */
function UnbindSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const count = status.work?.newCommits ?? 0;
  return (
    <SandboxView
      title={gt`Return to ${{ machine }}?`}
      error={error}
      onBack={() => go({ kind: "overview" })}
      footer={
        <Button
          size="sm"
          disabled={pending}
          onClick={() =>
            void send(
              unbind({ environmentId, input: { threadId, bindingRevision: binding.revision } }),
              onClose,
            )
          }
        >
          {gt`Return to ${{ machine }}`}
        </Button>
      }
    >
      {count > 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="min-w-0 flex-1">
            {gt`${plural({ count }, { one: part`${{ count }} commit stays in the sandbox.`, other: part`${{ count }} commits stay in the sandbox.` })}`}
          </span>
          <Button variant="outline" size="xs" onClick={() => go({ kind: "commits" })}>
            {status.work?.remote ? <T>Push them first</T> : <T>Get them first</T>}
          </Button>
        </div>
      ) : null}
      <p>
        {status.connection === "stopped"
          ? gt`The thread continues with its files on ${{ machine }}. Changes made in the sandbox don’t come along.`
          : gt`The thread continues with its files on ${{ machine }}. Files changed in the sandbox stay in the sandbox.`}
      </p>
    </SandboxView>
  );
}

function LeaveSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const machine = useSandboxHostName(environmentId)(environmentId);
  const ownWorktree = useQuietThreadShell(threadRef)?.worktreePath != null;
  const allowed = useAtomValue(computeEnvironment.returnToMachine.permissionAtom(environmentId));
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const returnToMachine = useAtomCommand(computeEnvironment.returnToMachine, {
    reportFailure: false,
  });
  const { pending, error, send } = useSandboxRequest();
  const input = { threadId, bindingRevision: binding.revision };
  const query = useEnvironmentQuery(computeEnvironment.commits({ environmentId, input }));
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  const [changes, setChanges] = useState(true);
  const [refused, setRefused] = useState<Exclude<
    ComputeReturnResult,
    { readonly kind: "returned" }
  > | null>(null);

  const found = refused?.kind === "problems" ? refused.commits : query.data;
  const clash = refused?.kind === "clash" ? refused : null;
  const stuck = found === null ? query.error !== null : found.problems.length > 0;
  const count = found?.commits.length ?? 0;
  const committed = found !== null && found.head !== found.base;
  const inOwn = ownWorktree && clash === null;
  const title = gt`Return to ${{ machine }}?`;

  const onReturned = (result: ComputeReturnResult) => {
    if (result.kind !== "returned") return setRefused(result);
    const { leftOut, withheldCount = 0 } = result;
    const count = (leftOut?.count ?? 0) + withheldCount;
    if (count) {
      const names = (leftOut?.files ?? []).map((file) => computeLeftOutFile(file, m));
      if (withheldCount)
        names.push(
          gt`${plural({ count: withheldCount }, { one: part`${{ count: withheldCount }} file with credentials`, other: part`${{ count: withheldCount }} files with credentials` })}`,
        );
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`${plural({ count }, { one: part`${{ count }} file stayed in the sandbox`, other: part`${{ count }} files stayed in the sandbox` })}`,
          description: names.join("\n"),
        }),
      );
    }
    onClose();
  };

  return (
    <SandboxView
      title={title}
      error={error}
      onBack={() => go({ kind: "overview" })}
      footer={
        stuck ? (
          <>
            {found === null ? (
              <Button variant="outline" size="sm" disabled={pending} onClick={query.refresh}>
                <T>Try again</T>
              </Button>
            ) : null}
            <Button
              size="sm"
              disabled={pending}
              onClick={() => void send(unbind({ environmentId, input }), onClose)}
            >
              <T>Return without them</T>
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            disabled={!allowed || pending || found === null}
            onClick={() =>
              void send(
                returnToMachine({
                  environmentId,
                  input: {
                    ...input,
                    changes,
                    ...(clash && { newWorktree: true }),
                    ...(found?.savedAtMs !== undefined && { fromLastSave: true }),
                  },
                }),
                onReturned,
              )
            }
          >
            {pending ? <Spinner size="xs" /> : null}
            {gt`Return to ${{ machine }}`}
          </Button>
        )
      }
    >
      {stuck ? (
        <Alert variant="error">
          <AlertTitle>
            <T>The sandbox’s work can’t come along</T>
          </AlertTitle>
          <AlertDescription>
            {found === null ? (
              query.error
            ) : (
              <Button variant="outline" size="xs" onClick={() => go({ kind: "commits" })}>
                <T>See why</T>
              </Button>
            )}
          </AlertDescription>
        </Alert>
      ) : found === null ? (
        <div role="status" aria-label={gt`Loading commits`} className="flex flex-col gap-2">
          <Skeleton className="h-5" />
          <Skeleton className="h-5" />
        </div>
      ) : (
        <>
          {clash ? (
            <Alert variant="warning">
              <AlertTitle>
                {clash.diverged
                  ? gt`The thread’s worktree has commits the sandbox doesn’t have`
                  : gt`${plural({ count: clash.count }, { one: part`${{ count: clash.count }} file in the thread’s worktree is in the way`, other: part`${{ count: clash.count }} files in the thread’s worktree are in the way` })}`}
              </AlertTitle>
              <AlertDescription>
                {clash.files.length ? (
                  <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto font-mono text-xs leading-5">
                    {clash.files.map((path) => (
                      <li key={path} className="wrap-anywhere">
                        <Var>{path}</Var>
                      </li>
                    ))}
                    {clash.count > clash.files.length ? (
                      <li>{gt`and ${{ rest: clash.count - clash.files.length }} more`}</li>
                    ) : null}
                  </ul>
                ) : null}
                <T>Nothing was changed. A new worktree keeps both.</T>
              </AlertDescription>
            </Alert>
          ) : null}
          {found.savedAtMs === undefined ? null : (
            <p className="text-muted-foreground">
              {gt`From the last saved files (${{ time: formatDayAwareTimestamp(new Date(found.savedAtMs).toISOString(), format, undefined, undefined, m) }})`}
            </p>
          )}
          <p>
            {inOwn
              ? count > 0
                ? gt`${plural({ count }, { one: part`${{ count }} commit comes along to the thread’s worktree.`, other: part`${{ count }} commits come along to the thread’s worktree.` })}`
                : gt`The thread continues in its worktree on ${{ machine }}.`
              : count > 0
                ? gt`${plural({ count }, { one: part`${{ count }} commit comes along as ${{ branch: found.branch }}, in a new worktree.`, other: part`${{ count }} commits come along as ${{ branch: found.branch }}, in a new worktree.` })}`
                : committed
                  ? gt`The thread continues on ${{ branch: found.branch }}, in a new worktree.`
                  : changes && found.uncommitted > 0
                    ? gt`The thread continues on ${{ machine }}.`
                    : gt`The thread continues with its files on ${{ machine }}.`}
          </p>
          {found.uncommitted > 0 ? (
            <label className="flex items-center gap-2">
              <Checkbox
                checked={changes}
                disabled={pending}
                onCheckedChange={(checked) => {
                  setChanges(checked);
                  setRefused(null);
                }}
              />
              {gt`${plural({ count: found.uncommitted }, { one: part`Take ${{ count: found.uncommitted }} uncommitted file along`, other: part`Take ${{ count: found.uncommitted }} uncommitted files along` })}`}
            </label>
          ) : null}
          <p className="text-muted-foreground">
            <T>
              Files Git ignores, other branches and stashes don’t come along. They are lost when the
              sandbox stops.
            </T>
            {page ? <Withheld page={page} /> : null}
          </p>
          {status.leftOut ? (
            <div className="flex flex-col gap-1">
              <p>
                <T>These files don’t come along either:</T>
              </p>
              <LeftOutFiles leftOut={status.leftOut} roots={binding.roots} />
            </div>
          ) : null}
        </>
      )}
    </SandboxView>
  );
}
