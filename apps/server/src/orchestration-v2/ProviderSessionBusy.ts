import type {
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProviderSessionManager from "./ProviderSessionManager.ts";

export const runsCommands = (
  runtime: Pick<ProviderAdapterSessionRuntime, "hasLiveCommands">,
  providerThread: OrchestrationV2ProviderThread,
) => runtime.hasLiveCommands?.(providerThread) ?? Effect.succeed(false);

export const sessionIsBusy = Effect.fn("ProviderSessionBusy.sessionIsBusy")(function* (
  sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"],
  session: OrchestrationV2ProviderSession,
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
) {
  const live = yield* sessions.get(session.id);
  if (Option.isNone(live)) return false;
  const runtime = live.value;
  const probes =
    !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
    runtime.hasPendingBackgroundWork !== undefined
      ? [runtime.hasPendingBackgroundWork]
      : providerThreads.flatMap((providerThread) =>
          providerThread.providerSessionId === session.id
            ? [
                runtime.hasPendingBackgroundWorkForThread?.(providerThread) ??
                  Effect.succeed(false),
                runsCommands(runtime, providerThread),
              ]
            : [],
        );
  for (const probe of probes) {
    if (yield* probe) return true;
  }
  return false;
});

export const threadIsBusy = Effect.fn("ProviderSessionBusy.threadIsBusy")(function* (
  sessions: ProviderSessionManager.ProviderSessionManagerV2["Service"],
  {
    providerSessions,
    providerThreads,
  }: Pick<OrchestrationV2ThreadProjection, "providerSessions" | "providerThreads">,
  { providerThreadId }: Pick<OrchestrationV2Run, "providerThreadId">,
) {
  const thread = providerThreads.find(({ id }) => id === providerThreadId);
  const session = providerSessions.find(({ id }) => id === thread?.providerSessionId);
  return session !== undefined && (yield* sessionIsBusy(sessions, session, providerThreads));
});
