import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";

export async function changeThreadPromotion(
  { environmentId, threadId }: ScopedThreadRef,
  action: "promote" | "demote",
) {
  const title = m(msg("Failed to update thread"));
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    Dialog.alert(title, m(msg("This connection cannot change threads.")));
    return;
  }
  if (action === "promote")
    ThreadUndo.invalidate("settle", scopedThreadKey(environmentId, threadId));
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setPromoted,
    { environmentId, input: { threadId, promoted: action === "promote" } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(title, error instanceof Error ? error.message : m(msg("An error occurred.")));
  }
}
