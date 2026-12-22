import type {
  ComputeAdapter,
  ComputeEligibility,
  ComputeFailure,
  ComputeListInput,
  ComputeProvider,
  ComputeResources,
  ComputeTargetRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { observe } from "./Accounting.ts";
import { nextSandbox, startProblem } from "./Allowance.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { pickedProvider, publicResult, readBinding, ref, sameTarget } from "./Core.ts";
import { STOP_AHEAD_MS } from "./Drivers.ts";
import { inventoryView } from "./Placement.ts";
import type { ControllerPorts } from "./Routing.ts";
import { cannotStart } from "./Start.ts";

const usd = (micros: number) => micros / 1_000_000;

const reasonOf = ({ shared, distinctThreads }: ComputeEligibility, current: boolean) => {
  if (current) return "This thread works here.";
  if (shared)
    return "Use this one. This thread gets a new folder of its own there, with its own project. It does not touch the other thread's files.";
  return distinctThreads
    ? "This thread may use it. Other threads work there too."
    : "This thread may use it, and no thread works there now.";
};

export interface ComputeAdvice {
  readonly sandboxes: ReadonlyArray<
    Pick<ComputeEligibility, "available" | "activeJobs" | "roots" | "operations" | "shared"> & {
      readonly docker?: true;
      readonly target: ComputeTargetRef;
      readonly name: string;
      readonly provider: ComputeProvider;
      readonly reason: string;
      readonly readingAgeSeconds: number;
      readonly threads: number;
      readonly threadsOnHost?: number;
      readonly hourlyUsd: number;
      readonly endsAtMs?: number;
    }
  >;
  /** Absent where the thread may not make one. */
  readonly new?:
    | { readonly problem: string }
    | {
        readonly adapterId: ComputeAdapter["adapterId"];
        readonly provider: ComputeProvider;
        readonly product: string;
        readonly resources: ComputeResources;
        readonly ttlSeconds: number;
        readonly hourlyUsd: number;
        readonly maxCostMicros: number;
        /** The start itself costs money, besides `maxCostMicros`. */
        readonly startUsd?: number;
        readonly maxStartMicros?: number;
        readonly note?: string;
        /** Its project has Docker in the sandboxes T3 makes. */
        readonly docker?: true;
      };
}

/** What T3 would choose for a thread, best first, and what a new sandbox would cost it. */
export function advice(
  ports: ControllerPorts,
  list: (
    actor: ComputeActor,
    input: ComputeListInput,
  ) => Effect.Effect<ReadonlyArray<ComputeEligibility>, ComputeFailure>,
) {
  const { store, policy } = ports;
  const advise = Effect.fn("ComputeService.advise")(function* (
    actor: ComputeActor,
    input: ComputeListInput,
  ): Effect.fn.Return<ComputeAdvice, ComputeFailure | ComputeStoreError> {
    const { threadId } = input;
    const listed = yield* list(actor, input);
    const now = yield* Clock.currentTimeMillis;
    const current = (yield* readBinding(store, threadId)).status.binding?.target;
    const { items } = inventoryView(yield* observe(store));
    const sandboxes = listed.map((option) => {
      const { target, available, activeJobs, distinctThreads, roots, operations } = option;
      const { environmentId, provider, cost, sample, expiresAtMs } = target;
      const beside = items.filter(
        (item) => item.target.environmentId === environmentId && item.target.provider === provider,
      );
      return {
        target: ref(target),
        name: target.name,
        provider,
        reason: reasonOf(option, current !== undefined && sameTarget(current, target)),
        readingAgeSeconds: Math.round((now - sample.receivedAtMs) / 1000),
        available,
        activeJobs,
        threads: distinctThreads,
        // Each Boat sandbox has a machine of its own, so only Docker's share one.
        ...(provider === "sbx" && {
          threadsOnHost: new Set(beside.flatMap((item) => item.threadIds)).size,
        }),
        hourlyUsd: cost.kind === "metered" ? usd(cost.hourlyMicros) : 0,
        ...(expiresAtMs !== null && { endsAtMs: expiresAtMs - STOP_AHEAD_MS }),
        ...(option.shared && { shared: option.shared }),
        ...(target.docker && { docker: target.docker }),
        roots,
        operations,
      };
    });
    const { grants } = yield* policy.resolve(actor, threadId);
    const picked = yield* pickedProvider(store, threadId);
    const rights = grants.flatMap(({ issuer, scope }) =>
      scope.kind === "create" && (issuer !== "setting" || !picked || scope.adapterId === picked)
        ? [scope]
        : [],
    );
    const next = yield* nextSandbox(ports, threadId, rights, null, (adapter) =>
      startProblem(ports, threadId, adapter).pipe(Effect.orElseSucceed(() => null)),
    );
    if (!next) return { sandboxes };
    if ("problem" in next)
      return { sandboxes, new: { problem: cannotStart(next.problem).message } };
    const { adapter, rate, plan, docker } = next;
    const { resources, ttlSeconds, maxCostMicros } = plan;
    return {
      sandboxes,
      new: {
        adapterId: adapter.adapterId,
        provider: adapter.provider,
        product: rate.product,
        resources,
        ttlSeconds,
        hourlyUsd: usd(rate.hourlyMicros),
        maxCostMicros,
        ...(docker && { docker: true as const }),
        ...(next.startMicros !== undefined && {
          startUsd: usd(next.startMicros),
          maxStartMicros: next.startMicros,
          note: "The provider's plan has no included start left, so starting this one costs `startUsd` beyond its hours. The user allows that, and `maxStartMicros` in create_compute accepts it. Where a sandbox above has room, use it instead.",
        }),
      },
    };
  }, publicResult);
  return { advise };
}
