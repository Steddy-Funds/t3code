import { useAtomValue } from "@effect/atom-react";
import {
  computeActions,
  computeFailureCopy,
  computeProviderName,
  computeStateLabel,
  computeWithheldLabel,
  formatMicros,
  grantableTargets,
  sameComputeTarget,
} from "@t3tools/client-runtime/state/compute";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeEligibility,
  ComputeWorkspaceSource,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { type ReactNode, useState } from "react";

import {
  computeAdminAtom,
  computeEnvironment,
  sandboxDialog,
  useSandboxHostName,
  useSandboxSettingsId,
} from "~/state/compute";
import { useClientSettings } from "~/hooks/useSettings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { DialogWindow } from "../DialogWindow";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogPopup } from "../ui/dialog";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { isFullCommit } from "./sandbox.logic";
import { GrantForm, type GrantPreset, SandboxAccess } from "./SandboxAccess";
import { CreateSandboxForm, ReserveSandboxForm } from "./SandboxSpend";
import { SandboxTargets } from "./SandboxTargets";
import { SandboxView } from "./SandboxView";
import { useSandboxRequest } from "./useSandboxRequest";

type Step =
  | { readonly kind: "overview" }
  | { readonly kind: "access" }
  | { readonly kind: "grant"; readonly preset: GrantPreset }
  | { readonly kind: "reserve"; readonly option: ComputeEligibility }
  | { readonly kind: "stop"; readonly option: ComputeEligibility }
  | { readonly kind: "create" }
  | { readonly kind: "approve"; readonly exceptions: ComputeCaptureExceptions }
  | { readonly kind: "move" }
  | { readonly kind: "return" };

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
      <SandboxDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function SandboxDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const [step, setStep] = useState<Step>({ kind: "overview" });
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
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function SandboxStep({ step, ...props }: StepProps & { readonly step: Step }) {
  const { status, threadRef, go } = props;
  const { binding } = status;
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
      return <ReserveSandboxForm threadRef={threadRef} option={step.option} onBack={back} />;
    case "stop":
      return <StopSandbox threadRef={threadRef} option={step.option} onBack={back} />;
    case "create":
      return (
        <CreateSandboxForm
          threadRef={threadRef}
          onBack={back}
          onGrant={(adapterId, product) =>
            go({ kind: "grant", preset: { kind: "create", adapterId, product } })
          }
        />
      );
  }
  // The thread can leave its sandbox from elsewhere while a step is open.
  if (binding === null) return <ChooseSandbox {...props} />;
  switch (step.kind) {
    case "overview":
      return <CurrentSandbox {...props} binding={binding} />;
    case "approve":
      return <ApproveFiles {...props} binding={binding} exceptions={step.exceptions} />;
    case "move":
      return <MoveSandbox {...props} binding={binding} />;
    case "return":
      return <LeaveSandbox {...props} binding={binding} />;
  }
}

/** The running sandboxes the thread may use. The server lists only those that report now. */
function useTargets({ environmentId, threadId }: ScopedThreadRef) {
  return useEnvironmentQuery(computeEnvironment.targets({ environmentId, input: { threadId } }));
}

function ChooseSandbox({ threadRef, status, go, onClose }: StepProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const canBind = useAtomValue(computeEnvironment.bind.permissionAtom(environmentId));
  const canReserve = useAtomValue(computeEnvironment.lease.permissionAtom(environmentId));
  const hostName = useSandboxHostName(environmentId);
  const targets = useTargets(threadRef);
  const inventory = useEnvironmentQueryData(
    admin ? computeEnvironment.inventory(environmentId) : null,
  );
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [picked, setPicked] = useState<string | null>(null);
  const [from, setFrom] = useState<"worker" | "revision">("worker");
  const [commit, setCommit] = useState("");

  const options = targets.data ?? [];
  const chosen = options.find(({ target }) => target.targetId === picked) ?? options[0];
  const others = grantableTargets(
    inventory,
    options.map(({ target }) => target),
  );
  const hold = (status.holds ?? []).find(
    ({ kind, state, target }) =>
      kind === "exclusive" &&
      state === "held" &&
      chosen !== undefined &&
      sameComputeTarget(target, chosen.target),
  );
  // Using a metered sandbox spends money, so it starts with a reservation whose price was shown.
  const reserveFirst = chosen?.target.cost.kind === "metered" && hold === undefined;
  const revision = commit.trim().toLowerCase();
  const source: ComputeWorkspaceSource | null =
    from === "worker"
      ? { kind: "worker" }
      : isFullCommit(revision)
        ? { kind: "revision", commit: revision }
        : null;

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
          {reserveFirst ? (
            <Button
              size="sm"
              disabled={!canReserve}
              onClick={() => go({ kind: "reserve", option: chosen })}
            >
              <T context="button that opens a step with the price">Reserve…</T>
            </Button>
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
            value={chosen}
            onChange={setPicked}
            hostName={hostName}
          />
          {chosen ? <Folders roots={chosen.roots} /> : null}
          {chosen &&
          !reserveFirst &&
          chosen.operations.some((op) => op === "lease" || op === "stop") ? (
            <div className="flex flex-wrap gap-2">
              {chosen.operations.includes("lease") && hold === undefined ? (
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => go({ kind: "reserve", option: chosen })}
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
          <RadioGroup
            aria-label={gt`Files to start from`}
            value={from}
            onValueChange={(next) => setFrom(next === "revision" ? "revision" : "worker")}
          >
            <label className="flex items-center gap-2.5">
              <Radio value="worker" />
              <T>Start from the files already in the sandbox</T>
            </label>
            <label className="flex items-center gap-2.5">
              <Radio value="revision" />
              <T>Start from a commit</T>
            </label>
          </RadioGroup>
          {from === "revision" ? (
            <Input
              size="sm"
              aria-label={gt`Full commit hash`}
              placeholder={gt`Full commit hash`}
              spellCheck={false}
              value={commit}
              onChange={(event) => setCommit(event.currentTarget.value)}
            />
          ) : null}
        </>
      ) : targets.error === null && others.length === 0 ? (
        <p>
          {admin
            ? gt`No sandbox is running.`
            : gt`No running sandbox is available to this thread. An administrator has to set one up or give it access.`}
        </p>
      ) : null}
      {hold ? <Reservation threadRef={threadRef} hold={hold} /> : null}
      {others.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label={gt`Running, without access`}>
          {others.map(({ target }) => (
            <li key={target.targetId} className="flex items-center gap-3">
              <span className="flex min-w-0 flex-1 flex-col text-muted-foreground">
                <span className="truncate">
                  <Var>{target.name}</Var>
                </span>
                <span className="truncate text-xs">
                  {computeProviderName(target.provider, m)} · {hostName(target.environmentId)}
                </span>
              </span>
              <Button
                variant="outline"
                size="xs"
                aria-label={gt`Give access to ${{ sandbox: target.name }}`}
                onClick={() => go({ kind: "grant", preset: { kind: "sandbox", target } })}
              >
                <T>Give access…</T>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {inventory === null ? null : inventory.budget !== null &&
        inventory.adapters.some(
          ({ enabled, capabilities }) => enabled && capabilities.includes("create"),
        ) ? (
        <div>
          <Button variant="outline" size="xs" onClick={() => go({ kind: "create" })}>
            <T>Create a sandbox…</T>
          </Button>
        </div>
      ) : (
        <SetUpFirst environmentId={environmentId} onClose={onClose} />
      )}
    </SandboxView>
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

function Fact({ term, children }: { readonly term: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  );
}

function Reservation({
  threadRef: { environmentId, threadId },
  hold,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hold: NonNullable<ComputeBindingStatus["holds"]>[number];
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
          {gt`Reserved until ${{ until }} for up to ${{ price: formatMicros(hold.reservedMicros) }}`}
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

function useCapture({
  threadRef: { environmentId, threadId },
  binding,
  go,
}: Pick<BoundProps, "threadRef" | "binding" | "go">) {
  const capture = useAtomCommand(computeEnvironment.capture, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const save = (exceptions?: ComputeCaptureExceptions) =>
    send(
      capture({
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          ...(exceptions ? { exceptions } : {}),
        },
      }),
      (result) =>
        go(
          result.kind === "approval"
            ? { kind: "approve", exceptions: result.exceptions }
            : { kind: "overview" },
        ),
    );
  return { pending, error, save };
}

function CurrentSandbox({ threadRef, status, binding, go, onClose }: BoundProps) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  const hostName = useSandboxHostName(environmentId);
  const capture = useCapture({ threadRef, binding, go });
  const actions = computeActions(binding);
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const again = useSandboxRequest();
  // A sandbox that never got ready holds no work yet, so the same one can be tried again.
  const retry = binding.state === "blocked" && binding.snapshotDigest === null;
  const ready = binding.state === "bound" && binding.failure === undefined;
  return (
    <SandboxView
      title={status.targetName ?? gt`Sandbox`}
      error={capture.error ?? again.error}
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
      {binding.failure ? (
        <p role="status" className="text-destructive">
          {computeFailureCopy(binding.failure, m)}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
        <Fact term={<T context="noun, the state something is in">Status</T>}>
          <Badge variant={ready ? "success" : "warning"} size="sm">
            {computeStateLabel(binding.state, m)}
          </Badge>
        </Fact>
        <Fact term={<T context="noun, the product that runs a sandbox">Provider</T>}>
          {computeProviderName(binding.provider, m)}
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
      </dl>
      {(status.holds ?? [])
        .filter(({ kind, state }) => kind === "exclusive" && state !== "released")
        .map((hold) => (
          <Reservation key={hold.holdId} threadRef={threadRef} hold={hold} />
        ))}
      {allowed ? (
        <div className="flex flex-wrap gap-2">
          {retry ? (
            <Button
              size="sm"
              disabled={again.pending}
              onClick={() =>
                void again.send(
                  bind({
                    environmentId,
                    input: {
                      threadId: binding.threadId,
                      expectedRevision: binding.revision,
                      target: binding.target,
                      source: { kind: "worker" },
                    },
                  }),
                )
              }
            >
              <T>Try again</T>
            </Button>
          ) : null}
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
            disabled={!actions.has("replace")}
            onClick={() => go({ kind: "move" })}
          >
            <T>Move to another sandbox…</T>
          </Button>
          <Button variant="outline" size="sm" onClick={() => go({ kind: "return" })}>
            {gt`Return to ${{ machine: hostName(environmentId) }}…`}
          </Button>
        </div>
      ) : null}
    </SandboxView>
  );
}

function LastSnapshot({
  threadRef: { environmentId, threadId },
  digest,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly digest: ComputeBinding["snapshotDigest"];
}) {
  const gt = useGT();
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const page = useEnvironmentQueryData(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );
  if (digest === null)
    return gt({ context: "no snapshot was taken yet" })`None yet. A move needs one.`;
  if (page === null) return digest.slice(0, 12);
  const { verifiedAtMs, pathCount, withheldCount } = page.snapshot;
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
      {withheldCount > 0 ? (
        <span className="block text-warning-foreground">
          {computeWithheldLabel(
            withheldCount,
            page.withheld.map(({ path }) => path),
            m,
          )}
        </span>
      ) : null}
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
      title={gt`Stop ${{ sandbox: target.name }}?`}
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

function ApproveFiles({
  threadRef,
  binding,
  go,
  exceptions,
}: BoundProps & { readonly exceptions: ComputeCaptureExceptions }) {
  const gt = useGT();
  const { pending, error, save } = useCapture({ threadRef, binding, go });
  return (
    <SandboxView
      title={gt`Include these files in the snapshot?`}
      description={
        <T>
          They are outside what snapshots may save on their own. Your answer covers these exact
          files as they are now.
        </T>
      }
      error={error}
      onBack={() => go({ kind: "overview" })}
      footer={
        <Button size="sm" disabled={pending} onClick={() => void save(exceptions)}>
          <T>Include and take snapshot</T>
        </Button>
      }
    >
      <ul className="flex flex-col gap-1 font-mono text-xs">
        {exceptions.paths.map(({ root, path }) => (
          <li key={`${root}:${path}`} className="wrap-anywhere">
            {binding.roots[root] ?? root}/{path}
          </li>
        ))}
      </ul>
    </SandboxView>
  );
}

function MoveSandbox({ threadRef, binding, go, onClose }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const hostName = useSandboxHostName(environmentId);
  const targets = useTargets(threadRef);
  const replace = useAtomCommand(computeEnvironment.replace, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [picked, setPicked] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const options = (targets.data ?? []).filter(
    ({ target }) => !sameComputeTarget(target, binding.target),
  );
  const chosen = options.find(({ target }) => target.targetId === picked) ?? options[0];
  const { snapshotDigest } = binding;
  return (
    <SandboxView
      title={gt`Move to another sandbox`}
      description={
        <T>The new sandbox starts from the last snapshot. Running commands and terminals end.</T>
      }
      error={error ?? targets.error}
      onBack={() => go({ kind: "overview" })}
      footer={
        <Button
          size="sm"
          disabled={chosen === undefined || snapshotDigest === null || !accepted || pending}
          onClick={() => {
            if (chosen === undefined || snapshotDigest === null) return;
            const { targetId, generation } = chosen.target;
            void send(
              replace({
                environmentId,
                input: {
                  threadId,
                  bindingRevision: binding.revision,
                  snapshotDigest,
                  target: { targetId, generation },
                  acceptRecoveryGap: accepted,
                },
              }),
              onClose,
            );
          }}
        >
          <T context="verb, move the thread to the chosen sandbox">Move</T>
        </Button>
      }
    >
      {targets.data === null && targets.error === null ? (
        <Spinner size="sm" />
      ) : options.length === 0 ? (
        <p>
          <T>
            No other running sandbox is available to this thread. An administrator has to set one up
            or give it access.
          </T>
        </p>
      ) : (
        <SandboxTargets options={options} value={chosen} onChange={setPicked} hostName={hostName} />
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4">
        <Fact term={<T>Last snapshot</T>}>
          <LastSnapshot threadRef={threadRef} digest={snapshotDigest} />
        </Fact>
      </dl>
      <label className="flex cursor-pointer items-start gap-2.5">
        <Checkbox
          className="mt-0.5"
          checked={accepted}
          onCheckedChange={(checked) => setAccepted(checked === true)}
        />
        <T>Lose the changes made since that snapshot</T>
      </label>
    </SandboxView>
  );
}

function LeaveSandbox({ threadRef, binding, go, onClose }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const gt = useGT();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const unbind = useAtomCommand(computeEnvironment.unbind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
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
      <p>
        {gt`The thread continues with its files on ${{ machine }}. Files changed in the sandbox stay in the sandbox.`}
      </p>
    </SandboxView>
  );
}
