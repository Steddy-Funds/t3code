import { useAtom, useAtomValue } from "@effect/atom-react";
import { computeProviderName, computeShortName } from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxDetails,
  fleetSandboxLabel,
  fleetSandboxStopNote,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { SandboxView } from "~/components/compute/SandboxView";
import { useSandboxRequest } from "~/components/compute/useSandboxRequest";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { openFleetSandboxAtom, sandboxFleetAtom } from "./fleetSandboxes";
import { useUpcomingTime } from "./SandboxRow";

/** What a sandbox's row opens: all of its numbers, its threads, and the way to stop it. */
export function FleetSandboxDialog() {
  const [openId, setOpenId] = useAtom(openFleetSandboxAtom);
  const sandbox = useAtomValue(sandboxFleetAtom).sandboxes.find(
    ({ source }) => source.id === openId,
  );
  const close = () => setOpenId(null);
  return (
    <Dialog
      open={sandbox !== undefined}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        {sandbox === undefined ? null : <Sandbox sandbox={sandbox} onClose={close} />}
      </DialogPopup>
    </Dialog>
  );
}

function Sandbox({
  sandbox,
  onClose,
}: {
  readonly sandbox: FleetSandbox;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const time = useUpcomingTime();
  const { target, environmentId, threadIds, state } = sandbox;
  const hostName = useSandboxHostName(environmentId)(target.environmentId);
  const mayStop = useAtomValue(computeEnvironment.stopSandbox.permissionAtom(environmentId));
  const stop = useAtomCommand(computeEnvironment.stopSandbox, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const stops = mayStop && state !== "ended";
  return (
    <SandboxView
      title={computeShortName(target.name)}
      description={`${computeProviderName(target.provider, m)} · ${fleetSandboxLabel(sandbox, hostName, m)}`}
      error={error}
      footer={
        <>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T context="button that closes the dialog">Close</T>
          </Button>
          {stops ? (
            <Button
              variant="destructive"
              size="sm"
              disabled={pending}
              onClick={() =>
                void send(
                  stop({
                    environmentId,
                    input: {
                      target: { targetId: target.targetId, generation: target.generation },
                    },
                  }),
                  onClose,
                )
              }
            >
              {pending ? gt`Stopping…` : gt`Stop sandbox`}
            </Button>
          ) : null}
        </>
      }
    >
      <ul className="flex flex-col gap-1 text-muted-foreground tabular-nums">
        {fleetSandboxDetails(sandbox, time, m).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">{fleetSandboxUse(sandbox, m)}</h3>
        {threadIds.length === 0 ? null : (
          <ul aria-label={gt`Threads in this sandbox`} className="flex flex-col gap-1">
            {threadIds.map((threadId) => (
              <li key={threadId} className="flex min-w-0">
                <ThreadLink threadRef={{ environmentId, threadId }} />
              </li>
            ))}
          </ul>
        )}
      </div>
      {stops ? <p>{fleetSandboxStopNote(sandbox, m)}</p> : null}
    </SandboxView>
  );
}

function ThreadLink({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const title = useThreadShell(threadRef)?.title;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      dir="auto"
      className="truncate underline-offset-4 hover:underline"
    >
      {title ?? gt`Thread ${{ id: threadRef.threadId.slice(-8) }}`}
    </Link>
  );
}
