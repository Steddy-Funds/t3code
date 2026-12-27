import { FireError, WS_METHODS } from "@t3tools/contracts";

import { handlerGroup } from "./handlerGroup.ts";

const unavailable = new FireError({
  reason: "unavailable",
  detail: "This server can't fire messages yet.",
});

export const fireHandlers = handlerGroup<`fire.${string}`>()({
  [WS_METHODS.fireSend]: () => unavailable,
  [WS_METHODS.fireMove]: () => unavailable,
});
