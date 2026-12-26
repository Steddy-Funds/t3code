import type {
  ComposerAction,
  OrchestrationMessageContext,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  ReaderClock,
  ThreadQuickActions,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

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

export const clockOfLocale = (locale?: string): ReaderClock =>
  new Intl.DateTimeFormat(locale, { hour: "numeric", numberingSystem: "latn", timeZone: "UTC" })
    .format(Date.UTC(2000, 0, 1, 13))
    .includes("13")
    ? "24-hour"
    : "12-hour";

export interface QuickActionReader {
  readonly now?: number;
  readonly timeZone?: string;
  readonly clock?: ReaderClock;
}

const momentText = (
  at: number,
  { now = DateTime.nowUnsafe().epochMilliseconds, timeZone, clock = "24-hour" }: QuickActionReader,
): string => {
  const inZone = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(clock === "12-hour" ? "en-US" : "en-GB", {
      ...options,
      ...(timeZone && { timeZone }),
    });
  const day = inZone({ year: "numeric", month: "numeric", day: "numeric" });
  const isToday = day.format(at) === day.format(now);
  return inZone({
    ...(!isToday && { day: "numeric", month: "short" }),
    hour: clock === "12-hour" ? "numeric" : "2-digit",
    minute: "2-digit",
  })
    .format(at)
    .replaceAll("\u202f", " ");
};

export const quickActionLabel = (
  { label, moment }: Pick<ComposerAction, "label" | "moment">,
  reader: QuickActionReader = {},
): string =>
  moment === undefined
    ? label
    : label.replace(moment.writtenInLabel, () => momentText(Date.parse(moment.at), reader));

const isKnownZone = (timeZone: string) => {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

const labelReadBy = (action: ComposerAction, reader: QuickActionReader) =>
  reader.timeZone !== undefined && isKnownZone(reader.timeZone)
    ? quickActionLabel(action, reader)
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

export interface QuickActionClickMessageInput {
  readonly offer: ThreadQuickActions;
  readonly actionId: string;
  readonly typed: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly readAt?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly clock?: ReaderClock | undefined;
}

export function quickActionMessageForClick(
  click: QuickActionClickMessageInput,
  fallbackNow?: number,
): { readonly text: string; readonly context: OrchestrationMessageContext } | null {
  const action = click.offer.actions.find((candidate) => candidate.id === click.actionId);
  if (action === undefined) return null;
  const seenAt = click.readAt === undefined ? Option.none() : DateTime.make(click.readAt);
  const now = Option.match(seenAt, {
    onNone: () => fallbackNow,
    onSome: DateTime.toEpochMillis,
  });
  return quickActionMessage(action, click.typed, click.context, {
    ...(now !== undefined && { now }),
    ...(click.timeZone !== undefined && { timeZone: click.timeZone }),
    ...(click.clock !== undefined && { clock: click.clock }),
  });
}
