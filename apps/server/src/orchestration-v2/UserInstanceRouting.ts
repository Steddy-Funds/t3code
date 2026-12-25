import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  threadStartedByUser,
  userInstanceIdOf,
  userModelSelection,
} from "@t3tools/shared/namedProviderInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

type ThreadRecords = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "providerSessions" | "providerThreads" | "contextTransfers"
>;

const sessionIsBusy = Effect.fn("UserInstanceRouting.sessionIsBusy")(function* (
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

const canMove = Effect.fn("UserInstanceRouting.canMove")(function* (
  { thread, runs, providerSessions, providerThreads, contextTransfers }: ThreadRecords,
  from: ProviderInstanceId,
  to: ProviderInstanceId,
) {
  if (runs.some((run) => run.providerInstanceId === from)) return false;
  const current = providerThreads.find(({ id }) => id === thread.activeProviderThreadId);
  if (current?.providerInstanceId === to) return true;
  const contextNeedsSource = contextTransfers.some(
    (transfer) =>
      transfer.targetThreadId === thread.id &&
      transfer.status === "pending" &&
      (transfer.type === "merge_back" ||
        (transfer.type === "fork" && transfer.sourceProviderInstanceId !== to)),
  );
  if (contextNeedsSource) return false;
  for (const session of providerSessions) {
    if (session.providerInstanceId === to) continue;
    if (yield* sessionIsBusy(session, providerThreads)) return false;
  }
  return true;
});

const mappedSelection = Effect.fn("UserInstanceRouting.mappedSelection")(function* (
  projectId: OrchestrationV2AppThread["projectId"],
  selection: ModelSelection,
) {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const settings = yield* serverSettings.getSettings;
  if (userInstanceIdOf(settings, selection.instanceId) === selection.instanceId) return selection;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  if (Option.isNone(registry)) {
    yield* Effect.logWarning("A user's message can't be routed without the provider registry");
    return selection;
  }
  const providers = yield* registry.value.getProviders;
  return userModelSelection({ settings, providers, projectId, selection });
});

const keepPickOnFailure =
  <Picked>(picked: Picked) =>
  <E, R>(routed: Effect.Effect<Picked, E, R>): Effect.Effect<Picked, never, R> =>
    routed.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A user's message stays on the instance they picked", { cause }).pipe(
          Effect.as(picked),
        ),
      ),
    );

type RoutedCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "queued-run.edit" | "runtime-request.respond" }
>;

const routed = (command: OrchestrationV2Command): command is RoutedCommand =>
  command.type === "message.dispatch" || command.type === "runtime-request.respond"
    ? command.createdBy === "user"
    : command.type === "queued-run.edit" && command.modelSelection !== undefined;

export const routeUserCommand = Effect.fn("UserInstanceRouting.routeUserCommand")(function* (
  command: OrchestrationV2Command,
) {
  if (!routed(command)) return command;
  return yield* Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const records = yield* threads.getThreadRecords(
      command.threadId,
      ["runs", "providerSessions", "providerThreads", "contextTransfers"],
      {
        runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
        contextTransferStatuses: ["pending"],
      },
    );
    const { thread } = records;
    if (!threadStartedByUser(thread)) return command;
    const picked = command.modelSelection ?? thread.modelSelection;
    const modelSelection = yield* mappedSelection(thread.projectId, picked);
    return modelSelection.instanceId !== picked.instanceId &&
      (yield* canMove(records, picked.instanceId, modelSelection.instanceId))
      ? { ...command, modelSelection }
      : command;
  }).pipe(keepPickOnFailure(command));
});

export const routeUserLaunch = Effect.fn("UserInstanceRouting.routeUserLaunch")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  if (!threadStartedByUser(input)) return input;
  return yield* Effect.gen(function* () {
    if (input.reuseExistingThread === true && input.threadId !== undefined) {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      if (!threadStartedByUser(thread)) return input;
    }
    return {
      ...input,
      modelSelection: yield* mappedSelection(input.projectId, input.modelSelection),
    };
  }).pipe(keepPickOnFailure(input));
});
