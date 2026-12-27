import {
  type ClientSurface,
  type FireClientSurface,
  FireError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { Fire } from "../fire/Fire.ts";
import { makeRemind } from "../fire/FireReminders.ts";
import { handlerGroup } from "./handlerGroup.ts";

const fireSurfaceOf = (surface: ClientSurface | undefined): FireClientSurface | undefined =>
  surface === "desktop" || surface === "web" || surface === "mobile" ? surface : undefined;

export const fireHandlers = Effect.fn("ws.fireHandlers")(function* (
  session: AuthenticatedSession,
  socketClientSurface?: ClientSurface,
) {
  const fire = yield* Fire;
  const remind = yield* makeRemind;
  const userOnly = <A>(action: Effect.Effect<A, FireError>) =>
    session.issuedByCli
      ? Effect.fail(
          new FireError({
            reason: "refused",
            detail: "Use Fire and forget from a paired client.",
          }),
        )
      : action;
  const socketSurface = fireSurfaceOf(socketClientSurface);
  const sessionSurface: FireClientSurface | undefined =
    session.client.deviceType === "mobile" || session.client.deviceType === "tablet"
      ? "mobile"
      : undefined;
  return handlerGroup<`fire.${string}`>()({
    [WS_METHODS.fireSend]: (input) => {
      const clientSurface = socketSurface ?? sessionSurface ?? input.clientSurface;
      return userOnly(fire.send(clientSurface === undefined ? input : { ...input, clientSurface }));
    },
    [WS_METHODS.fireMove]: (input) => userOnly(fire.move(input)),
    [WS_METHODS.fireRemind]: (input) => userOnly(remind(input)),
  });
});
