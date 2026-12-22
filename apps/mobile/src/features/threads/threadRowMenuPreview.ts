import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";

import type { MenuPreviewSource } from "../../components/ui/menuPreview";
import { environmentCatalog } from "../../connection/catalog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { machineIndicator } from "../../state/machineResources";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import type { ThreadPrPresentation } from "../../state/thread-pr-presentation";
import { threadMenuPreview } from "./threadMenuPreview";

/** The long-press preview of a thread's row. Reads nothing until the row is pressed. */
export function threadRowMenuPreview(input: {
  readonly thread: EnvironmentThreadShell;
  readonly projectTitle: string | null;
  readonly pr: ThreadPrPresentation | null;
  readonly m: MessageResolver;
}): MenuPreviewSource {
  const { environmentId, id: threadId } = input.thread;
  const connection = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => null,
  );
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return threadMenuPreview({
    ...input,
    registry: appAtomRegistry,
    machineLabel:
      appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target
        .label ?? null,
    machineAtom: machineIndicator.machineIndicatorAtom(environmentId),
    openingPromptAtom:
      connection?.phase === "connected" && config?.threadOpeningPrompt === true
        ? orchestrationEnvironment.threadOpeningPrompt({ environmentId, input: { threadId } })
        : null,
  });
}
