import type { ComputeSessionContext, OrchestrationV2ProviderThread } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { sameTarget } from "./Core.ts";
import type { RunLog } from "./workspace/RunLogs.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;

const nativeId = (thread: OrchestrationV2ProviderThread) =>
  thread.nativeThreadRef?.nativeId ?? undefined;

// An isolated session cannot opt back into a native surface through another server caller.
export function isolatedRuntime(
  runtime: Runtime,
  context: ComputeSessionContext,
  opened: {
    readonly modelSelection: ProviderAdapter.ProviderAdapterOpenSessionInput["modelSelection"];
    readonly gatewayKey: string;
    /** When the copied login gets too close to its end. */
    readonly signedInUntilMs: number;
    readonly log: RunLog;
  },
  /** Text put before each message, for a harness with no separate channel for turn context. */
  preamble?: {
    readonly turn: (current: ComputeSessionContext) => string;
    /** The turn has had its context, so this says none of it again. */
    readonly steer: string;
  },
): Runtime {
  const { binding } = context;
  const unsupported = () =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: runtime.driver,
        detail: "Native provider actions are unavailable for a sandbox. Resume with T3 context.",
      }),
    );
  /** The conversation this session started and can go on with. */
  let held: string | undefined;
  const valid = (
    input: Partial<Pick<ProviderAdapter.ProviderAdapterTurnInput, "threadId" | "runtimePolicy">>,
  ) => {
    const current = input.runtimePolicy?.compute?.binding;
    return (
      current !== undefined &&
      input.threadId === binding.threadId &&
      binding.revision === current.revision &&
      binding.workspaceId === current.workspaceId &&
      sameTarget(binding.target, current.target) &&
      input.runtimePolicy?.cwd === null &&
      !input.runtimePolicy.workspace
    );
  };
  const startTurn: Runtime["startTurn"] = (input) => {
    if (!valid(input)) return unsupported();
    const before = preamble?.turn(input.runtimePolicy.compute ?? context) ?? "";
    const started = runtime.startTurn({
      ...input,
      message: { ...input.message, text: before + input.message.text },
      ...(input.inlineContextLength === undefined
        ? {}
        : { inlineContextLength: before.length + input.inlineContextLength }),
    });
    return opened.log.begin(input.attemptId).pipe(
      Effect.andThen(started),
      Effect.onError(() => Effect.sync(() => (held = undefined))),
    );
  };
  return {
    instanceId: runtime.instanceId,
    driver: runtime.driver,
    providerSessionId: runtime.providerSessionId,
    get providerSession() {
      const session = runtime.providerSession;
      const c = session.capabilities;
      return {
        ...session,
        capabilities: {
          ...c,
          sessions: { ...c.sessions, supportsMultipleProviderThreadsPerSession: false },
          threads: {
            ...c.threads,
            canRollbackThread: false,
            canReadThreadSnapshot: false,
            canForkThread: false,
            canForkFromTurn: false,
            canForkWhileSourceRunning: false,
            canForkFromSubagentThread: false,
          },
          turns: { ...c.turns, supportsNativeResume: false, supportsNativeGoals: false },
          subagents: { ...c.subagents, supportsSubagents: false, canForkSubagentThread: false },
          checkpointing: {
            ...c.checkpointing,
            providerCanRollbackConversation: false,
            providerCanReadConversationSnapshot: false,
            providerRollbackReturnsSnapshot: false,
          },
        },
      };
    },
    events: runtime.events,
    canResumeAfterRestart: false,
    ...(runtime.getModelContextWindow
      ? { getModelContextWindow: runtime.getModelContextWindow }
      : {}),
    ...(runtime.isUsageLoginCurrent ? { isUsageLoginCurrent: runtime.isUsageLoginCurrent } : {}),
    ...(runtime.onTurnItemDelivered ? { onTurnItemDelivered: runtime.onTurnItemDelivered } : {}),
    ...(runtime.subscribeEvents ? { subscribeEvents: runtime.subscribeEvents } : {}),
    ...(runtime.injectHistory ? { injectHistory: runtime.injectHistory } : {}),
    continuesCompute: (input) =>
      Effect.map(
        Clock.currentTimeMillis,
        (now) =>
          held !== undefined &&
          valid(input) &&
          now < opened.signedInUntilMs &&
          ProviderAdapter.gatewayKeyDigest(input.runtimePolicy) === opened.gatewayKey &&
          input.modelSelection.instanceId === opened.modelSelection.instanceId &&
          input.modelSelection.model === opened.modelSelection.model,
      ),
    ensureThread: (input) =>
      valid(input)
        ? runtime
            .ensureThread(input)
            .pipe(Effect.tap((thread) => Effect.sync(() => (held = nativeId(thread)))))
        : unsupported(),
    startTurn,
    resumeTurn: (input) => {
      const { resume: _resume, ...turn } = ProviderAdapter.resumeTurnInput(input);
      return startTurn({
        ...turn,
        message: {
          ...turn.message,
          text: "Continue the interrupted task from the T3 handoff. Check for existing jobs before retrying work.",
        },
      });
    },
    interruptTurn: runtime.interruptTurn,
    steerTurn: (input) =>
      runtime.steerTurn({
        ...input,
        message: { ...input.message, text: (preamble?.steer ?? "") + input.message.text },
      }),
    respondToRuntimeRequest: runtime.respondToRuntimeRequest,
    resumeThread: (input) =>
      held !== undefined && held === nativeId(input.providerThread) && valid(input)
        ? Effect.succeed(input.providerThread)
        : unsupported(),
    readThreadSnapshot: unsupported,
    rollbackThread: unsupported,
    forkThread: unsupported,
  };
}
