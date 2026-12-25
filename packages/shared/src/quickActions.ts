import type {
  ComposerAction,
  OrchestrationMessageContext,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ThreadQuickActions,
} from "@t3tools/contracts";

import { latestExecutedRun } from "./orchestrationV2ThreadError.ts";

export function storedQuickActions(
  thread: Pick<OrchestrationV2AppThread, "quickActions">,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ThreadQuickActions | null {
  const stored = thread.quickActions ?? null;
  if (stored === null || stored.actions.length === 0) return null;
  const latest = latestExecutedRun(runs);
  return latest?.id === stored.runId && latest.status !== "rolled_back" ? stored : null;
}

export const isSameQuickAction = (left: ComposerAction, right: ComposerAction): boolean =>
  left.id === right.id && left.label === right.label && left.says === right.says;

export const isSameOffer = (left: ThreadQuickActions, right: ThreadQuickActions): boolean =>
  left.runId === right.runId &&
  left.actions.length === right.actions.length &&
  left.actions.every((action, index) => {
    const other = right.actions[index];
    return other !== undefined && isSameQuickAction(action, other);
  });

export function quickActionsProblem(actions: ReadonlyArray<ComposerAction>): string | null {
  if (new Set(actions.map((action) => action.id)).size !== actions.length)
    return "Each quick action needs an id of its own.";
  if (actions.some((action) => (action.says ?? action.label).startsWith("/")))
    return "A quick action can't send a slash command.";
  return null;
}

export function quickActionMessage(
  action: ComposerAction,
  typed: string,
  typedContext: OrchestrationMessageContext | undefined,
): { readonly text: string; readonly context: OrchestrationMessageContext } {
  const says = action.says ?? action.label;
  const hasTyped = typed.trim() !== "";
  return {
    text: hasTyped ? `${says}\n\n${typed}` : says,
    context: {
      ...(typedContext ?? { version: 1, records: [] }),
      typedLength: hasTyped ? Math.min(typedContext?.typedLength ?? typed.length, typed.length) : 0,
    },
  };
}
