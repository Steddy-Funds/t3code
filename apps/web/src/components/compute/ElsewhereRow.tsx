import { useAtomValue } from "@effect/atom-react";
import { computeErrorMessage, computeFailureCopy } from "@t3tools/client-runtime/state/compute";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeElsewhereCommand,
  EnvironmentId,
  OrchestrationV2CommandElsewhere,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { computeEnvironment, openSandboxDialog } from "~/state/compute";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Ends a person's command where it runs. Its row says when it really ended. */
export function StopElsewhere({
  environmentId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: ComputeElsewhereCommand;
}) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.stopElsewhere.permissionAtom(environmentId));
  const stop = useAtomCommand(computeEnvironment.stopElsewhere, { reportFailure: false });
  const [asked, setAsked] = useState(false);
  if (!allowed) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={asked}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setAsked(true);
        void stop({ environmentId, input: command }).then((result) => {
          if (result._tag === "Success") return;
          setAsked(false);
          if (!isAtomCommandInterrupted(result))
            toastManager.add({
              type: "error",
              title: gt`The command wasn’t stopped`,
              description: computeErrorMessage(squashAtomCommandFailure(result), m),
            });
        });
      }}
    >
      {asked ? <T>Stopping…</T> : <T context="verb, end the running command">Stop</T>}
    </Button>
  );
}

function problemOf({ failure, jobId }: OrchestrationV2CommandElsewhere, resolve: M): string {
  if (failure === undefined) return resolve(msg("It was cut off before it ended."));
  const { code, reason } = failure;
  if (code === "outcome_unknown")
    return resolve(msg("The answer was lost, so nobody knows whether it ran."));
  if (code === "approval_required")
    return resolve(
      msg(
        "It didn’t start: some of the thread’s files have to be approved before they are copied.",
      ),
    );
  if (code === "unavailable" && reason === "job") return resolve(msg("It didn’t start."));
  const why = computeFailureCopy(failure, resolve);
  return jobId === undefined
    ? resolve(msg`It didn’t start. ${{ why }}`)
    : resolve(msg`Nobody knows how it ended. ${{ why }}`);
}

/** Why a person's command has no exit code. Nothing where it has one. */
export function ElsewhereProblem({
  threadRef,
  elsewhere,
  exitCode,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly elsewhere: OrchestrationV2CommandElsewhere;
  readonly exitCode: number | undefined;
}) {
  const m = useMessages();
  if (exitCode !== undefined) return null;
  return (
    <div className="ms-7.5 flex flex-wrap items-center gap-2 pb-1 text-sm text-foreground/80">
      <p className="min-w-0 wrap-anywhere">{problemOf(elsewhere, m)}</p>
      {elsewhere.failure?.code === "approval_required" ? (
        <Button size="xs" variant="outline" onClick={() => openSandboxDialog(threadRef)}>
          <T>Sandbox…</T>
        </Button>
      ) : null}
    </div>
  );
}
