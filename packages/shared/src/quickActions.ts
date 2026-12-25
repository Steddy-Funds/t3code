import type {
  ComposerAction,
  OrchestrationMessageContext,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ThreadQuickActions,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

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

export const momentText = (
  at: number,
  now: number,
  zone: { readonly timeZone?: string; readonly isNamed?: boolean } = {},
): string => {
  const { timeZone, isNamed = false } = zone;
  const inZone = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { ...options, ...(timeZone && { timeZone }) });
  const day = inZone({ year: "numeric", month: "numeric", day: "numeric" });
  const isToday = day.format(at) === day.format(now);
  return inZone({
    ...(!isToday && { day: "numeric", month: "short" }),
    hour: "2-digit",
    minute: "2-digit",
    ...(isNamed && { timeZoneName: "short" }),
  }).format(at);
};

export const quickActionLabel = (
  { label, moment }: Pick<ComposerAction, "label" | "moment">,
  now = DateTime.nowUnsafe().epochMilliseconds,
  timeZone?: string,
): string =>
  moment === undefined
    ? label
    : label.replace(moment.writtenInLabel, () =>
        momentText(Date.parse(moment.at), now, timeZone === undefined ? {} : { timeZone }),
      );

const isKnownZone = (timeZone: string) => {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

export interface QuickActionReader {
  readonly now?: number;
  readonly timeZone?: string;
}

const labelReadBy = (action: ComposerAction, { now, timeZone }: QuickActionReader) =>
  timeZone !== undefined && isKnownZone(timeZone)
    ? quickActionLabel(action, now, timeZone)
    : action.label;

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
  reader: QuickActionReader = {},
): { readonly text: string; readonly context: OrchestrationMessageContext } {
  const says = action.says ?? labelReadBy(action, reader);
  const hasTyped = typed.trim() !== "";
  return {
    text: hasTyped ? `${says}\n\n${typed}` : says,
    context: {
      ...(typedContext ?? { version: 1, records: [] }),
      typedLength: hasTyped ? Math.min(typedContext?.typedLength ?? typed.length, typed.length) : 0,
    },
  };
}
