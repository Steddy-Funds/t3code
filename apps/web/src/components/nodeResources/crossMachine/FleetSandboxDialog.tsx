import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  computeTargetProvider,
  computeShortName,
  computeUnsavedOf,
  type ComputeUnsavedWork,
} from "@t3tools/client-runtime/state/compute";
import {
  type FleetSandbox,
  fleetSandboxDetails,
  fleetSandboxLabel,
  fleetSandboxStopNote,
  fleetSandboxUse,
} from "@t3tools/client-runtime/state/compute-fleet";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { SandboxView } from "~/components/compute/SandboxView";
import { ComputeThreadLink, UnsavedThreads } from "~/components/compute/UnsavedThreads";
import { useSandboxRequest } from "~/components/compute/useSandboxRequest";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup } from "~/components/ui/dialog";
import { computeEnvironment, useSandboxHostName } from "~/state/compute";
import { useAtomCommand } from "~/state/use-atom-command";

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
  const stopAt = sandbox.stopAt ?? sandbox;
  const mayStop = useAtomValue(computeEnvironment.stopSandbox.permissionAtom(stopAt.environmentId));
  const stop = useAtomCommand(computeEnvironment.stopSandbox, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const [unsaved, setUnsaved] = useState<ComputeUnsavedWork | null>(null);
  const stops = mayStop && state !== "ended";
  const request = async (choice: { readonly withoutSaving?: readonly ThreadId[] }) => {
    setUnsaved(null);
    const { targetId, generation } = stopAt.target;
    const result = await send(
      stop({
        environmentId: stopAt.environmentId,
        input: { target: { targetId, generation }, ...choice },
      }),
      onClose,
    );
    if (result._tag === "Failure") setUnsaved(computeUnsavedOf(squashAtomCommandFailure(result)));
  };
  return (
    <SandboxView
      title={computeShortName(target.name)}
      description={`${computeTargetProvider(target, m)} · ${fleetSandboxLabel(sandbox, hostName, m)}`}
      error={unsaved ? null : error}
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
              onClick={() => void request({})}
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
                <ComputeThreadLink threadRef={{ environmentId, threadId }} />
              </li>
            ))}
          </ul>
        )}
      </div>
      {stops && unsaved ? (
        <div className="flex flex-col items-start gap-2">
          <UnsavedThreads environmentId={stopAt.environmentId} unsaved={unsaved} />
          <Button
            variant="destructive-outline"
            size="sm"
            onClick={() =>
              void request({ withoutSaving: unsaved.threads.map((thread) => thread.threadId) })
            }
          >
            <T>Stop without saving</T>
          </Button>
        </div>
      ) : stops ? (
        <p>{fleetSandboxStopNote(sandbox, m)}</p>
      ) : null}
    </SandboxView>
  );
}
