import type { ComputeFailure, ComputeGrant, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import { ComputeService } from "../compute/ComputeService.ts";
import { ComputeStore, type ComputeStoreError } from "../compute/ComputeStore.ts";
import { isFull } from "../compute/Authority.ts";
import { failure, isUnasked, mayRunInSandbox, operationId, publicResult } from "../compute/Core.ts";
import { askForMachine } from "../compute/MachineAccess.ts";
import {
  answersAgain,
  outside,
  refusal,
  SILENT_NEXT,
  silentRefusal,
  stoppedRefusal,
} from "../compute/Refusals.ts";
import { nextWaits, queueNext, SILENT, withdrawNext } from "../compute/SwitchMessage.ts";
import {
  computeTools,
  isBoundTool,
  isComputeTool,
  isDelegationTool,
  isListedTool,
  isRunTool,
  leavesNext,
} from "../compute/Tools.ts";
import { runningWork } from "../orchestration-v2/RunningWork.ts";
import type { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ThreadHandoff } from "../peer/handoff/ThreadHandoff.ts";
import * as Invocation from "./McpInvocationContext.ts";

type Access = Invocation.McpInvocationScope["compute"];
type Boundary = Pick<Invocation.McpInvocationScope, "compute" | "machines">;

/** Gives more on a machine than to fill one folder there. */
const isRaw = ({ scope }: ComputeGrant) => scope.kind === "raw" && !scope.deploy;

/** The raw machines an ancestor can use, now or after its user changes its mode back. */
const rawHeld = Effect.fn("ComputeTools.rawHeld")(function* (
  service: ComputeService["Service"],
  threadId: ThreadId,
  live: readonly ComputeGrant[],
) {
  const raw = live.filter(isRaw);
  if (!raw.length) return raw;
  const authority = yield* service.authority({ kind: "thread", threadId }, { threadId }).pipe(
    Effect.catchIf(
      ({ code }) => code === "not_found",
      () => Effect.succeed(null),
    ),
  );
  if (!authority) return [];
  return isFull(authority)
    ? raw.filter(({ grantId }) => authority.grants.some((g) => g.grantId === grantId))
    : raw;
});

/**
 * How long a call may take that waits for a silent sandbox. Codex's calls go through `fetch`, which
 * gives up after five minutes without an answer. The thread's next turn waits on, without a limit.
 */
const HOLD_MS = 4 * 60_000;

/** Reading an earlier run costs nothing, so it needs neither the setting nor a grant. */
const readsRuns = Effect.fn("ComputeTools.readsRuns")(
  function* (
    store: ComputeStore["Service"],
    service: ComputeService["Service"],
    threadId: ThreadId,
  ): Effect.fn.Return<Boundary, ComputeFailure | ComputeStoreError> {
    if (!(yield* store.runs.some())) return {};
    const authority = yield* service.authority({ kind: "thread", threadId }, { threadId });
    return authority.own && isFull(authority) ? { compute: "runs" } : {};
  },
  // Failing to read it takes no other tool away.
  Effect.orElseSucceed((): Boundary => ({})),
);

// A descendant that lacks an ancestor's raw machine must not ask that ancestor to run a command.
const boundary = Effect.fn("ComputeTools.boundary")(function* (
  store: ComputeStore["Service"],
  service: ComputeService["Service"],
  thread: Invocation.McpThreadCaller,
): Effect.fn.Return<Boundary, ComputeFailure | ComputeStoreError> {
  const { threadId, computeRevision } = thread;
  const caller = { kind: "thread", threadId } as const;
  const status = (yield* store.bindings.get(threadId))?.value;
  if (status?.binding) {
    if (status.revision !== computeRevision || status.binding.state !== "bound")
      return yield* failure("stale_binding");
    const authority = yield* service.authority(caller, { threadId });
    if (!authority.own || !isFull(authority)) return { compute: "bound" };
    const machines = yield* service
      .machines(caller, { threadId })
      .pipe(Effect.orElseSucceed(() => []));
    const maySwitch = yield* service.maySwitch(threadId).pipe(Effect.orElseSucceed(() => false));
    return {
      compute: maySwitch ? "bound_root" : "bound_ask",
      machines: machines.map(({ environmentId }) => environmentId),
    };
  }
  if (computeRevision !== undefined) return yield* failure("stale_binding");
  if (status?.onMachine && !(yield* store.delegations.get(threadId)))
    return { compute: "switched" };
  const now = yield* Clock.currentTimeMillis;
  const above: ComputeGrant[] = [];
  let granted = false;
  let id: ThreadId | undefined = threadId;
  const seen = new Set<ThreadId>();
  while (id !== undefined) {
    if (seen.has(id)) return yield* failure("denied", "policy");
    seen.add(id);
    const live = (yield* store.grants.forThread(id))
      .map((row) => row.value)
      .filter((grant) => grant.revokedAtMs === null && grant.expiresAtMs > now);
    granted ||= live.length > 0;
    if (id !== threadId) above.push(...(yield* rawHeld(service, id, live)));
    id = (yield* store.delegations.get(id))?.value.parentThreadId;
  }
  if (!granted) {
    // Only the setting can still offer something. Failing to read it takes no other tool away.
    const offered = Effect.gen(function* () {
      if (!(yield* store.budget.get(1))?.value.policy.createWithoutAsking?.length) return false;
      return (yield* service.authority(caller, { threadId })).grants.length > 0;
    });
    return (yield* offered.pipe(Effect.orElseSucceed(() => false)))
      ? { compute: "offered" }
      : yield* readsRuns(store, service, threadId);
  }
  const authority = yield* service.authority(caller, { threadId });
  const { grants } = authority;
  if (above.some(({ grantId }) => !grants.some((own) => own.grantId === grantId)))
    return { compute: grants.length ? "granted" : "restricted" };
  if (!grants.length) return yield* readsRuns(store, service, threadId);
  if (grants.every(isUnasked)) return { compute: "offered" };
  return mayRunInSandbox(authority) && !grants.some(isRaw)
    ? { compute: "open" }
    : { compute: "granted" };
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
      (access !== "runs" || isRunTool(name)) &&
      (method !== "tools/list" || isListedTool(access, name))
    );
  if (!Invocation.isComputeConfined(access)) return true;
  if (method !== "tools/list" && method !== "tools/call") return false;
  if (access === "restricted") return isDelegationTool(name);
  if (access !== "granted") return isBoundTool(name, access !== "bound");
  // Remote forwarding and indirect launches do not carry the compute delegation edge.
  return !/^(?:t3_thread_(?:send|launch|handoff|fork)|create_threads|t3_environment_link|schedule_task|workflow_|t3_workflow_|tool_call)/.test(
    name,
  );
};

const decodeTool = Schema.decodeUnknownEffect(McpSchema.Tool);
const annotations = Context.make(McpSchema.EnabledWhen, Invocation.hiddenFromOutsideClients);
/** Claude defers T3's tools, so one asked for a sandbox made up its own before it looked for this. */
export const toolMeta = (name: string) =>
  name === "switch_to_sandbox" ? { _meta: { "anthropic/alwaysLoad": true } } : {};
const content = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];

// `permitted` replaces the McpToolAccess checks: only the binding and grants decide these tools.
export const registrations = Effect.fnUntraced(function* ({
  propose,
  checkMove,
  projectProblem,
}: Pick<ThreadHandoff["Service"], "propose"> &
  Pick<ThreadLaunchService["Service"], "checkMove" | "projectProblem">) {
  const service = yield* ComputeService;
  const threads = yield* ThreadManagementService;
  // Each call looks at what the others left for the next turn.
  const switchLock = yield* KeyedLock.make<ThreadId>();
  /** The run a thread is in. */
  const runOf = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.map(({ runs }) => runs.find(({ status }) => status === "running")?.id ?? null),
      Effect.orElseSucceed(() => null),
    );
  return yield* Effect.forEach(computeTools, ({ name, description, inputSchema, hints, invoke }) =>
    decodeTool({ name, description, inputSchema, annotations: hints, ...toolMeta(name) }).pipe(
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
                  message:
                    "This thread may not use this sandbox tool. If the user asked for a sandbox, stop and tell them.",
                }),
              );
            }
            const { threadId } = current.thread;
            const actor = { kind: "thread", threadId } as const;
            // One with a `target` runs on a machine, whatever became of the sandbox.
            const elsewhere = Predicate.hasProperty(payload, "target");
            const inSandbox = !outside.has(name) && !elsewhere;
            const explain = Effect.fnUntraced(function* (
              error: ComputeFailure,
              calledAtMs: number,
            ) {
              if (inSandbox && (error.code === "unavailable" || error.code === "outcome_unknown")) {
                const cutOff = error.code === "outcome_unknown";
                const read = service
                  .binding(actor, { threadId })
                  .pipe(Effect.orElseSucceed(() => null));
                let status = yield* read;
                const run = yield* runOf(threadId);
                if (status?.connection === "connecting" || status?.connection === "unreachable") {
                  const heldMs = (yield* Clock.currentTimeMillis) - calledAtMs;
                  yield* service
                    .outwait(threadId)
                    .pipe(Effect.timeoutOption(Math.max(0, HOLD_MS - heldMs)), Effect.ignore);
                  status = yield* read;
                  if (status?.connection === "ready") return answersAgain(error);
                }
                const stopped = status?.connection === "stopped";
                const goesOn = stopped
                  ? status?.ended?.silentSinceMs !== undefined &&
                    (status.continues || status.cannotContinue)
                  : status?.continuesIfSilent !== undefined;
                if (status && (stopped || goesOn)) {
                  // A second one in a row is left only when a person writes.
                  const again = status.ended?.again || status.againIfSilent;
                  const by = yield* switchLock
                    .withLock(
                      threadId,
                      Effect.gen(function* () {
                        const asked = (yield* read)?.switching;
                        const moves = asked && !asked.problem;
                        const waits = yield* nextWaits(threads, threadId);
                        if (waits === "agent" || (moves && (asked.byAgent || asked.onwardTo)))
                          return "asked";
                        if (!goesOn || again) return;
                        if (waits) return "itself";
                        if (current.thread?.subagent) return "task";
                        // Not where a person moves the thread, or the turn has ended.
                        if (moves || run === null || run !== (yield* runOf(threadId))) return;
                        return (yield* queueNext(
                          threads,
                          threadId,
                          `${SILENT}${operationId()}`,
                          SILENT_NEXT,
                          "The sandbox stopped answering",
                        ))
                          ? "itself"
                          : undefined;
                      }).pipe(Effect.uninterruptible),
                    )
                    .pipe(
                      // A switch holds it while it asks another machine. Codex gives up on a call
                      // after 5 minutes, and this one can have waited for most of them.
                      Effect.timeoutOrElse({
                        duration: "20 seconds",
                        orElse: () => Effect.succeed("asked" as const),
                      }),
                    );
                  const own = current.compute !== "bound";
                  if (stopped) return stoppedRefusal(status, cutOff, own, by);
                  if (by || again) return silentRefusal(cutOff, own, by);
                }
              }
              const bound = current.thread?.computeRevision !== undefined;
              if (error.code !== "denied") return refusal(name, error, undefined, bound);
              const mode = yield* service
                .authority(actor, { threadId })
                .pipe(Effect.orElseSucceed(() => undefined));
              return refusal(name, error, mode && { ...mode, elsewhere }, bound);
            });
            const invoked = invoke(service, actor, payload, {
              next: (...message) => queueNext(threads, threadId, ...message),
              checkMove: (baseRef) => checkMove(threadId, baseRef),
              projectProblem: projectProblem(threadId),
              waits: Effect.map(nextWaits(threads, threadId), (by) => by !== null),
              withdrawNext: withdrawNext(threads, threadId),
              stillRuns: runningWork(threads, threadId).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not read what still runs", { threadId, error }).pipe(
                    Effect.as([]),
                  ),
                ),
              ),
              ask: (input) => askForMachine(threads, service, actor, input),
              move: (input) =>
                propose(current, input).pipe(
                  Effect.as(null),
                  Effect.catch(({ message }) => Effect.succeed(message)),
                ),
            });
            return Effect.flatMap(Clock.currentTimeMillis, (calledAtMs) =>
              (leavesNext(name) ? switchLock.withLock(threadId, invoked) : invoked).pipe(
                Effect.matchEffect({
                  onFailure: (error) =>
                    explain(error, calledAtMs).pipe(
                      Effect.map(
                        (refused) =>
                          new McpSchema.CallToolResult({
                            isError: true,
                            content: content(refused),
                          }),
                      ),
                    ),
                  onSuccess: (result) =>
                    Effect.succeed(
                      new McpSchema.CallToolResult({ content: content(result ?? { ok: true }) }),
                    ),
                }),
              ),
            );
          }),
      })),
    ),
  );
});
