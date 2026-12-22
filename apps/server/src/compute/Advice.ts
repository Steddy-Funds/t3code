import type {
  ComputeAdapter,
  ComputeEligibility,
  ComputeFailure,
  ComputeListInput,
  ComputeProvider,
  ComputeResources,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { observe } from "./Accounting.ts";
import { nextSandbox } from "./Allowance.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { publicResult, readBinding, ref, sameTarget } from "./Core.ts";
import { inventoryView } from "./Placement.ts";
import type { ControllerPorts } from "./Routing.ts";
import { cannotStart } from "./Start.ts";

const usd = (micros: number) => micros / 1_000_000;

const reasonOf = ({ shared, distinctThreads }: ComputeEligibility, current: boolean) => {
  if (current) return "This thread works here.";
  if (shared)
    return "It runs for another thread and has room. This thread would get a folder of its own there.";
  return distinctThreads
    ? "This thread may use it. Other threads work there too."
    : "This thread may use it, and no thread works there now.";
};

export interface ComputeAdvice {
  readonly sandboxes: ReadonlyArray<
    Pick<ComputeEligibility, "available" | "activeJobs" | "roots" | "operations" | "shared"> & {
      readonly target: ComputeTargetRef;
      readonly name: string;
      readonly provider: ComputeProvider;
      readonly reason: string;
      /** Of a thread that works in it. Absent while no thread works there. */
      readonly project?: string;
      readonly sameProject?: boolean;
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
      };
}

/** What T3 would choose for a thread, best first, and what a new sandbox would cost it. */
export function advice(
  { store, policy, workspaces }: ControllerPorts,
  list: (
    actor: ComputeActor,
    input: ComputeListInput,
  ) => Effect.Effect<ReadonlyArray<ComputeEligibility>, ComputeFailure>,
) {
  const advise = Effect.fn("ComputeService.advise")(function* (
    actor: ComputeActor,
    input: ComputeListInput,
  ): Effect.fn.Return<ComputeAdvice, ComputeFailure | ComputeStoreError> {
    const { threadId } = input;
    const listed = yield* list(actor, input);
    const now = yield* Clock.currentTimeMillis;
    const current = (yield* readBinding(store, threadId)).status.binding?.target;
    const { items } = inventoryView(yield* observe(store));
    const projectOf = (id: ThreadId) =>
      workspaces.project(id).pipe(Effect.orElseSucceed(() => null));
    const own = yield* projectOf(threadId);
    const sandboxes = yield* Effect.forEach(listed, (option) =>
      Effect.gen(function* () {
        const { target, available, activeJobs, distinctThreads, roots, operations } = option;
        const { environmentId, provider, cost, sample, expiresAtMs } = target;
        const beside = items.filter(
          (item) =>
            item.target.environmentId === environmentId && item.target.provider === provider,
        );
        const [holder] = items.find((item) => sameTarget(item.target, target))?.threadIds ?? [];
        const project = holder ? yield* projectOf(holder) : null;
        return {
          target: ref(target),
          name: target.name,
          provider,
          reason: reasonOf(option, current !== undefined && sameTarget(current, target)),
          ...(project && { project: project.title, sameProject: project.id === own?.id }),
          readingAgeSeconds: Math.round((now - sample.receivedAtMs) / 1000),
          available,
          activeJobs,
          threads: distinctThreads,
          // Each Boat sandbox has a machine of its own, so only Docker's share one.
          ...(provider === "sbx" && {
            threadsOnHost: new Set(beside.flatMap((item) => item.threadIds)).size,
          }),
          hourlyUsd: cost.kind === "metered" ? usd(cost.hourlyMicros) : 0,
          ...(expiresAtMs !== null && { endsAtMs: expiresAtMs }),
          ...(option.shared && { shared: option.shared }),
          roots,
          operations,
        };
      }),
    );
    const { grants } = yield* policy.resolve(actor, threadId);
    const next = grants.some(({ scope }) => scope.kind === "create")
      ? yield* nextSandbox(store, threadId)
      : null;
    if (!next) return { sandboxes };
    if ("problem" in next)
      return { sandboxes, new: { problem: cannotStart(next.problem).message } };
    const { adapter, rate, plan } = next;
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
      },
    };
  }, publicResult);
  return { advise };
}
