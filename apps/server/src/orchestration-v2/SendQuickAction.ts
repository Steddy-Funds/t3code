import type { ClientSurface, OrchestrationV2SendQuickActionInput } from "@t3tools/contracts";
import { quickActionMessage } from "@t3tools/shared/quickActions";
import * as Effect from "effect/Effect";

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
  const {
    offer,
    actionId,
    typed,
    context,
    readAt: _readAt,
    timeZone: _timeZone,
    ...message
  } = input;
  const action = offer.actions.find((candidate) => candidate.id === actionId);
  if (action === undefined) return STALE;
  const command: MessageDispatchCommand = {
    ...message,
    ...quickActionMessage(action, typed, context),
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
