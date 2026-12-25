import type { OrchestrationV2AppThread, ThreadGatewayKey, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { GatewayKeys } from "./GatewayKeys.ts";

export const markOfStart = Effect.fn("GatewayBudget.markOfStart")(function* (starter: {
  readonly callerId: ThreadId | undefined;
  readonly spendsSpareTokensThere?: boolean | undefined;
}) {
  const { nameForStart } = yield* GatewayKeys;
  const name = yield* nameForStart(
    starter.callerId === undefined
      ? { spendsSpareTokens: starter.spendsSpareTokensThere === true }
      : { threadId: starter.callerId },
  );
  return name === "spare"
    ? ({ gatewayKey: "spare" } satisfies { gatewayKey: ThreadGatewayKey })
    : {};
});

const NO_SPARE_KEY =
  "This machine has no usable key for spare tokens with this provider, so the thread runs on the provider's own key. Tell the user.";

export const wordOnSpareKey = Effect.fn("GatewayBudget.wordOnSpareKey")(function* (
  thread: Pick<OrchestrationV2AppThread, "gatewayKey" | "modelSelection" | "worktreePath">,
  projectFolder: string | undefined,
) {
  if (thread.gatewayKey !== "spare") return undefined;
  const { choiceOf } = yield* GatewayKeys;
  const { name } = yield* choiceOf(
    thread.modelSelection.instanceId,
    "spare",
    thread.worktreePath ?? projectFolder,
  );
  return name === "spare" ? undefined : NO_SPARE_KEY;
});
