import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderSessionManager from "./ProviderSessionManager.ts";

export const sessionIsBusy = Effect.fn("ProviderSessionBusy.sessionIsBusy")(function* (
  session: OrchestrationV2ProviderSession,
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
) {
  const sessions = yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2);
  if (Option.isNone(sessions)) return true;
  const live = yield* sessions.value.get(session.id);
  if (Option.isNone(live)) return false;
  const runtime = live.value;
  const probes =
    !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
    runtime.hasPendingBackgroundWork !== undefined
      ? [runtime.hasPendingBackgroundWork]
      : providerThreads.flatMap((providerThread) =>
          providerThread.providerSessionId === session.id &&
          runtime.hasPendingBackgroundWorkForThread !== undefined
            ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
            : [],
        );
  for (const probe of probes) {
    if (yield* probe) return true;
  }
  return false;
});
