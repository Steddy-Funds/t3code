import { computeErrorMessage } from "@t3tools/client-runtime/state/compute";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "gt-react";
import { useState } from "react";

/**
 * One request at a time from a sandbox view, with the reason the last one failed. `copy` words the
 * reasons the view knows more about.
 */
export function useSandboxRequest(copy?: (error: unknown) => string | null) {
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
      const failure = squashAtomCommandFailure(result);
      setError(copy?.(failure) ?? computeErrorMessage(failure, m));
    }
    return result;
  };
  return { pending, error, send, clear: () => setError(null) };
}
