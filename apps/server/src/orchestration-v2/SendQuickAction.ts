import type { ClientSurface, OrchestrationV2SendQuickActionInput } from "@t3tools/contracts";
import { quickActionMessage } from "@t3tools/shared/quickActions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { MessageDispatchCommand } from "./QuickActions.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const STALE = { type: "stale" } as const;

export const sendQuickAction = Effect.fn("SendQuickAction.sendQuickAction")(function* (
  input: OrchestrationV2SendQuickActionInput,
  sender: {
    readonly managesProviders: boolean;
    readonly clientSurface?: ClientSurface | undefined;
  },
) {
  const { offer, actionId, typed, context, readAt, timeZone, clock, ...message } = input;
  const action = offer.actions.find((candidate) => candidate.id === actionId);
  if (action === undefined) return STALE;
  const sentAt = yield* DateTime.now;
  const seenAt = Option.getOrElse(
    readAt === undefined ? Option.none() : DateTime.make(readAt),
    () => sentAt,
  );
  const command: MessageDispatchCommand = {
    ...message,
    ...quickActionMessage(action, typed, context, {
      now: DateTime.toEpochMillis(seenAt),
      ...(timeZone !== undefined && { timeZone }),
      ...(clock !== undefined && { clock }),
    }),
    ...(sender.clientSurface === undefined ? {} : { clientSurface: sender.clientSurface }),
    type: "message.dispatch",
    createdBy: "user",
    creationSource: input.creationSource === "mobile" ? "mobile" : "web",
    quickActionClick: { actionId, text: typed, from: { type: "socket", offer } },
  };
  return yield* ThreadMessageIntake.dispatchCommand(command, sender).pipe(
    Effect.map((result) => ({ type: "sent" as const, command, result })),
    Effect.catchTags({ OrchestratorQuickActionNotOfferedError: () => Effect.succeed(STALE) }),
  );
});
