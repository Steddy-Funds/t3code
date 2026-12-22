import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

export function useThreadPromotion() {
  const m = useMessages();
  const setPromoted = useOrchestrationCommand(threadEnvironment.setPromoted, {
    reportFailure: false,
  });
  return async (ref: ScopedThreadRef, action: "promote" | "demote") => {
    if (action === "promote") ThreadUndo.invalidate("settle", scopedThreadKey(ref));
    const result = await setPromoted({
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, promoted: action === "promote" },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to update thread")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };
}
