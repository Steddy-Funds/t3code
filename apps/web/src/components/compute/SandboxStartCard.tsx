import { useAtomValue } from "@effect/atom-react";
import {
  computeProviderName,
  type ComputeSandboxItem,
  computeShortName,
  computeThreadsLabel,
} from "@t3tools/client-runtime/state/compute";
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
import type {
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

import {
  allSandboxesAtom,
  computeAdminAtom,
  openSandboxDialog,
  useSandboxHostName,
  useThreadAgentName,
  useThreadCompute,
} from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { MessageCopyButton } from "../chat/MessageCopyButton";
import {
  CollapsedSummaryRow,
  SetupActions,
  SetupDetailsButton,
  SetupHeaderRow,
  StageRow,
} from "../chat/WorktreeSetupCard";
import { Button } from "../ui/button";
import { OtherProviders, useSandboxTime } from "./SandboxStatus";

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
  const formatTime = useSandboxTime();
  const running = snapshot.phase === "running";
  return (
    <>
      {running ? (
        snapshot.stages.map((stage) => (
          <StageRow
            key={stage.id}
            stage={{ ...stage, detail: stage.detail ?? sandboxStageDetail(stage.id, sandbox, m) }}
            label={sandboxStageLabel(stage.id, snapshot, m)}
            wrapLabel
            setupRunning
            setupEndedAt={null}
          />
        ))
      ) : (
        <CollapsedSummaryRow
          snapshot={snapshot}
          label={sandboxReadyLabel(sandbox, formatTime, m)}
        />
      )}
      <SetupActions>
        <SetupDetailsButton open={detailsOpen} onToggle={() => setDetailsOpen((open) => !open)} />
        {running && onStartAgain && !sandbox.continues ? (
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
  const threadRef: ScopedThreadRef = { environmentId, threadId: snapshot.threadId };
  const shell = useThreadShell(threadRef);
  const agent = useThreadAgentName(threadRef);
  const status = useThreadCompute(threadRef);
  const { title, line, command, fix, canRetry } = sandboxStartCopy(
    { ...snapshot, sandbox },
    {
      machine,
      agent,
      runtimeMode: shell?.runtimeMode ?? "full-access",
    },
    m,
  );
  const { problem, otherChoices } = sandbox;
  const noRoom = problem?.reason === "no_room" && fix !== null;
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
                render={<Link to="/settings/compute" search={{ machine: environmentId }} />}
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
        {noRoom ? (
          <SandboxesInUse environmentId={environmentId} count={problem.quota?.sandboxes} />
        ) : null}
        {fix && !admin ? <p>{computeAdministratorLabel(machine, m)}</p> : null}
        {onStartAgain ? (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {canRetry ? (
              <Button type="button" size="xs" onClick={() => onStartAgain()}>
                <T>Try again</T>
              </Button>
            ) : null}
            {otherChoices && status ? (
              <OtherProviders
                threadRef={threadRef}
                bindingRevision={status.revision}
                choices={otherChoices}
                onPicked={() => onStartAgain()}
              />
            ) : null}
            {!sandbox.continues ? (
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
                {gt`Leave the sandbox…`}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

/** `count`: how many there are, for a server that doesn't list them to everyone. */
function SandboxesInUse({
  environmentId,
  count,
}: {
  readonly environmentId: EnvironmentId;
  readonly count: number | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const seen = useEnvironmentQueryData(allSandboxesAtom(environmentId));
  if (seen === null) return count === undefined ? null : <p>{computeUsedUpLabel(count, m)}</p>;
  const takers = computeRoomTakers(seen);
  const more = takers.length - SHOWN_SANDBOXES;
  return (
    <div className="flex flex-col items-start gap-1">
      <ul className="flex w-full max-w-xl flex-col gap-1">
        {takers.slice(0, SHOWN_SANDBOXES).map((item) => (
          <SandboxInUse
            key={item.target.targetId}
            item={item}
            environmentId={environmentId}
            nowMs={seen.observedAtMs}
          />
        ))}
        {more > 0 ? <li>{gt`${{ more }} more`}</li> : null}
      </ul>
      <Button size="xs" variant="ghost-muted" render={<Link to="/machines" />}>
        {admin ? <T>Manage sandboxes</T> : <T>Open Machines</T>}
      </Button>
    </div>
  );
}

function SandboxInUse({
  item,
  environmentId,
  nowMs,
}: {
  readonly item: ComputeSandboxItem;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
}) {
  const m = useMessages();
  const { target, threadIds } = item;
  const [threadId] = threadIds;
  const thread = useThreadShell(threadId ? { environmentId, threadId } : null);
  const title = thread?.title ?? computeShortName(target.name);
  const size = computeSizeLabel(item, m);
  const label = computeThreadsLabel(title, threadIds.length, m);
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
      {size === null ? null : <span className="shrink-0 tabular-nums">{size}</span>}
      <span className="shrink-0 tabular-nums">{computeActivityLabel(item, nowMs, m)}</span>
    </li>
  );
}
