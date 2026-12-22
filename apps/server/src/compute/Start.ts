import {
  type ComputeAdapter,
  type ComputeBudget,
  type ComputeFailure,
  ComputeSandboxStart,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeThreadStart,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { quotaUse } from "./Accounting.ts";
import type { bindings } from "./Bindings.ts";
import type { capacity } from "./Capacity.ts";
import {
  failure,
  fingerprint,
  operationId,
  publicResult,
  readBinding,
  ref,
  refused,
  sameTarget,
} from "./Core.ts";
import { connectionOf, dimensions, hasEnded, providerRank } from "./Placement.ts";
import { awaitConnection, type ControllerPorts } from "./Routing.ts";

const GIB = 1024 ** 3;
const WANTED = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB };
const LEAST = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: GIB };
const MAX_TTL_SECONDS = 4 * 60 * 60;
/** Between choosing the time and charging for it. A create past the limits' end is refused. */
const SPARE_SECONDS = 5;

// For apps that don't know the reasons. The others word them themselves.
const TEXT: Record<ComputeStartProblem["reason"], string> = {
  agent: "This agent can't run in a sandbox.",
  agent_version: "This agent's version can't run in a sandbox.",
  agent_login: "This agent's login on this machine can't be used in a sandbox.",
  access_mode: "This access mode can't run in a new sandbox.",
  interaction_mode: "Plan mode can't run in a new sandbox.",
  no_repository: "A sandbox needs a Git repository.",
  no_commit: "A sandbox needs a first commit.",
  submodules: "A project with submodules can't be copied to a sandbox.",
  subfolder: "Only a repository's top folder can go into a sandbox yet.",
  limits_ended: "The spending limits for sandboxes have ended.",
  no_room: "There is no room for another sandbox.",
  spending_cap: "The spending limit for sandboxes is reached.",
  signed_out: "The sandbox provider is signed out.",
  not_running: "The sandbox provider isn't running.",
  no_answer: "The sandbox provider didn't answer.",
  needs_setting: "The sandbox provider needs a setting.",
  copy: "The project couldn't be copied to the sandbox.",
  other: "The sandbox wasn't created.",
};

export class ComputeStartFailure extends Schema.TaggedError<ComputeStartFailure>()(
  "ComputeStartFailure",
  { start: ComputeSandboxStart },
) {
  override get message(): string {
    return TEXT[this.start.problem?.reason ?? "other"];
  }
}

export const cannotStart = (problem: ComputeStartProblem, start: ComputeSandboxStart = {}) =>
  new ComputeStartFailure({ start: { ...start, problem } });

export interface ComputeStartInput {
  readonly threadId: ThreadId;
  /** Null when it can't be read. Then only a saved snapshot can fill the sandbox. */
  readonly source: { readonly commit: string; readonly branch?: string } | null;
  readonly onProgress: (
    stage: "create" | "copy",
    start: ComputeSandboxStart,
  ) => Effect.Effect<void>;
}

/** The person sees one of the reasons above. Only the log tells what was refused. */
const logged =
  (threadId: ThreadId, step: string) =>
  <A, R>(effect: Effect.Effect<A, ComputeFailure, R>) =>
    effect.pipe(
      Effect.tapError(({ code, reason }) =>
        Effect.logWarning("Could not start a thread in a sandbox", {
          threadId,
          step,
          code,
          reason,
        }),
      ),
    );

const createProblem = (
  error: ComputeFailure,
  { provider }: ComputeAdapter,
  { policy, reservedMicros, committedMicros }: ComputeBudget,
  costMicros: number,
): ComputeStartProblem => {
  const { code, reason, quota } = error;
  if (quota) return { reason: "no_room", quota };
  const spend = { usedMicros: reservedMicros + committedMicros, limitMicros: policy.capMicros };
  // The provider also answers `cap`, for a start that it would charge for itself.
  if (reason === "cap" && spend.usedMicros + costMicros > spend.limitMicros)
    return { reason: "spending_cap", spend, limitsEndAtMs: policy.endsAtMs };
  if (code === "denied" && reason === "provider")
    return { reason: "needs_setting", command: "sbx settings set browser.enabled false" };
  if (code === "unsupported_surface" && reason === "provider") return { reason: "not_running" };
  if (reason === "signed_out") return { reason: "signed_out" };
  if (code === "unavailable")
    return { reason: reason === "quota" && provider === "sbx" ? "not_running" : "no_answer" };
  return { reason: refused(error) ? "other" : "no_answer" };
};

/** Makes the sandbox a thread starts in, or goes on in once its earlier one has ended. */
export function starts(
  ports: ControllerPorts,
  { create, stop }: Pick<ReturnType<typeof capacity>, "create" | "stop">,
  { bind, continueIn, leave }: Pick<ReturnType<typeof bindings>, "bind" | "continueIn" | "leave">,
) {
  const { store, policy } = ports;
  const actorOf = (threadId: ThreadId) => ({ kind: "thread", threadId }) as const;

  /** The cheapest product of each provider that may be used without asking, in their fixed order. */
  const readChoices = Effect.fn("ComputeStart.readChoices")(function* () {
    const budget = (yield* store.budget.get(1))?.value;
    const choices = [];
    for (const adapterId of budget?.policy.createWithoutAsking ?? []) {
      const adapter = (yield* store.adapters.get(adapterId))?.value;
      const [rate] = (budget?.policy.rates ?? [])
        .filter((rate) => rate.adapterId === adapterId)
        .sort((a, b) => a.hourlyMicros - b.hourlyMicros);
      if (adapter?.enabled && adapter.capabilities.includes("create") && rate)
        choices.push({ adapter, rate });
    }
    choices.sort((a, b) => providerRank(a.adapter.provider) - providerRank(b.adapter.provider));
    return budget && choices.length ? { budget, choices } : null;
  });

  const startPlace = Effect.fn("ComputeService.startPlace")(function* () {
    const found = yield* readChoices();
    const now = yield* Clock.currentTimeMillis;
    if (!found || now < found.budget.policy.startsAtMs) return null;
    const { startInSandbox, endsAtMs } = found.budget.policy;
    const place: ComputeThreadStart = {
      default: startInSandbox === false ? "machine" : "sandbox",
      ...(now >= endsAtMs && { problem: { reason: "limits_ended", limitsEndAtMs: endsAtMs } }),
    };
    return place;
  }, publicResult);

  /**
   * The sandbox T3 made for the thread, if it still runs, and the number of the next one. A create
   * whose answer was lost blocks the next until its time is over: it may have made one.
   */
  const latest = Effect.fn("ComputeStart.latest")(function* (threadId: ThreadId) {
    const now = yield* Clock.currentTimeMillis;
    for (let next = 0; ; next++) {
      const clientRequestId = `start:${next}`;
      const receipt = (yield* store.operations.byRequest({
        namespace: fingerprint(["thread", threadId]),
        threadId,
        verb: "create",
        clientRequestId,
      }))?.value;
      if (!receipt) return { clientRequestId, target: null };
      if (receipt.state === "failed") continue;
      if (!receipt.target) {
        if ((receipt.quote?.validUntilMs ?? 0) > now) return yield* failure("outcome_unknown");
        continue;
      }
      const target = (yield* store.targets.get(receipt.target.targetId))?.value;
      if (target && target.status !== "stopping" && !hasEnded(target, receipt.target, now))
        return { clientRequestId, target };
    }
  }, publicResult);

  /** One that can't be stopped now ends at its deadline, or is used by the next try. */
  const discard = (threadId: ThreadId, target: ComputeSandboxTarget) =>
    stop(actorOf(threadId), {
      threadId,
      target: ref(target),
      clientRequestId: operationId(),
    }).pipe(Effect.ignore);

  const make = Effect.fn("ComputeStart.make")(function* (
    { threadId, onProgress }: ComputeStartInput,
    start: ComputeSandboxStart,
  ) {
    const found = yield* readChoices().pipe(
      publicResult,
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
    if (!found) return yield* cannotStart({ reason: "other" }, start);
    const { policy: limits } = found.budget;
    let firstRefusal: ComputeStartFailure | null = null;
    for (const { adapter, rate } of found.choices) {
      const { provider, name: adapterName, adapterId } = adapter;
      const here = { ...start, provider, adapterName };
      yield* onProgress("create", here);
      const no = (problem: ComputeStartProblem) => cannotStart(problem, here);
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = Math.min(
        MAX_TTL_SECONDS,
        limits.maxTtlSeconds,
        Math.floor((limits.endsAtMs - now) / 1000) - SPARE_SECONDS,
      );
      if (ttlSeconds < 60)
        return yield* no({ reason: "limits_ended", limitsEndAtMs: limits.endsAtMs });
      const { inUse, sandboxes } = yield* quotaUse(store, now).pipe(
        Effect.mapError(() => no({ reason: "other" })),
      );
      const resources = { ...WANTED };
      for (const key of dimensions)
        resources[key] = Math.min(WANTED[key], limits.quota[key] - inUse[key]);
      if (dimensions.some((key) => resources[key] < LEAST[key]))
        return yield* no({
          reason: "no_room",
          quota: { asked: LEAST, inUse, limit: limits.quota, sandboxes },
        });
      const { clientRequestId } = yield* latest(threadId).pipe(
        logged(threadId, "latest"),
        Effect.mapError(() => no({ reason: "no_answer" })),
      );
      const maxCostMicros = Math.ceil((rate.hourlyMicros * ttlSeconds) / 3600);
      const made = yield* create(actorOf(threadId), {
        threadId,
        clientRequestId,
        adapterId,
        product: rate.product,
        resources,
        ttlSeconds,
        maxCostMicros,
      }).pipe(logged(threadId, "create"), Effect.result);
      if (Result.isSuccess(made)) return { target: made.success, start: here };
      const problem = createProblem(made.failure, adapter, found.budget, maxCostMicros);
      if (!refused(made.failure)) return yield* no(problem);
      firstRefusal ??= no(problem);
    }
    return yield* firstRefusal ?? cannotStart({ reason: "other" }, start);
  });

  const connect = Effect.fn("ComputeStart.connect")(function* (
    threadId: ThreadId,
    target: ComputeSandboxTarget,
  ) {
    const authority = yield* policy.resolve(actorOf(threadId), threadId);
    while (true) {
      yield* awaitConnection(ports, authority, target);
      const row = (yield* store.targets.get(target.targetId))?.value;
      const connection = connectionOf(row, target, yield* Clock.currentTimeMillis);
      if (connection === "ready") return;
      if (connection !== "connecting") return yield* failure("unavailable", "channel");
    }
  }, publicResult);

  const fill = Effect.fn("ComputeStart.fill")(function* (
    { threadId, source }: ComputeStartInput,
    target: ComputeSandboxTarget,
  ) {
    const actor = actorOf(threadId);
    const { status } = yield* readBinding(store, threadId);
    const request = { threadId, target: ref(target), clientRequestId: operationId() };
    if (status.binding) {
      const continued = yield* continueIn(actor, {
        ...request,
        bindingRevision: status.revision,
      }).pipe(
        Effect.catchIf(
          ({ code, reason }) => code === "not_found" && reason === "digest",
          () => Effect.succeed(null),
        ),
      );
      if (continued) return { restoredAtMs: continued.savedAtMs };
    }
    if (!source) return yield* failure("not_found", "workspace");
    yield* bind(actor, {
      ...request,
      clientRequestId: operationId(),
      expectedRevision: status.revision,
      source: { kind: "revision", ...source },
    });
    return {};
  }, publicResult);

  const startSandbox = Effect.fn("ComputeService.startSandbox")(function* (
    input: ComputeStartInput,
  ) {
    const { threadId, source, onProgress } = input;
    const commit: ComputeSandboxStart = source ? { commit: source.commit } : {};
    const { target: running } = yield* latest(threadId).pipe(
      logged(threadId, "latest"),
      Effect.mapError(() => cannotStart({ reason: "no_answer" }, commit)),
    );
    // Its create runs to its end, so that a stop always finds the sandbox it has to end.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { target, start } = running
          ? { target: running, start: { ...commit, provider: running.provider } }
          : yield* make(input, commit);
        const here: ComputeSandboxStart = { ...start, targetName: target.name };
        const { status } = yield* readBinding(store, threadId).pipe(
          Effect.mapError(() => cannotStart({ reason: "other" }, here)),
        );
        if (status.binding?.state === "bound" && sameTarget(status.binding.target, target))
          return here;
        return yield* restore(
          Effect.gen(function* () {
            yield* onProgress("create", here);
            yield* connect(threadId, target).pipe(
              logged(threadId, "connect"),
              Effect.mapError(() => cannotStart({ reason: "no_answer" }, here)),
            );
            yield* onProgress("copy", here);
            const filled = yield* fill(input, target).pipe(
              logged(threadId, "copy"),
              Effect.mapError(({ reason }) =>
                cannotStart({ reason: reason === "channel" ? "no_answer" : "copy" }, here),
              ),
            );
            return { ...here, ...filled };
          }),
        ).pipe(Effect.onError(() => discard(threadId, target)));
      }),
    );
  });

  /** Gives up what `startSandbox` made, so that the thread starts on this machine. */
  const dropSandbox = Effect.fn("ComputeService.dropSandbox")(function* (threadId: ThreadId) {
    const target = yield* latest(threadId).pipe(
      Effect.map((found) => found.target),
      Effect.catchIf(
        ({ code }) => code === "outcome_unknown",
        () => Effect.succeed(null),
      ),
    );
    // Bound to one that has ended, or to one it was given, it would still not run here.
    const { status } = yield* readBinding(store, threadId);
    if (status.binding)
      yield* leave(actorOf(threadId), {
        threadId,
        bindingRevision: status.revision,
        clientRequestId: operationId(),
      });
    if (target) yield* discard(threadId, target);
  }, publicResult);

  return { startPlace, startSandbox, dropSandbox };
}
