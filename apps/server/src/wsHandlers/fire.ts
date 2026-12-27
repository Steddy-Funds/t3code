import { FireError, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { Fire } from "../fire/Fire.ts";
import { handlerGroup } from "./handlerGroup.ts";

export const fireHandlers = Effect.fn("ws.fireHandlers")(function* (session: AuthenticatedSession) {
  const fire = yield* Fire;
  const userOnly = <A>(action: Effect.Effect<A, FireError>) =>
    session.issuedByCli
      ? Effect.fail(
          new FireError({
            reason: "refused",
            detail: "Send or move a fired message from a paired client.",
          }),
        )
      : action;
  return handlerGroup<`fire.${string}`>()({
    [WS_METHODS.fireSend]: (input) => userOnly(fire.send(input)),
    [WS_METHODS.fireMove]: (input) => userOnly(fire.move(input)),
    [WS_METHODS.fireRemind]: (_input) =>
      userOnly(
        Effect.fail(
          new FireError({
            reason: "unavailable",
            detail: "Draft reminders are not available yet.",
          }),
        ),
      ),
  });
});
