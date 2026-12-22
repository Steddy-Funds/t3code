import { useAtomValue } from "@effect/atom-react";
import { computeProviderName, computeShortName } from "@t3tools/client-runtime/state/compute";
import {
  computeActivityLabel,
  computeAdministratorLabel,
  computeRoomTakers,
  computeSizeLabel,
  computeUsedUpLabel,
  sandboxReadyLabel,
  sandboxStageDetail,
  sandboxStageLabel,
  sandboxStartCopy,
} from "@t3tools/client-runtime/state/compute-start";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  ComputeInventoryItem,
  ComputeSandboxStart,
  ComputeStartPlace,
  EnvironmentId,
  ScopedThreadRef,
  WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { LaptopIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import {
  computeAdminAtom,
  computeEnvironment,
  openSandboxDialog,
  useSandboxHostName,
  useSandboxSettingsId,
} from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { useEnvironmentQueryData } from "~/state/query";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import {
  CollapsedSummaryRow,
  SetupActions,
  SetupDetailsButton,
  SetupHeaderRow,
  StageRow,
} from "../chat/WorktreeSetupCard";
import { Button } from "../ui/button";

const SHOWN_SANDBOXES = 3;

interface CardProps {
  readonly snapshot: WorktreeSetupSnapshot;
  readonly sandbox: ComputeSandboxStart;
  readonly environmentId: EnvironmentId;
  readonly onCancel: (() => void) | null;
  readonly onStartAgain: ((place?: ComputeStartPlace) => void) | null;
}

/** Under the message that waits for it: the sandbox being made, or why there is none. */
export function SandboxStartCard(props: CardProps) {
  const gt = useGT();
  const { phase } = props.snapshot;
  return (
    <section aria-label={gt`Sandbox setup`} data-worktree-setup-phase={phase}>
      {phase === "running" || phase === "done" ? (
        <SandboxProgress {...props} />
      ) : (
        <SandboxNotStarted {...props} />
      )}
    </section>
  );
}

function SandboxProgress({ snapshot, sandbox, environmentId, onCancel, onStartAgain }: CardProps) {
  const gt = useGT();
  const m = useMessages();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const format = useClientSettings((settings) => settings.timestampFormat);
  const savedAt =
    sandbox.restoredAtMs === undefined
      ? null
      : formatDateTimeTimestamp(new Date(sandbox.restoredAtMs).toISOString(), format);
  const running = snapshot.phase === "running";
  return (
    <>
      {running ? (
        snapshot.stages.map((stage) => (
          <StageRow
            key={stage.id}
            stage={{ ...stage, detail: stage.detail ?? sandboxStageDetail(stage.id, sandbox, m) }}
            label={sandboxStageLabel(stage.id, snapshot, m)}
            setupRunning
            setupEndedAt={null}
          />
        ))
      ) : (
        <CollapsedSummaryRow snapshot={snapshot} label={sandboxReadyLabel(savedAt, m)} />
      )}
      <SetupActions>
        <SetupDetailsButton open={detailsOpen} onToggle={() => setDetailsOpen((open) => !open)} />
        {running && onStartAgain && sandbox.restoredAtMs === undefined ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={() => onStartAgain("machine")}
          >
            <LaptopIcon aria-hidden />
            {gt`Run on ${{ machine }}`}
          </Button>
        ) : null}
        {running && onCancel ? (
          <Button type="button" size="xs" variant="ghost-muted" onClick={onCancel}>
            <XIcon aria-hidden />
            <T>Cancel</T>
          </Button>
        ) : null}
      </SetupActions>
      {detailsOpen ? (
        <dl className="mt-1 mb-1.5 ml-8 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {sandbox.targetName ? (
            <Detail term={<T>Sandbox</T>}>{computeShortName(sandbox.targetName)}</Detail>
          ) : null}
          {sandbox.provider ? (
            <Detail term={<T context="who runs the sandbox">Provider</T>}>
              {computeProviderName(sandbox.provider, m, sandbox.adapterName)}
            </Detail>
          ) : null}
          {snapshot.baseRef ? (
            <Detail term={<T context="git base branch">Base</T>}>
              <span className="font-mono">{snapshot.baseRef}</span>
            </Detail>
          ) : null}
          {sandbox.commit ? (
            <Detail term={<T>Commit</T>}>
              <span className="font-mono">{sandbox.commit}</span>
            </Detail>
          ) : null}
        </dl>
      ) : null}
    </>
  );
}

function Detail({ term, children }: { readonly term: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-foreground/80">{term}</dt>
      <dd className="min-w-0 truncate">{children}</dd>
    </>
  );
}

function SandboxNotStarted({ snapshot, sandbox, environmentId, onStartAgain }: CardProps) {
  const gt = useGT();
  const m = useMessages();
  const machine = useSandboxHostName(environmentId)(environmentId);
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const settingsId = useSandboxSettingsId(environmentId);
  const threadRef: ScopedThreadRef = { environmentId, threadId: snapshot.threadId };
  const shell = useThreadShell(threadRef);
  const provider = useEnvironmentProviders()
    .get(environmentId)
    ?.find(({ instanceId }) => instanceId === shell?.modelSelection.instanceId);
  const { title, line, command, fix, canRetry } = sandboxStartCopy(
    { ...snapshot, sandbox },
    {
      machine,
      agent: provider ? resolveProviderInstanceDisplayName(provider) : gt`This agent`,
      runtimeMode: shell?.runtimeMode ?? "full-access",
    },
    m,
  );
  const { problem } = sandbox;
  const noRoom = problem?.reason === "no_room";
  return (
    <>
      <SetupHeaderRow snapshot={snapshot} label={title} />
      <div className="flex flex-col gap-1.5 px-1 pt-2 text-xs text-muted-foreground">
        {line || (fix && admin) ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {line ? <p className="min-w-0 wrap-anywhere">{line}</p> : null}
            {fix && admin ? (
              <Button
                size="xs"
                variant="ghost-muted"
                render={<Link to="/settings/connections" hash={settingsId} />}
              >
                {fix === "limits" ? gt`Change limits` : gt`Open settings`}
              </Button>
            ) : null}
          </div>
        ) : null}
        {command ? (
          <div className="flex min-w-0 items-center gap-1">
            <code className="min-w-0 rounded-md border bg-code px-2 py-1 font-mono wrap-anywhere select-text">
              {command}
            </code>
            <MessageCopyButton
              text={command}
              label={gt`Copy command`}
              size="icon-xs"
              variant="ghost"
            />
          </div>
        ) : null}
        {noRoom && admin ? <SandboxesInUse environmentId={environmentId} /> : null}
        {noRoom && !admin && problem.quota ? (
          <p>{computeUsedUpLabel(problem.quota.sandboxes, m)}</p>
        ) : null}
        {fix && !admin ? <p>{computeAdministratorLabel(machine, m)}</p> : null}
        {onStartAgain ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {canRetry ? (
              <Button type="button" size="xs" onClick={() => onStartAgain()}>
                <T>Try again</T>
              </Button>
            ) : null}
            {sandbox.restoredAtMs === undefined ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onStartAgain("machine")}
              >
                {gt`Run on ${{ machine }}`}
              </Button>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => openSandboxDialog(threadRef, "return")}
              >
                {gt`Return to ${{ machine }}…`}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

/** For administrators only: it names other people's threads. */
function SandboxesInUse({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const inventory = useEnvironmentQueryData(computeEnvironment.inventory(environmentId));
  if (inventory === null) return null;
  const takers = computeRoomTakers(inventory);
  const more = takers.length - SHOWN_SANDBOXES;
  return (
    <div className="flex flex-col items-start gap-1">
      <ul className="flex w-full max-w-xl flex-col gap-1">
        {takers.slice(0, SHOWN_SANDBOXES).map((item) => (
          <SandboxInUse
            key={item.target.targetId}
            item={item}
            environmentId={environmentId}
            nowMs={inventory.observedAtMs}
          />
        ))}
        {more > 0 ? <li>{gt`${{ more }} more`}</li> : null}
      </ul>
      <Button size="xs" variant="ghost-muted" render={<Link to="/machines" />}>
        <T>Manage sandboxes</T>
      </Button>
    </div>
  );
}

function SandboxInUse({
  item,
  environmentId,
  nowMs,
}: {
  readonly item: ComputeInventoryItem;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { target, threadIds } = item;
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const title = thread?.title ?? computeShortName(target.name);
  const others = threadIds.length - 1;
  const label = others > 0 ? gt`${{ title }} and ${{ others }} more` : title;
  return (
    <li className="flex min-w-0 items-baseline gap-4">
      {threadId && thread ? (
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId, threadId }}
          className="min-w-0 flex-1 truncate text-foreground hover:underline"
        >
          {label}
        </Link>
      ) : (
        <span className="min-w-0 flex-1 truncate text-foreground">{label}</span>
      )}
      {target.sample ? (
        <span className="shrink-0 tabular-nums">{computeSizeLabel(target.sample.total, m)}</span>
      ) : null}
      <span className="shrink-0 tabular-nums">{computeActivityLabel(item, nowMs, m)}</span>
    </li>
  );
}
