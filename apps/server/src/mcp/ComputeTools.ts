import { CommandId, MessageId, type ComputeFailure, type ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import { ComputeService } from "../compute/ComputeService.ts";
import { ComputeStore, type ComputeStoreError } from "../compute/ComputeStore.ts";
import { failure, publicResult } from "../compute/Core.ts";
import { computeTools, isBoundTool, isComputeTool, isEntryTool } from "../compute/Tools.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Invocation from "./McpInvocationContext.ts";

type Access = Invocation.McpInvocationScope["compute"];

// An unbound descendant of a privileged caller remains restricted even if its effective grant
// set is empty. Otherwise it could ask its parent to run a command on its behalf.
const boundary = Effect.fn("ComputeTools.boundary")(function* (
  store: ComputeStore["Service"],
  service: ComputeService["Service"],
  thread: Invocation.McpThreadCaller,
): Effect.fn.Return<Access, ComputeFailure | ComputeStoreError> {
  const { threadId, computeRevision } = thread;
  const status = (yield* store.bindings.get(threadId))?.value;
  if (status?.binding) {
    if (status.revision !== computeRevision || status.binding.state !== "bound")
      return yield* failure("stale_binding");
    return "bound";
  }
  if (computeRevision !== undefined) return yield* failure("stale_binding");
  const caller = { kind: "thread", threadId } as const;
  let id: ThreadId | undefined = threadId;
  const seen = new Set<ThreadId>();
  while (id !== undefined) {
    if (seen.has(id)) return yield* failure("denied", "policy");
    seen.add(id);
    if ((yield* store.grants.forThread(id)).length > 0) {
      const { grants, runtimeMode, interactionMode } = yield* service.authority(caller, {
        threadId,
      });
      if (!grants.length) return id !== threadId ? "restricted" : undefined;
      const full = runtimeMode === "full-access" && interactionMode === "default";
      return full && grants.every(({ scope }) => scope.kind !== "raw") ? "open" : "granted";
    }
    id = (yield* store.delegations.get(id))?.value.parentThreadId;
  }
  if (!(yield* store.budget.get(1))?.value.policy.createWithoutAsking?.length) return undefined;
  const { grants } = yield* service.authority(caller, { threadId });
  return grants.length ? "offered" : undefined;
}, publicResult);

export const makeBoundary = Effect.gen(function* () {
  const store = yield* ComputeStore;
  const service = yield* ComputeService;
  return (thread: Invocation.McpThreadCaller) => boundary(store, service, thread);
});

export const permitted = (access: Access, method: string, name: string) => {
  if (isComputeTool(name))
    return (
      access !== undefined &&
      access !== "restricted" &&
      (access !== "offered" || method !== "tools/list" || isEntryTool(name))
    );
  if (!Invocation.isComputeConfined(access)) return true;
  if (method !== "tools/list" && method !== "tools/call") return false;
  if (access === "bound" || access === "restricted") return isBoundTool(name);
  // Remote forwarding and indirect launches do not carry the compute delegation edge.
  return !/^(?:t3_thread_(?:send|launch|handoff|fork)|create_threads|t3_environment_link|schedule_task|workflow_|t3_workflow_|tool_call)/.test(
    name,
  );
};

const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool);
const annotations = Context.make(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients);
const content = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

// `permitted` replaces the McpToolAccess checks: only the binding and grants decide these tools.
export const registrations = Effect.gen(function* () {
  const service = yield* ComputeService;
  const threads = yield* ThreadManagementService;
  const queue = (threadId: ThreadId) => (requestId: string, text: string) => {
    const id = `mcp:${encodeURIComponent(threadId)}:bind-compute:${encodeURIComponent(requestId)}`;
    return threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:${id}`),
        messageId: MessageId.make(`message:${id}`),
        threadId,
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not continue a thread in its sandbox", { threadId, cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
  };
  return yield* Effect.forEach(computeTools, ({ name, description, inputSchema, invoke }) =>
    decodeTool({ name, description, inputSchema }).pipe(
      Effect.orDie,
      Effect.map((tool) => ({
        tool,
        annotations,
        handle: (payload: unknown) =>
          Effect.withFiber<McpSchema.CallToolResult, McpSchema.InvalidParams>((fiber) => {
            const current = Context.getOrUndefined(fiber.context, Invocation.McpInvocationContext);
            if (!current?.thread || !permitted(current.compute, "tools/call", name)) {
              return Effect.fail(
                new McpSchema.InvalidParams({
                  message: "Compute requires an authorized T3 thread.",
                }),
              );
            }
            const { threadId } = current.thread;
            return invoke(service, { kind: "thread", threadId }, payload, queue(threadId)).pipe(
              Effect.match({
                onFailure: ({ code, reason, operationId }) =>
                  new McpSchema.CallToolResult({
                    isError: true,
                    content: content({ code, reason, operationId }),
                  }),
                onSuccess: (result) =>
                  new McpSchema.CallToolResult({ content: content(result ?? { ok: true }) }),
              }),
            );
          }),
      })),
    ),
  );
});
