import type { ComputeFailure, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import { ComputeService } from "../compute/ComputeService.ts";
import { ComputeStore, type ComputeStoreError } from "../compute/ComputeStore.ts";
import { failure, publicResult } from "../compute/Core.ts";
import { computeTools, isComputeTool } from "../compute/Tools.ts";
import * as Invocation from "./McpInvocationContext.ts";

type Access = Invocation.McpInvocationScope["compute"];

// An unbound descendant of a privileged caller remains restricted even if its effective grant
// set is empty. Otherwise it could ask its parent to run a command on its behalf.
export const boundary = Effect.fn("ComputeTools.boundary")(function* (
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
  let id: ThreadId | undefined = threadId;
  const seen = new Set<ThreadId>();
  while (id !== undefined) {
    if (seen.has(id)) return yield* failure("denied", "policy");
    seen.add(id);
    if ((yield* store.grants.forThread(id)).length > 0) {
      const scopes = yield* service.authorized({ kind: "thread", threadId }, { threadId });
      return scopes.length ? "granted" : id !== threadId ? "restricted" : undefined;
    }
    id = (yield* store.delegations.get(id))?.value.parentThreadId;
  }
  return undefined;
}, publicResult);

export const makeBoundary = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ComputeStore));
  const service = Option.getOrUndefined(yield* Effect.serviceOption(ComputeService));
  return (thread: Invocation.McpThreadCaller) =>
    store && service
      ? boundary(store, service, thread)
      : thread.computeRevision !== undefined || store || service
        ? Effect.fail(failure("unavailable", "policy"))
        : Effect.undefined;
});

const localTools = new Set(["delegate_task", "task_status", "task_cancel"]);
export const permitted = (access: Access, method: string, name: string) => {
  if (isComputeTool(name)) return access === "bound" || access === "granted";
  if (access === undefined) return true;
  if (method !== "tools/list" && method !== "tools/call") return false;
  if (access === "bound" || access === "restricted") return localTools.has(name);
  // Remote forwarding and indirect launches do not carry the compute delegation edge.
  return !/^(?:t3_thread_(?:send|launch|handoff|fork)|create_threads|t3_environment_link|schedule_task|workflow_|t3_workflow_|tool_call)/.test(
    name,
  );
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = Option.getOrUndefined(yield* Effect.serviceOption(ComputeService));
    if (!service) return;
    const server = yield* McpServer.McpServer;
    const annotations = Context.make(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients);
    for (const { name, description, inputSchema, invoke } of computeTools) {
      yield* server.addTool({
        tool: Schema.decodeUnknownSync(McpSchema.Tool)({ name, description, inputSchema }),
        annotations,
        handle: (payload) =>
          Effect.withFiber((fiber) => {
            const current = Context.getOrUndefined(fiber.context, Invocation.McpInvocationContext);
            if (!current?.thread || !permitted(current.compute, "tools/call", name)) {
              return Effect.fail(
                new McpSchema.InvalidParams({
                  message: "Compute requires an authorized T3 thread.",
                }),
              );
            }
            return invoke(
              service,
              { kind: "thread", threadId: current.thread.threadId },
              payload,
            ).pipe(
              Effect.match({
                onFailure: ({ code, reason, operationId }) =>
                  new McpSchema.CallToolResult({
                    isError: true,
                    content: [
                      { type: "text", text: JSON.stringify({ code, reason, operationId }) },
                    ],
                  }),
                onSuccess: (result) =>
                  new McpSchema.CallToolResult({
                    content: [{ type: "text", text: JSON.stringify(result ?? { ok: true }) }],
                  }),
              }),
            );
          }),
      });
    }
  }),
);
