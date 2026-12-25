import type { ThreadGatewayKey, ThreadId } from "@t3tools/contracts";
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
