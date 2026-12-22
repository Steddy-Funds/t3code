import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_APPROVAL_NOTE,
  computeActions,
  computeApprovalFiles,
  computeLeftOutFile,
  computeMoving,
  computeProviderName,
  computeShortName,
  grantableTargets,
  sameComputeTarget,
} from "@t3tools/client-runtime/state/compute";
import { computeTargetStatusLabel } from "@t3tools/client-runtime/state/compute-fleet";
import {
  computeChoiceFacts,
  computeChoiceLabel,
  computePlaceReason,
  newSandboxes,
  sandboxWanted,
  takesNew,
} from "@t3tools/client-runtime/state/compute-start";
import {
  computeReturnClashTitle,
  computeReturnFailure,
  computeReturnLoss,
  computeReturnNote,
  type ComputeReturnRefusal,
  computeReturnState,
  computeStayedNotice,
} from "@t3tools/client-runtime/state/compute-work";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeAdapterId,
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeEligibility,
  ComputeInventory,
  ComputeMoveTo,
  ComputeReturnResult,
  ComputeSandboxTarget,
  ComputeStartChoice,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  computeAdminAtom,
  computeEnvironment,
  computeReturnAtom,
  sandboxDialog,
  type SandboxDialogStep,
  useNewSandboxOffer,
  useSandboxHostName,
} from "~/state/compute";
import { useClientSettings, useEnvironmentSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { DialogWindow } from "../DialogWindow";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { GrantForm, type GrantPreset, SandboxAccess } from "./SandboxAccess";
import { SandboxCard, SandboxStanding } from "./SandboxCard";
import { SandboxCommits } from "./SandboxCommits";
import { SandboxSaved } from "./SandboxSaved";
import { CreateSandboxForm, ReserveSandboxForm } from "./SandboxSpend";
import { Reservations, useTargets } from "./SandboxReservations";
import { SandboxStart, useSandboxStart } from "./SandboxStart";
import { LastSaved, SaveToo, useSandboxSnapshot, Withheld } from "./SandboxStatus";
import { SandboxTargets } from "./SandboxTargets";
import { Fact, SandboxFiles, SandboxName, SandboxView } from "./SandboxView";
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
  | { readonly kind: "new" }
  | { readonly kind: "move" }
  | { readonly kind: "return" }
  | { readonly kind: "saved" }
  | { readonly kind: "commits" };

const stepOf = (step: SandboxDialogStep): Step =>
  typeof step === "string" ? { kind: step } : { ...step, back: { kind: "overview" } };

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
        initial={request.step ? stepOf(request.step) : { kind: "overview" }}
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
  readonly initial: Step;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const [step, setStep] = useState(initial);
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
    case "new":
      return <NewSandbox {...props} binding={binding} />;
    case "move":
      return <MoveSandbox {...props} binding={binding} created={created} />;
    case "saved":
      return (
        <SandboxSaved
          threadRef={threadRef}
          binding={binding}
          savedAtMs={status.savedAtMs}
          onBack={back}
          onClose={props.onClose}
        />
      );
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
  return (
    <p>
      <T>To create one, first add a compute provider.</T>{" "}
      <Link
        to="/settings/compute"
        search={{ machine: environmentId }}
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

function CurrentSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const gt = useGT();
  return (
    <SandboxView
      title={gt`Sandbox`}
      description={<SandboxStanding status={status} binding={binding} />}
      error={null}
      footer={
        <Button size="sm" onClick={onClose}>
          <T context="button that closes the dialog">Done</T>
        </Button>
      }
    >
      <SandboxCard
        threadRef={threadRef}
        status={status}
        binding={binding}
        onLeave={onClose}
        onShow={(next) => go(stepOf(next))}
      />
    </SandboxView>
  );
}

/** What comes along into a new sandbox, what doesn't, and the most it costs. */
function NewSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const offer = useNewSandboxOffer(threadRef);
  const runtimeMode = useQuietThreadShell(threadRef)?.runtimeMode ?? "full-access";
  const [chosenId, setChosenId] = useState<ComputeAdapterId | null>(null);
  const problem = offer.data?.problem;
  const choices = problem ? [] : (offer.data?.choices ?? []);
  const choiceAt = (id: ComputeAdapterId | null | undefined) =>
    choices.find(({ adapterId }) => adapterId === id);
  const shown = chosenId ? undefined : (choiceAt(status.pickedAdapterId) ?? choices[0]);
  // One that is gone from the list isn't replaced by another, which may cost more.
  if (shown) setChosenId(shown.adapterId);
  const choice = shown ?? choiceAt(chosenId);
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(environmentId));
  const move = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const { leftOut, sharedWith = [] } = status;
  const possible =
    allowed && computeActions(binding, status.connection).has("move") && !computeMoving(status);
  return (
    <SandboxView
      title={gt`Go on in a new sandbox?`}
      description={
        <T>
          The thread’s files come along as they are, with its commits, branches and stashes. Running
          commands and terminals end.
        </T>
      }
      error={error ?? offer.error}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={pending || !possible || choice === undefined}
            onClick={() => {
              if (choice === undefined) return;
              void send(
                move({
                  environmentId,
                  input: {
                    threadId,
                    bindingRevision: binding.revision,
                    to: { kind: "new", adapterId: choice.adapterId },
                    ...(leftOut ? { withoutFiles: leftOut } : {}),
                  },
                }),
                onClose,
              );
            }}
          >
            <T>Start new sandbox</T>
          </Button>
        </>
      }
    >
      <StaysBehind
        threadRef={threadRef}
        status={status}
        binding={binding}
        go={go}
        back={{ kind: "new" }}
      />
      {sharedWith.length > 0 ? (
        <p>
          <T>Only this thread moves.</T>
        </p>
      ) : null}
      {choices.length > (choice ? 1 : 0) ? (
        <ProviderChoices choices={choices} value={choice?.adapterId} onChange={setChosenId} />
      ) : choice ? (
        <p>{computeChoiceLabel(choice, m)}</p>
      ) : offer.isPending ? (
        <Spinner size="sm" />
      ) : offer.error === null ? (
        <p>
          {problem
            ? computePlaceReason(problem, runtimeMode, m)
            : gt`No provider makes a new sandbox for this thread right now.`}
        </p>
      ) : null}
    </SandboxView>
  );
}

/** Each provider a new sandbox can be made at, with its size and the most it costs there. */
function ProviderChoices({
  choices,
  value,
  onChange,
}: {
  readonly choices: readonly ComputeStartChoice[];
  readonly value: ComputeAdapterId | undefined;
  readonly onChange: (value: ComputeAdapterId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <RadioGroup
      aria-label={gt`Provider`}
      value={value ?? null}
      onValueChange={(next: ComputeAdapterId | null) => {
        if (next) onChange(next);
      }}
    >
      {choices.map((choice) => {
        const facts = computeChoiceFacts(choice, m);
        return (
          <label key={choice.adapterId} className="flex items-start gap-2.5">
            <Radio className="mt-0.5" value={choice.adapterId} />
            <span className="flex min-w-0 flex-col">
              <span className="wrap-anywhere">{choice.name}</span>
              {facts ? <span className="text-muted-foreground text-xs">{facts}</span> : null}
            </span>
          </label>
        );
      })}
    </RadioGroup>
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
      title={gt`Save these files too?`}
      description={m(COMPUTE_APPROVAL_NOTE)}
      error={error}
      onBack={() => go(back)}
      footer={
        <Button size="sm" disabled={pending} onClick={() => void save(exceptions)}>
          <T context="verb, save files">Save</T>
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
  const { snapshotDigest, revision: bindingRevision } = binding;
  const { leftOut } = status;
  // While the sandbox answers, everything in it comes along. Otherwise only the last save is left.
  const planned = computeActions(binding, status.connection).has("move");
  const connecting = status.connection === "connecting";
  const unanswered = status.connection === "unreachable";
  // What was selected and accepted counts only for the state in which it was: another one loses
  // other work, and may not have the same sandboxes to move to.
  const state = `${connecting ? "ready" : status.connection}:${unanswered ? snapshotDigest : ""}`;
  const [asked, setAsked] = useState({ state, accepted: false });
  const current = asked.state === state;
  const accepted = current && asked.accepted;
  const wanted = sandboxWanted(
    useEnvironmentSettings(environmentId),
    useQuietThreadShell(threadRef),
  );
  const fresh = planned && inventory ? newSandboxes(inventory, wanted) : [];
  const madeNew = !current
    ? undefined
    : picked === null && hold === undefined
      ? fresh[0]
      : fresh.find(({ key }) => key === picked);
  const existing = madeNew || !current ? undefined : chosen;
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
    return target && snapshotDigest !== null
      ? replace({
          environmentId,
          input: { threadId, bindingRevision, snapshotDigest, target, acceptRecoveryGap: true },
        })
      : null;
  };
  return (
    <SandboxView
      title={gt`Move to a sandbox you choose`}
      description={
        connecting ? (
          <T>Reconnecting to the sandbox. The thread can move once it answers.</T>
        ) : planned ? (
          <T>
            The thread moves once no turn is running, with its files, commits, branches and stashes.
            Running commands and terminals end.
          </T>
        ) : (
          <T>
            The thread goes on with the files saved last. The current branch comes along with its
            last 100 commits. So do other local branches and stashes.
          </T>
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
              connecting ||
              (unanswered && !accepted) ||
              (planned
                ? to === null || computeMoving(status)
                : target === undefined || snapshotDigest === null)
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
            onChange={(next) => {
              setPicked(next);
              if (!current) setAsked({ state, accepted: false });
            }}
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
      {connecting ? null : planned ? (
        <StaysBehind
          threadRef={threadRef}
          status={status}
          binding={binding}
          go={go}
          back={{ kind: "move" }}
        />
      ) : (
        <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4">
            <Fact term={<T>Files saved</T>}>
              <LastSaved threadRef={threadRef} digest={snapshotDigest} />
            </Fact>
          </dl>
          {leftOut ? (
            <div className="flex flex-col gap-1">
              <p>
                <T>Not saved, so these are lost:</T>
              </p>
              <LeftOutFiles leftOut={leftOut} roots={binding.roots} />
            </div>
          ) : null}
          {unanswered ? (
            <>
              <p>
                {status.sharedWith?.length ? (
                  <T>
                    The old sandbox stops once no thread uses it. What was changed after the last
                    save is lost then.
                  </T>
                ) : (
                  <T>
                    The old sandbox stops soon after the move. What was changed after the last save
                    is lost then.
                  </T>
                )}
              </p>
              <label className="flex items-start gap-2.5">
                <Checkbox
                  className="mt-0.5"
                  checked={accepted}
                  disabled={!current}
                  onCheckedChange={(next) => setAsked({ state, accepted: next })}
                />
                <T>Go on without the changes made after the last save</T>
              </label>
            </>
          ) : null}
        </>
      )}
    </SandboxView>
  );
}

/** What a move leaves in the old sandbox, also the files a person can still have saved. */
function StaysBehind({
  threadRef,
  status,
  binding,
  go,
  back,
}: Omit<BoundProps, "onClose"> & { readonly back: Step }) {
  const { leftOut } = status;
  return (
    <>
      <LeftBehind threadRef={threadRef} status={status} digest={binding.snapshotDigest} />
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
            onApproval={(exceptions) => go({ kind: "approve", exceptions, back })}
          />
        </div>
      ) : null}
    </>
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
          : status.sharedWith?.length
            ? gt`The thread continues with its files on ${{ machine }}. Changes made in the sandbox don’t come along. The sandbox stops once no thread uses it, and they are lost then.`
            : gt`The thread continues with its files on ${{ machine }}. Changes made in the sandbox don’t come along. The sandbox stops soon after, and they are lost then.`}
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
  const [refused, setRefused] = useState<ComputeReturnRefusal | null>(null);

  const unread = query.error !== null;
  const { found, clash, next, newWorktree, canLeaveIt } = computeReturnState(
    query.data,
    refused,
    unread,
  );
  const savedAt =
    found?.savedAtMs === undefined
      ? undefined
      : formatDayAwareTimestamp(
          new Date(found.savedAtMs).toISOString(),
          format,
          undefined,
          undefined,
          m,
        );
  const loss = computeReturnLoss(
    found,
    {
      leftOut: status.leftOut,
      withheldCount: page?.snapshot.withheldCount,
      withheld: page?.withheld.map(({ path }) => path),
      savedAt,
    },
    m,
  );
  const title = gt`Return to ${{ machine }}?`;

  const onReturned = (result: ComputeReturnResult) => {
    if (result.kind !== "returned") return setRefused(result);
    const stayed = computeStayedNotice(result, m);
    if (stayed)
      toastManager.add(
        stackedThreadToast({ type: "warning", title: stayed.title, description: stayed.detail }),
      );
    onClose();
  };
  const bringBack = async () => {
    const result = await send(
      returnToMachine({
        environmentId,
        input: {
          ...input,
          changes,
          ...(newWorktree && { newWorktree }),
          ...(found?.savedAtMs !== undefined && { fromLastSave: true }),
        },
      }),
      onReturned,
    );
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failed = computeReturnFailure(squashAtomCommandFailure(result));
    if (failed) setRefused(failed);
  };

  return (
    <SandboxView
      title={title}
      error={error}
      onBack={() => go({ kind: "overview" })}
      footer={
        <>
          {canLeaveIt ? (
            <Button
              variant="outline"
              size="sm"
              disabled={pending}
              onClick={() => void send(unbind({ environmentId, input }), onClose)}
            >
              <T>Return without them</T>
            </Button>
          ) : null}
          {next === "see_why" ? (
            <Button size="sm" onClick={() => go({ kind: "commits" })}>
              <T>See why</T>
            </Button>
          ) : next === "read_again" ? (
            <Button size="sm" disabled={pending} onClick={query.refresh}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!allowed || pending || found === null}
              onClick={() => void bringBack()}
            >
              {pending ? <Spinner size="xs" /> : null}
              {next === "try_again" ? gt`Try again` : gt`Return to ${{ machine }}`}
            </Button>
          )}
        </>
      }
    >
      {next === "see_why" || next === "read_again" ? (
        <Alert variant="error">
          <AlertTitle>
            <T>The sandbox’s work can’t come along</T>
          </AlertTitle>
          {found === null ? <AlertDescription>{query.error}</AlertDescription> : null}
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
              <AlertTitle>{computeReturnClashTitle(clash, m)}</AlertTitle>
              <AlertDescription>
                <SandboxFiles files={clash.files} count={clash.count} />
                {clash.inNewWorktree ? null : (
                  <T>Nothing was changed. A new worktree keeps both.</T>
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          {savedAt === undefined || canLeaveIt ? null : (
            <p className="text-muted-foreground">
              {gt`From the last saved files (${{ time: savedAt }})`}
            </p>
          )}
          <p>
            {computeReturnNote(
              found,
              { changes, inOwnWorktree: ownWorktree && !newWorktree },
              machine,
              m,
            )}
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
          {canLeaveIt ? null : (
            <p className="text-muted-foreground">
              <T>
                Files Git ignores, other branches and stashes don’t come along. They are lost when
                the sandbox stops.
              </T>
              {page ? <Withheld page={page} /> : null}
            </p>
          )}
          {status.leftOut && !canLeaveIt ? (
            <div className="flex flex-col gap-1">
              <p>
                <T>These files don’t come along either:</T>
              </p>
              <LeftOutFiles leftOut={status.leftOut} roots={binding.roots} />
            </div>
          ) : null}
        </>
      )}
      {canLeaveIt ? (
        <Alert variant="warning">
          <AlertTitle>{loss.title}</AlertTitle>
          <AlertDescription>
            {loss.lines.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </AlertDescription>
        </Alert>
      ) : null}
    </SandboxView>
  );
}
