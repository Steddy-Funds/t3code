import { useAtomValue } from "@effect/atom-react";
import {
  machineRequestAdministratorLabel,
  machineRequestAllowLabel,
  machineRequestCopy,
  machineRequestDisplay,
  machineRequestFailureMessage,
  type MachineRequestItem,
} from "@t3tools/client-runtime/machine-request";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { T, msg, useGT, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, MonitorIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentProviders } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Machine access");

/** An agent's ask to use a machine: an administrator allows it for a while, or anyone declines. */
export function MachineRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: MachineRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const display = machineRequestDisplay(
    props.item,
    props.visibility,
    (atMs) => formatDateTimeTimestamp(new Date(atMs).toISOString(), format),
    m,
  );
  if (display.kind === "pending") {
    return <PendingMachineRequest environmentId={props.environmentId} item={props.item} />;
  }
  const Icon =
    display.kind === "pending-elsewhere" ? LockIcon : display.allowed ? CheckIcon : MinusIcon;
  return (
    <WorkLogRow
      data-v2-item-type={props.item.type}
      icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
      label={
        <>
          {m(TITLE)} · {display.label}
        </>
      }
    />
  );
}

function PendingMachineRequest({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: MachineRequestItem;
}) {
  const gt = useGT();
  const m = useMessages();
  const { request, threadId } = item;
  const server = useSandboxHostName(environmentId)(environmentId);
  const shell = useThreadShell({ environmentId, threadId });
  const provider = useEnvironmentProviders()
    .get(environmentId)
    ?.find(({ instanceId }) => instanceId === shell?.modelSelection.instanceId);
  const mayAnswer = useAtomValue(computeEnvironment.answerMachine.permissionAtom(environmentId));
  const mayAllow = useAtomValue(computeEnvironment.grant.permissionAtom(environmentId));
  const send = useAtomCommand(computeEnvironment.answerMachine, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { title, reach } = machineRequestCopy(
    request,
    provider ? resolveProviderInstanceDisplayName(provider) : gt`This agent`,
    m,
  );
  const answer = async (choice: "allow" | "decline") => {
    setPending(true);
    setError(null);
    const result = await send({
      environmentId,
      input: { threadId, turnItemId: item.id, answer: choice },
    });
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      setError(machineRequestFailureMessage(squashAtomCommandFailure(result), m));
  };
  return (
    <section
      data-v2-item-type={item.type}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <MonitorIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
          <span className="min-w-0 wrap-anywhere">{title}</span>
        </h3>
        <p className="text-sm wrap-anywhere text-foreground">{request.reason}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
        <p>{reach}</p>
        <ul className="flex flex-col gap-0.5 font-mono">
          {request.folders.map((folder) => (
            <li key={folder} className="wrap-anywhere">
              {folder}
            </li>
          ))}
        </ul>
      </div>
      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : !mayAllow ? (
        <p className="text-xs text-muted-foreground">
          {machineRequestAdministratorLabel(server, m)}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost-muted"
          disabled={pending || !mayAnswer}
          onClick={() => void answer("decline")}
        >
          <T>Not now</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={pending || !mayAnswer || !mayAllow}
          onClick={() => void answer("allow")}
        >
          {machineRequestAllowLabel(request, m)}
        </Button>
      </div>
    </section>
  );
}
