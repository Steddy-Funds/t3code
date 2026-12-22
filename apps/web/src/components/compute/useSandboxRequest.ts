import { computeErrorMessage } from "@t3tools/client-runtime/state/compute";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ComputeBinding, ComputeCaptureExceptions, ScopedThreadRef } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useState } from "react";

import { computeEnvironment } from "~/state/compute";
import { useAtomCommand } from "~/state/use-atom-command";

/**
 * One request at a time from a sandbox view, with the reason the last one failed. `explain` has
 * words for what the usual ones don't fit.
 */
export function useSandboxRequest(explain?: (error: unknown) => string | null) {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <A, E>(
    request: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
  ) => {
    setPending(true);
    setError(null);
    const result = await request;
    setPending(false);
    if (result._tag === "Success") onDone?.(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      const failed = squashAtomCommandFailure(result);
      setError(explain?.(failed) ?? computeErrorMessage(failed, m));
    }
    return result;
  };
  return { pending, error, send };
}

/** Takes a snapshot, or asks about the files that a person has to approve first. */
export function useSandboxCapture({
  threadRef: { environmentId, threadId },
  binding,
  onSaved,
  onApproval,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly onSaved?: () => void;
  readonly onApproval: (exceptions: ComputeCaptureExceptions) => void;
}) {
  const capture = useAtomCommand(computeEnvironment.capture, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const save = (exceptions?: ComputeCaptureExceptions) =>
    send(
      capture({
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          ...(exceptions ? { exceptions } : {}),
        },
      }),
      (result) => (result.kind === "approval" ? onApproval(result.exceptions) : onSaved?.()),
    );
  return { pending, error, save };
}
