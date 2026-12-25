import type { OrchestrationV2SendQuickActionInput } from "@t3tools/contracts";
import { quickActionMessage } from "@t3tools/shared/quickActions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { MessageDispatchCommand } from "./QuickActions.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const STALE = { type: "stale" } as const;

export const sendQuickAction = Effect.fn("SendQuickAction.sendQuickAction")(function* (
  input: OrchestrationV2SendQuickActionInput,
  sender: { readonly managesProviders: boolean },
) {
  const { offer, actionId, typed, context, timeZone, clock, ...message } = input;
  const action = offer.actions.find((candidate) => candidate.id === actionId);
  if (action === undefined) return STALE;
  const command: MessageDispatchCommand = {
    ...message,
    ...quickActionMessage(action, typed, context, {
      now: yield* Clock.currentTimeMillis,
      ...(timeZone !== undefined && { timeZone }),
      ...(clock !== undefined && { clock }),
    }),
    type: "message.dispatch",
    createdBy: "user",
    quickActionClick: { actionId, text: typed, from: { type: "socket", offer } },
  };
  return yield* ThreadMessageIntake.dispatchCommand(command, sender).pipe(
    Effect.map((result) => ({ type: "sent" as const, command, result })),
    Effect.catchTags({ OrchestratorQuickActionNotOfferedError: () => Effect.succeed(STALE) }),
  );
});
