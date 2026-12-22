import { useAtomSet, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import {
  currentReplies,
  type WorkerHub,
  workerRepliesAtom,
  workersSummary,
} from "@t3tools/client-runtime/state/machineResources";
import type { EnvironmentId, NodePowerInput, NodePowerResult } from "@t3tools/contracts";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { cn } from "~/lib/utils";

import { workerHubsAtom } from "./workerHubs";
import { useWorkerCommand, WorkerPanel } from "./WorkerPower";

/** The page's workers, for a user who may wake and sleep them. */
export function WorkersButton() {
  const hubs = useAtomValue(workerHubsAtom);
  const run = useWorkerCommand();
  // Also holds the answers while a hub that drops for a moment takes the menu away.
  const setReplies = useAtomSet(workerRepliesAtom);
  useAtomSubscribe(workerHubsAtom, (now) => setReplies((replies) => currentReplies(replies, now)));
  return hubs.length === 0 ? null : <WorkersMenu hubs={hubs} run={run} />;
}

/**
 * The AWS workers behind one button in the page's header. A popover, not a sheet: it stays by the
 * button and leaves the machines the workers belong to in view. Trouble shows while it is closed.
 */
export function WorkersMenu({
  hubs,
  run,
}: {
  readonly hubs: ReadonlyArray<WorkerHub>;
  readonly run: (
    environmentId: EnvironmentId,
    input: NodePowerInput,
  ) => Promise<NodePowerResult | null>;
}) {
  const gt = useGT();
  const m = useMessages();
  const replies = useAtomValue(workerRepliesAtom);
  const { awake, spent, trouble, details } = workersSummary(hubs, replies, m);
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button size="sm" variant={trouble.length > 0 ? "destructive-outline" : "outline"} />
        }
      >
        {trouble.length > 0 ? (
          <TriangleAlertIcon aria-hidden />
        ) : (
          <span aria-hidden className="size-1.5 rounded-full bg-success" />
        )}
        <span className="flex items-baseline gap-1 text-xs tabular-nums">
          <span>{gt({ context: "button that opens the AWS workers" })`AWS`}</span>
          <span className="font-normal text-muted-foreground max-md:sr-only">
            {gt({ context: "AWS workers" })`${{ awake }} awake`}
          </span>
          {trouble.map((reason, index) => (
            <span key={reason} className={cn(index > 0 && "max-md:sr-only")}>
              · {reason}
            </span>
          ))}
          {trouble.length > 1 ? (
            <span aria-hidden className="md:hidden">
              +{trouble.length - 1}
            </span>
          ) : null}
          <span className="font-normal text-muted-foreground max-md:sr-only">· {spent}</span>
          {details.length > 0 ? <span className="sr-only">{details.join(". ")}</span> : null}
        </span>
        <ChevronDownIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup
        aria-label={gt`AWS workers`}
        align="end"
        width="lg"
        padding="none"
        touchBackdrop
      >
        {/* The popup is the card's frame, so the hubs' own cards drop theirs. */}
        <div className="flex flex-col divide-y *:rounded-none *:border-x-0 *:border-t-0 *:bg-transparent *:last:border-b-0 [&>p]:p-3.5">
          {hubs.map(({ environmentId, status }) => (
            <WorkerPanel
              key={environmentId}
              environmentId={environmentId}
              status={status}
              run={(input) => run(environmentId, input)}
            />
          ))}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
