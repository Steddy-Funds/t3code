import { useAtomValue } from "@effect/atom-react";
import {
  nodePowerAction,
  nodePowerCopy,
  nodePowerPreview,
} from "@t3tools/client-runtime/state/machineResources";
import type {
  EnvironmentId,
  NodePowerInput,
  NodePowerResult,
  NodePowerStatus,
  WorkerNode,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { machineIndicator, machineResources } from "~/state/machineResources";
import { useAtomCommand } from "~/state/use-atom-command";
import { MachineSection } from "./primitives/MachineSection";

export function WorkerPower({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const result = useAtomValue(machineResources.machine(environmentId));
  const indicator = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const allowed = useAtomValue(machineResources.nodePower.permissionAtom(environmentId));
  const send = useAtomCommand(machineResources.nodePower);
  const status = AsyncResult.isSuccess(result) ? result.value.nodePower : undefined;
  if (!status || indicator.unreachable || !allowed) return null;
  return (
    <WorkerPanel
      status={status}
      run={async (input) => {
        const reply = await send({ environmentId, input });
        return reply._tag === "Success" ? reply.value : null;
      }}
    />
  );
}

type Run = (input: NodePowerInput) => Promise<NodePowerResult | null>;

export function WorkerPanel({
  status,
  run,
}: {
  readonly status: NodePowerStatus;
  readonly run: Run;
}) {
  const m = useMessages();
  if ("error" in status)
    return (
      <p role="alert" className="text-xs text-destructive">
        {status.error}
      </p>
    );
  if (!("nodes" in status)) return null;
  const copy = nodePowerCopy(status, m);
  return (
    <MachineSection title={copy.title} detail={copy.budget}>
      {status.capped && (
        <p role="status" className="text-xs font-medium text-destructive">
          {copy.cap}
        </p>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] items-start gap-2">
        {status.nodes.map((node) => (
          <WorkerRow key={node.slot} node={node} capped={status.capped} copy={copy} run={run} />
        ))}
      </div>
    </MachineSection>
  );
}

function WorkerRow({
  node,
  capped,
  copy,
  run,
}: {
  readonly node: WorkerNode;
  readonly capped: boolean;
  readonly copy: ReturnType<typeof nodePowerCopy>;
  readonly run: Run;
}) {
  const [pending, setPending] = useState(false);
  const [reply, setReply] = useState<NodePowerResult | null>(null);
  const action = nodePowerAction(node, capped);
  const confirm = action === "preview" ? nodePowerPreview(reply) : null;
  const invoke = async (intent: NodePowerInput["action"]) => {
    setPending(true);
    setReply(null);
    const result = await run({ slot: node.slot, action: intent });
    setReply(result ?? { error: copy.failure });
    setPending(false);
  };
  return (
    <section
      aria-label={node.slot}
      className="flex min-w-0 flex-col gap-2 rounded-lg border bg-background/50 p-2.5 text-xs"
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{node.slot}</div>
          <div role="status" className="text-muted-foreground">
            {copy.states[node.state]}
          </div>
        </div>
        {node.state === "asleep" && (capped || node.held) ? (
          <Button size="xs" variant="outline" disabled>
            {capped ? copy.cap : copy.hold}
          </Button>
        ) : action && !confirm ? (
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => void invoke(action)}
          >
            {action === "wake" ? copy.wake : copy.sleep}
          </Button>
        ) : null}
      </div>
      {node.note && (
        <p role="status" className="text-muted-foreground wrap-anywhere">
          {copy.note(node.note)}
        </p>
      )}
      {reply && "error" in reply && (
        <p role="alert" className="text-destructive">
          {reply.error}
        </p>
      )}
      {confirm && (
        <div className="flex flex-col gap-2 border-t pt-2">
          <strong>{copy.confirm(node.slot)}</strong>
          {confirm === "unavailable" ? (
            <p>{copy.unavailable}</p>
          ) : confirm.length === 0 ? (
            <p className="text-muted-foreground">{copy.none}</p>
          ) : (
            <>
              <p>{copy.warning}</p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap wrap-anywhere">
                {confirm.join("\n")}
              </p>
            </>
          )}
          <div className="flex flex-wrap justify-end gap-1">
            <Button size="xs" variant="ghost" onClick={() => setReply(null)}>
              {copy.cancel}
            </Button>
            <Button size="xs" variant="destructive" onClick={() => void invoke("sleep")}>
              {copy.sleep}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
