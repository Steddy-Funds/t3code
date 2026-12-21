import type { ComputeSessionContext } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as Effect from "effect/Effect";
import { sameTarget } from "./Core.ts";

type Runtime = ProviderAdapter.ProviderAdapterV2SessionRuntime;

// An isolated session cannot opt back into a native surface through another server caller.
export function isolatedRuntime(
  runtime: Runtime,
  context: ComputeSessionContext,
  /** Text put before each message, for a harness with no separate channel for turn context. */
  preamble?: (current: ComputeSessionContext) => string,
): Runtime {
  const { binding } = context;
  const refuse = (detail: string) =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({ driver: runtime.driver, detail }),
    );
  const unsupported = () =>
    refuse("Native provider actions are unavailable for a sandbox. Resume with T3 context.");
  const imagesOnly = ({ message }: Pick<ProviderAdapter.ProviderAdapterV2TurnInput, "message">) =>
    message.attachments.every(isProviderNativeImageAttachment)
      ? Effect.void
      : refuse("A sandbox accepts image bytes only. Put other files in its workspace.");
  let latest = context;
  const valid = (
    input: Pick<ProviderAdapter.ProviderAdapterV2TurnInput, "threadId" | "runtimePolicy">,
  ) => {
    const current = input.runtimePolicy.compute?.binding;
    return (
      current &&
      input.threadId === binding.threadId &&
      binding.revision === current.revision &&
      binding.workspaceId === current.workspaceId &&
      binding.policyRevision === current.policyRevision &&
      sameTarget(binding.target, current.target) &&
      input.runtimePolicy.cwd === null &&
      !input.runtimePolicy.workspace
    );
  };
  const startTurn: Runtime["startTurn"] = (input) => {
    if (!valid(input)) return unsupported();
    latest = input.runtimePolicy.compute ?? latest;
    const before = preamble?.(latest) ?? "";
    return Effect.andThen(
      imagesOnly(input),
      runtime.startTurn({
        ...input,
        message: { ...input.message, text: before + input.message.text },
        ...(input.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: before.length + input.inlineContextLength }),
      }),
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
    ...(runtime.subscribeEvents ? { subscribeEvents: runtime.subscribeEvents } : {}),
    ...(runtime.injectHistory ? { injectHistory: runtime.injectHistory } : {}),
    ensureThread: (input) => (valid(input) ? runtime.ensureThread(input) : unsupported()),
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
      Effect.andThen(
        imagesOnly(input),
        runtime.steerTurn({
          ...input,
          message: { ...input.message, text: (preamble?.(latest) ?? "") + input.message.text },
        }),
      ),
    respondToRuntimeRequest: runtime.respondToRuntimeRequest,
    resumeThread: unsupported,
    readThreadSnapshot: unsupported,
    rollbackThread: unsupported,
    forkThread: unsupported,
  };
}
