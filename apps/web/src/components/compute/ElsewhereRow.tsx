import { useAtomValue } from "@effect/atom-react";
import { computeFailureCopy, computeRequestError } from "@t3tools/client-runtime/state/compute";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeElsewhereCommand,
  EnvironmentId,
  OrchestrationV2CommandElsewhere,
} from "@t3tools/contracts";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { computeEnvironment } from "~/state/compute";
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
          const unknown = isAtomCommandOutcomeUnknown(result);
          toastManager.add({
            type: unknown ? "warning" : "error",
            title: unknown ? gt`Command` : gt`The command wasn’t stopped`,
            description: computeRequestError(result, m),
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
  if (code === "outcome_unknown" && reason === "provider")
    return resolve(
      msg("It didn’t start: no answer came about the new sandbox. That one may be running."),
    );
  // Only the lookup of a new sandbox says these before there is a job.
  if (
    code === "not_found" &&
    jobId === undefined &&
    (reason === "provider" || reason === "expired" || reason === "storage")
  )
    return resolve(msg("It didn’t start: its new sandbox wasn’t made, or is already gone."));
  if (code === "outcome_unknown")
    return resolve(msg("The answer was lost, so nobody knows whether it ran."));
  if (code === "denied" && jobId !== undefined)
    return resolve(
      msg("It was cut off because its time there or this thread’s access to the place ended."),
    );
  if (code === "unavailable" && reason === "generation" && jobId !== undefined)
    return resolve(msg("It was cut off because T3 Code restarted or lost the connection."));
  if (code === "unavailable" && reason === "job") return resolve(msg("It didn’t start."));
  const why = computeFailureCopy(failure, resolve);
  return jobId === undefined
    ? resolve(msg`It didn’t start. ${{ why }}`)
    : resolve(msg`Nobody knows how it ended. ${{ why }}`);
}

/** Why a person's command has no exit code. Nothing where it has one. */
export function ElsewhereProblem({
  elsewhere,
  exitCode,
}: {
  readonly elsewhere: OrchestrationV2CommandElsewhere;
  readonly exitCode: number | undefined;
}) {
  const m = useMessages();
  if (exitCode !== undefined) return null;
  return (
    <p className="ms-7.5 min-w-0 pb-1 text-sm text-foreground/80 wrap-anywhere">
      {problemOf(elsewhere, m)}
    </p>
  );
}
