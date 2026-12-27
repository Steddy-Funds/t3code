import type {
  ComposerAction,
  OrchestrationMessageContext,
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2Run,
  QuickActionTaken,
  ThreadId,
  ThreadQuickActions,
} from "@t3tools/contracts";
import { isSameOffer, isSameQuickAction, storedQuickActions } from "@t3tools/shared/quickActions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

export type QuickActionFrom =
  | { readonly type: "socket"; readonly offer: ThreadQuickActions }
  | { readonly type: "mail"; readonly mailId: string; readonly key: Redacted.Redacted };

export interface QuickActionClick {
  readonly actionId: string;
  readonly text: string;
  readonly from: QuickActionFrom;
}

export type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
> & { readonly quickActionClick?: QuickActionClick };

export interface QuickActionSource {
  readonly actionsFor: (
    thread: OrchestrationV2AppThread,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) => Effect.Effect<ThreadQuickActions | null>;
  readonly onMailClick?: (
    thread: OrchestrationV2AppThread,
    sent: ComposerAction,
  ) => Effect.Effect<OrchestrationV2AppThread | null>;
  readonly onClick: (
    thread: OrchestrationV2AppThread,
    actionId: string,
    text: string,
    from: QuickActionFrom,
  ) => Effect.Effect<OrchestrationV2AppThread>;
}

const storedSource: QuickActionSource = {
  actionsFor: (thread, runs) => Effect.succeed(storedQuickActions(thread, runs)),
  onClick: (thread) => Effect.succeed(thread),
};

export const QuickActionSourcesBeforeStored = Context.Reference<ReadonlyArray<QuickActionSource>>(
  "t3/orchestration-v2/QuickActions/QuickActionSourcesBeforeStored",
  { defaultValue: () => [] },
);

export interface MailSentFromHere {
  readonly origin: "t3" | "agent";
  readonly threadId: ThreadId;
  readonly key: Redacted.Redacted;
  readonly actions: ReadonlyArray<ComposerAction>;
}

export const FindMailSentFromHere = Context.Reference<
  (mailId: string) => Effect.Effect<MailSentFromHere | null>
>("t3/orchestration-v2/QuickActions/FindMailSentFromHere", {
  defaultValue: () => () => Effect.succeed(null),
});

export const isSentByUser = (
  command: Pick<
    MessageDispatchCommand,
    | "createdBy"
    | "scheduledTaskId"
    | "notification"
    | "delegatedCompletion"
    | "steerFollowUpOfRunId"
  >,
): boolean =>
  command.createdBy === "user" &&
  command.scheduledTaskId === undefined &&
  command.notification === undefined &&
  command.delegatedCompletion === undefined &&
  command.steerFollowUpOfRunId === undefined;

const isSentForAnotherThread = (command: MessageDispatchCommand) =>
  command.senderThreadId !== undefined || command.linkedSender !== undefined;

export function withoutQuickAction<
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(message: C): C {
  if (message.context?.quickAction === undefined) return message;
  const { quickAction: _quickAction, ...context } = message.context;
  return { ...message, context };
}

export const withQuickAction = <
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(
  message: C,
  quickAction: QuickActionTaken,
) => ({
  ...message,
  context: { ...(message.context ?? { version: 1 as const, records: [] }), quickAction },
});

export type QuickActionOutcome =
  | {
      readonly type: "taken";
      readonly thread: OrchestrationV2AppThread;
      readonly action: QuickActionTaken;
    }
  | { readonly type: "not-offered" };

export const takeQuickAction = Effect.fn("QuickActions.takeQuickAction")(function* <E, R>(input: {
  readonly command: MessageDispatchCommand;
  readonly click: QuickActionClick;
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly sourcesBeforeStored: ReadonlyArray<QuickActionSource>;
  readonly findMailSentFromHere: (mailId: string) => Effect.Effect<MailSentFromHere | null>;
  readonly mailWasUsed: (mailId: string) => Effect.Effect<boolean, E, R>;
}): Effect.fn.Return<QuickActionOutcome, E, R> {
  const { command, click, thread, runs } = input;
  const { actionId, text, from } = click;
  const notOffered = { type: "not-offered" } as const;
  if (!isSentByUser(command) || isSentForAnotherThread(command)) return notOffered;
  let sentAction: ComposerAction | undefined;
  if (from.type === "mail") {
    const mail = yield* input.findMailSentFromHere(from.mailId);
    sentAction = mail?.actions.find((candidate) => candidate.id === actionId);
    if (
      mail === null ||
      mail.origin !== "t3" ||
      mail.threadId !== thread.id ||
      Redacted.value(mail.key) !== Redacted.value(from.key) ||
      sentAction === undefined ||
      (yield* input.mailWasUsed(from.mailId))
    )
      return notOffered;
    for (const candidate of input.sourcesBeforeStored) {
      if (!candidate.onMailClick) continue;
      const updated = yield* candidate.onMailClick(thread, sentAction);
      if (updated !== null)
        return { type: "taken", thread: updated, action: { ...sentAction, mailId: from.mailId } };
    }
  }
  const sources = [...input.sourcesBeforeStored, storedSource];
  let source = storedSource;
  let offered: ThreadQuickActions | null = null;
  for (const candidate of sources) {
    offered = yield* candidate.actionsFor(thread, runs);
    if (offered !== null) {
      source = candidate;
      break;
    }
  }
  const action = offered?.actions.find((candidate) => candidate.id === actionId);
  if (offered === null || action === undefined) return notOffered;
  if (from.type === "socket" && !isSameOffer(from.offer, offered)) return notOffered;
  if (sentAction && !isSameQuickAction(sentAction, action)) return notOffered;
  return {
    type: "taken",
    thread: yield* source.onClick(thread, actionId, text, from),
    action: { ...action, ...(from.type === "mail" ? { mailId: from.mailId } : {}) },
  };
});
