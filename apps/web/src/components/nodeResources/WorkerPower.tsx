import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  nodePowerAction,
  nodePowerCopy,
  nodePowerPreview,
  workerCondition,
  workerFailed,
  workerKey,
  workerRepliesAtom,
  type WorkerReply,
} from "@t3tools/client-runtime/state/machineResources";
import type {
  EnvironmentId,
  NodePowerInput,
  NodePowerResult,
  NodePowerStatus,
  WorkerNode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { machineResources } from "~/state/machineResources";
import { useAtomCommand } from "~/state/use-atom-command";
import { FleetSection } from "./primitives/FleetSection";
import { workerStatusAtom } from "./workerHubs";

const NO_REPLY = { pending: false, result: null } as const;

/** Null when the hub could not be asked. */
export function useWorkerCommand() {
  const send = useAtomCommand(machineResources.nodePower);
  return async (environmentId: EnvironmentId, input: NodePowerInput) => {
    const reply = await send({ environmentId, input });
    return reply._tag === "Success" ? reply.value : null;
  };
}

/** One hub's workers. Draws nothing where there are none, or none the user may touch. */
export function WorkerPower({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const status = useAtomValue(workerStatusAtom(environmentId));
  const run = useWorkerCommand();
  if (status === null) return null;
  return (
    <WorkerPanel
      environmentId={environmentId}
      status={status}
      run={(input) => run(environmentId, input)}
    />
  );
}

export type Run = (input: NodePowerInput) => Promise<NodePowerResult | null>;

export function WorkerPanel({
  environmentId,
  status,
  run,
}: {
  readonly environmentId: EnvironmentId;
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
  const spentPercent =
    status.capUsd > 0 ? Math.min(100, (status.spentUsd / status.capUsd) * 100) : 0;
  return (
    <FleetSection
      title={copy.title}
      detail={
        status.capped ? (
          <Badge variant="error" role="status">
            {copy.cap}
          </Badge>
        ) : undefined
      }
      actions={
        <span className="flex items-center gap-2 tabular-nums">
          <span aria-hidden className="h-0.75 w-24 overflow-hidden rounded-full bg-muted">
            <span
              className={cn(
                "block h-full rounded-full",
                status.capped ? "bg-destructive" : "bg-primary",
              )}
              style={{ width: `${spentPercent}%` }}
            />
          </span>
          {copy.budget}
        </span>
      }
    >
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,15.5rem),1fr))] items-start gap-2 p-3">
        {status.nodes.map((node) => (
          <WorkerRow
            key={node.slot}
            environmentId={environmentId}
            node={node}
            capped={status.capped}
            copy={copy}
            run={run}
          />
        ))}
      </div>
    </FleetSection>
  );
}

const STATE_DOT: Record<WorkerNode["state"], string> = {
  awake: "bg-success",
  waking: "bg-warning",
  draining: "bg-warning",
  asleep: "bg-muted-foreground/50",
};

function WorkerRow({
  environmentId,
  node,
  capped,
  copy,
  run,
}: {
  readonly environmentId: EnvironmentId;
  readonly node: WorkerNode;
  readonly capped: boolean;
  readonly copy: ReturnType<typeof nodePowerCopy>;
  readonly run: Run;
}) {
  const gt = useGT();
  const key = workerKey(environmentId, node.slot);
  const [replies, setReplies] = useAtom(workerRepliesAtom);
  const { pending, result: reply } = replies[key] ?? NO_REPLY;
  const answer = (next: Omit<WorkerReply, "about">) =>
    setReplies((all) => ({ ...all, [key]: { ...next, about: workerCondition(node, capped) } }));
  const action = nodePowerAction(node, capped);
  const confirm = action === "preview" ? nodePowerPreview(reply) : null;
  const invoke = async (
    intent: NodePowerInput["action"],
    meanwhile: NodePowerResult | null = null,
  ) => {
    answer({ pending: true, result: meanwhile });
    const result = await run({ slot: node.slot, action: intent });
    answer({ pending: false, result: result ?? { error: copy.failure } });
  };
  const askAgain = useEffectEvent(() => {
    if (confirm !== null && !pending) void invoke("preview", reply);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a confirm kept while the workers were closed or their hub was away must list the threads of now, and neither return has a handler here
  useEffect(() => askAgain(), []);
  const blocked = node.state === "asleep" && (capped || node.held);
  const failed = workerFailed(node);
  // The disabled button is one word, so a hold without a note of its own still says why.
  const note = node.note ? copy.note(node.note) : blocked && !capped ? copy.hold : null;
  const error = reply && "error" in reply ? reply.error : null;
  return (
    <section
      aria-label={node.slot}
      data-failed={failed || error !== null || undefined}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border bg-background/50 px-2.5 py-2 text-xs data-failed:border-destructive/40"
    >
      <div className="flex min-h-7 items-center gap-2 sm:min-h-6">
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[node.state])} />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="truncate font-medium">{node.slot}</span>
          <span role="status" className="shrink-0 text-muted-foreground">
            {copy.states[node.state]}
          </span>
        </span>
        {blocked ? (
          <Button size="xs" variant="outline" disabled>
            {capped
              ? gt({ context: "a worker that cannot wake: monthly budget is spent" })`Capped`
              : gt({ context: "a worker that cannot wake: someone holds it" })`Held`}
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
      {note && (
        <p
          role="status"
          className={cn(
            "wrap-anywhere",
            failed ? "text-error-foreground" : "text-muted-foreground",
          )}
        >
          {note}
        </p>
      )}
      {error !== null && (
        <div className="flex items-start gap-1">
          <p role="alert" className="min-w-0 flex-1 text-error-foreground wrap-anywhere">
            {error}
          </p>
          <Button size="xs" variant="ghost" onClick={() => answer(NO_REPLY)}>
            {gt`Dismiss`}
          </Button>
        </div>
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
              <p className="text-muted-foreground">{copy.warning}</p>
              <p className="max-h-40 overflow-y-auto rounded-md bg-muted/50 px-2 py-1.5 whitespace-pre-wrap wrap-anywhere">
                {confirm.join("\n")}
              </p>
            </>
          )}
          <div className="flex flex-wrap justify-end gap-1">
            <Button size="xs" variant="ghost" onClick={() => answer(NO_REPLY)}>
              {copy.cancel}
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={pending}
              onClick={() => void invoke("sleep")}
            >
              {copy.sleep}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
