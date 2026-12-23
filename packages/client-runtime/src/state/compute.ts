import {
  COMPUTE_MACHINE,
  type ComputeBinding,
  type ComputeBindingStatus,
  type ComputeBudget,
  type ComputeCaptureExceptions,
  type ComputeChanges,
  type ComputeChangesInput,
  type ComputeEligibleTarget,
  type ComputeExtraStart,
  ComputeFailure,
  ComputeFailureCode,
  ComputeFailureReason,
  type ComputeFiles,
  type ComputeHold,
  type ComputeInventory,
  type ComputeLeftOut,
  type ComputeProvider,
  type ComputeProviders,
  type ComputeResources,
  type ComputeReturnInput,
  type ComputeReuseCost,
  type ComputeSandboxes,
  type ComputeSandboxRow,
  type ComputeSandboxTarget,
  type ComputeSaveProblem,
  type ComputeSnapshotEntry,
  type ComputeStartProblem,
  type ComputeStartMachinesInput,
  type ComputeTargetRef,
  type ComputeThreadStartInput,
  type ComputeUnsaved,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type OrchestrationV2Run,
  type ProjectEntry,
  SANDBOX_SIZES,
  SandboxSize,
  type ScopedThreadRef,
  type ThreadId,
  type VcsStatusResult,
  WS_METHODS,
} from "@t3tools/contracts";
import { sha256 } from "@noble/hashes/sha2";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { type M, msg, part, plural } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import { resendAfterSocketLoss } from "../operations/commands.ts";
import {
  type EnvironmentRpcFailure,
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  type EnvironmentRpcUnavailableError,
  type EnvironmentUnaryRpcTag,
  isLostTransportCause,
  requestGuarded,
} from "../rpc/client.ts";
import { ACTIVE_RUN, threadInSandbox } from "../worktreeSetup.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { formatGiB } from "./machineFormat.ts";
import { revisionedQuery } from "./revisionedQuery.ts";
import {
  type AtomCommandResult,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createGuardedEnvironmentRpcQueryAtomFamily,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "./runtime.ts";

const isComputeFailure = Schema.is(ComputeFailure);
const carriesComputeFailure = Schema.is(
  Schema.Struct({
    _tag: Schema.Literals(["ComputeFailure", "TerminalComputeError"]),
    code: ComputeFailureCode,
    reason: Schema.optionalKey(ComputeFailureReason),
  }),
);
const requestKey = (...parts: readonly unknown[]) => JSON.stringify(parts);
/** An unsettled request is remembered while the app runs, so not by its text, which can hold a key. */
const requestDigest = (...parts: readonly unknown[]) =>
  sha256(new TextEncoder().encode(requestKey(...parts))).join();

/** The first attempt may have been applied, so only the same request id is safe to send again. */
export function computeOutcomeUnknown(cause: Cause.Cause<unknown>): boolean {
  if (isLostTransportCause(cause)) return true;
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return (
    isComputeFailure(error) &&
    (error.code === "outcome_unknown" || (error.code === "busy" && error.reason === "idempotency"))
  );
}

/**
 * Gives each request its id. One whose outcome is unknown keeps its id, so sending the same input
 * again asks about the first attempt instead of creating, leasing or binding twice. In a `series`
 * only until another request of it succeeds: the same input then undoes that one.
 */
export function createComputeRequestIds(newId: () => string) {
  const unsettled = new Map<string, string>();
  /** The unsettled ones that ended without an answer, each with its series. */
  const cutOff = new Map<string, string>();
  return {
    idFor(key: string): string {
      const id = unsettled.get(key) ?? newId();
      unsettled.set(key, id);
      cutOff.delete(key);
      return id;
    },
    settled(key: string, exit: Exit.Exit<unknown, unknown>, series = key) {
      if (exit._tag === "Failure" && computeOutcomeUnknown(exit.cause)) {
        cutOff.set(key, series);
        return;
      }
      unsettled.delete(key);
      if (exit._tag === "Failure") return;
      for (const [other, itsSeries] of cutOff)
        if (itsSeries === series) {
          unsettled.delete(other);
          cutOff.delete(other);
        }
    },
  };
}

/**
 * The server finishes a return also when the line drops. Once the thread has left its sandbox, the
 * same request only reads what stayed there. Before that it could run beside the first one.
 */
const returnOnce = (input: ComputeReturnInput) => {
  const { threadId, bindingRevision } = input;
  const request = requestGuarded(WS_METHODS.computeReturn, input);
  const unknown = Effect.fail(new ComputeFailure({ code: "outcome_unknown" }));
  let sent = false;
  return resendAfterSocketLoss(
    Effect.suspend(() => {
      if (sent)
        return requestGuarded(WS_METHODS.computeBinding, { threadId }).pipe(
          Effect.flatMap(({ binding }) =>
            binding?.revision === bindingRevision ? unknown : request,
          ),
        );
      sent = true;
      return request;
    }),
  ).pipe(
    Effect.catchCauseIf(
      (cause) => isLostTransportCause(cause),
      () => unknown,
    ),
  );
};

type WithoutRequestId<Input> = Input extends unknown ? Omit<Input, "clientRequestId"> : never;
interface Target<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

export function createComputeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: { readonly newId: () => string },
) {
  const requestIds = createComputeRequestIds(options.newId);
  const scheduler = createAtomCommandScheduler();

  // No stream carries bindings, so an open thread rereads its own: an agent or another device can
  // change it.
  const binding = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:binding",
    tag: WS_METHODS.computeBinding,
    staleTimeMs: 5_000,
    refreshIntervalMs: 20_000,
  });
  const threadStart = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:thread-start",
    tag: WS_METHODS.computeThreadStart,
    staleTimeMs: 5_000,
    refreshIntervalMs: 60_000,
  });
  const startMachines = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:start-machines",
    tag: WS_METHODS.computeStartMachines,
    staleTimeMs: 5_000,
    refreshIntervalMs: 60_000,
  });
  const targets = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:targets",
    tag: WS_METHODS.computeList,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const elsewherePlaces = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:elsewhere-places",
    tag: WS_METHODS.computeElsewherePlaces,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const grants = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:grants",
    tag: WS_METHODS.computeGrants,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const snapshot = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:snapshot",
    tag: WS_METHODS.computeSnapshot,
    idleTtlMs: 0,
  });
  const run = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:run",
    tag: WS_METHODS.computeRun,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  // A sandbox's agent goes on committing, so what was shown before is no longer it.
  const commits = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:commits",
    tag: WS_METHODS.computeCommits,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  // Read when shown and when the thread did something, never on a timer: that would keep a sandbox
  // awake.
  const files = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:files",
    tag: WS_METHODS.computeFiles,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const file = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:file",
    tag: WS_METHODS.computeFile,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const changes = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:changes",
    tag: WS_METHODS.computeChanges,
    staleTimeMs: 0,
    idleTtlMs: 0,
    since: {
      ask: (input, { digest }) => (digest ? { ...input, known: digest } : input),
      complete: (answer, previous) => {
        if (!answer.unchanged) return answer;
        const { savedAtMs: _, ...same } = previous;
        return {
          ...same,
          ...(answer.savedAtMs !== undefined && { savedAtMs: answer.savedAtMs }),
        };
      },
    },
  });
  const searchFiles = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:search-files",
    tag: WS_METHODS.computeSearchFiles,
    staleTimeMs: 0,
    idleTtlMs: 0,
  });
  const commitChanges = createGuardedEnvironmentRpcQueryAtomFamily(runtime, {
    label: "compute:commit-changes",
    tag: WS_METHODS.computeCommitChanges,
    idleTtlMs: 0,
  });
  /**
   * The top folder and the `open` ones of a thread's sandbox as one tree. A new one is read. `top`
   * has the oldest `savedAtMs` of them all.
   */
  const folders = (
    environmentId: EnvironmentId,
    sandbox: ComputeChangesInput,
    open: Iterable<string>,
    revision: string,
  ) => {
    // A folder comes after the one it is in.
    const reads = ["", ...[...open].sort()].map((path) => ({
      path,
      atom: revisionedQuery(files({ environmentId, input: { ...sandbox, path } }), revision),
    }));
    return Atom.readable(
      (get) => {
        const entries = new Map<string, ProjectEntry>();
        const loading = new Set<string>();
        let truncated = false;
        let failure: Cause.Cause<unknown> | null = null;
        let top: ComputeFiles | null = null;
        let oldest = Infinity;
        for (const { path, atom } of reads) {
          const result = get(atom);
          // The folder it is in may no longer have it.
          if (path !== "" && entries.get(path)?.kind !== "directory") continue;
          if (result.waiting || AsyncResult.isInitial(result)) loading.add(path);
          if (AsyncResult.isFailure(result)) failure ??= result.cause;
          const found = AsyncResult.getOrElse(result, () => null);
          truncated ||= found?.truncated === true;
          oldest = Math.min(oldest, found?.savedAtMs ?? Infinity);
          for (const { name, kind } of found?.entries ?? []) {
            const at = path === "" ? name : `${path}/${name}`;
            entries.set(at, { path: at, kind: kind === "directory" ? kind : "file" });
          }
          if (path === "") top = found;
        }
        // Each folder can come from the last save by itself, and one title speaks for all.
        if (top !== null && oldest < Infinity) top = { ...top, savedAtMs: oldest };
        return { top, entries: [...entries.values()], loading, truncated, failure };
      },
      (refresh) => reads.forEach(({ atom }) => refresh(atom)),
    );
  };
  // Of every thread's sandbox, with the money for administrators, so nothing of it outlives the view.
  const inventory = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "compute:inventory",
    tag: WS_METHODS.computeSubscribeInventory,
    idleTtlMs: 0,
  });
  const rows = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "compute:sandboxes",
    tag: WS_METHODS.computeSubscribeSandboxes,
    idleTtlMs: 0,
  });

  const providerFeed = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "compute:providers",
    tag: WS_METHODS.computeSubscribeProviders,
    idleTtlMs: 0,
  });
  const changedProviders = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ComputeProviders | null>(null).pipe(
      Atom.withLabel(`compute:changed-providers:${environmentId}`),
    ),
  );
  /** A change answers with the list as it is then, which the stream may bring much later. */
  const providers = Atom.family((environmentId: EnvironmentId) => {
    const feed = providerFeed({ environmentId, input: {} });
    return Atom.readable(
      (get) => {
        const changed = get(changedProviders(environmentId));
        return AsyncResult.map(get(feed), (seen) =>
          changed !== null && changed.observedAtMs >= seen.observedAtMs ? changed : seen,
        );
      },
      (refresh) => refresh(feed),
    ).pipe(Atom.withLabel(`compute:providers:${environmentId}`));
  });
  const showProviders = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    changed: ComputeProviders,
  ) => registry.set(changedProviders(environmentId), changed);

  const command = <
    TTag extends EnvironmentUnaryRpcTag,
    Input extends EnvironmentRpcInput<TTag> & { readonly clientRequestId: string },
  >(
    tag: TTag,
    onSuccess?: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      result: EnvironmentRpcSuccess<TTag>,
    ) => void,
    execute?: (
      input: Input,
    ) => Effect.Effect<
      EnvironmentRpcSuccess<TTag>,
      EnvironmentRpcFailure<TTag> | EnvironmentRpcUnavailableError,
      EnvironmentSupervisor
    >,
  ) => {
    const base = createEnvironmentRpcCommand<R, E, TTag, Input>(runtime, {
      label: tag,
      tag,
      ...(execute && { execute }),
      scheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) =>
          requestKey(
            environmentId,
            "threadId" in input
              ? input.threadId
              : // Stopping one sandbox can take minutes and holds no other up.
                tag === WS_METHODS.computeStopSandbox && "target" in input
                ? input.target
                : tag,
          ),
      },
      onSuccess: ({ environmentId }, registry, result) =>
        Effect.sync(() => onSuccess?.(registry, environmentId, result)),
      onSettled: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          if (onSuccess !== undefined || tag === WS_METHODS.computeSetBudget)
            registry.refresh(providerFeed({ environmentId, input: {} }));
          // The streams resend only now and then, but start with the current state.
          registry.refresh(inventory({ environmentId, input: {} }));
          registry.refresh(rows({ environmentId, input: {} }));
          if (!("threadId" in input)) return;
          const target = { environmentId, input: { threadId: input.threadId as ThreadId } };
          registry.refresh(binding(target));
          registry.refresh(targets(target));
          if (
            tag === WS_METHODS.computeGrant ||
            tag === WS_METHODS.computeRevoke ||
            tag === WS_METHODS.computeAnswerMachine ||
            tag === WS_METHODS.computeCreate
          )
            registry.refresh(grants(target));
        }),
    });
    type Request = Target<WithoutRequestId<Input>>;
    const run = (registry: AtomRegistry.AtomRegistry, { environmentId, input }: Request) =>
      Effect.suspend(() => {
        const key = requestDigest(tag, environmentId, input);
        // Those that answer with the list of providers can each undo another.
        const series = onSuccess === undefined ? key : requestKey("providers", environmentId);
        return base
          .run(registry, {
            environmentId,
            input: { ...input, clientRequestId: requestIds.idFor(key) } as unknown as Input,
          })
          .pipe(Effect.onExit((exit) => Effect.sync(() => requestIds.settled(key, exit, series))));
      });
    return { label: base.label, run, permissionAtom: base.permissionAtom };
  };

  return {
    binding,
    threadStart,
    startMachines,
    /** Whether this connection may give a new thread a machine. */
    startMachinesPermissionAtom: (environmentId: EnvironmentId | null) =>
      createCommandPermissions(runtime, WS_METHODS.computeStartMachines).permissionAtom(
        environmentId,
      ),
    targets,
    elsewherePlaces,
    grants,
    snapshot,
    run,
    commits,
    files,
    folders,
    file,
    changes,
    searchFiles,
    commitChanges,
    inventory: (environmentId: EnvironmentId) => inventory({ environmentId, input: {} }),
    rows: (environmentId: EnvironmentId) => rows({ environmentId, input: {} }),
    rowsPermissionAtom: (environmentId: EnvironmentId) =>
      createCommandPermissions(runtime, WS_METHODS.computeSubscribeSandboxes).permissionAtom(
        environmentId,
      ),
    /** Whether this connection administers sandboxes there: the inventory's own scopes. */
    adminAtom: (environmentId: EnvironmentId | null) =>
      createCommandPermissions(runtime, WS_METHODS.computeSubscribeInventory).permissionAtom(
        environmentId,
      ),
    bind: command(WS_METHODS.computeBind),
    unbind: command(WS_METHODS.computeUnbind),
    returnToMachine: command(WS_METHODS.computeReturn, undefined, returnOnce),
    replace: command(WS_METHODS.computeReplace),
    move: command(WS_METHODS.computeMove),
    switch: command(WS_METHODS.computeSwitch),
    capture: command(WS_METHODS.computeCapture),
    bringCommits: command(WS_METHODS.computeBringCommits),
    create: command(WS_METHODS.computeCreate),
    lease: command(WS_METHODS.computeLease),
    release: command(WS_METHODS.computeRelease),
    stop: command(WS_METHODS.computeStop),
    stopSandbox: command(WS_METHODS.computeStopSandbox),
    grant: command(WS_METHODS.computeGrant),
    revoke: command(WS_METHODS.computeRevoke),
    answerMachine: command(WS_METHODS.computeAnswerMachine),
    setBudget: command(WS_METHODS.computeSetBudget),
    providers,
    testProvider: createEnvironmentRpcCommand(runtime, {
      label: WS_METHODS.computeTestProvider,
      tag: WS_METHODS.computeTestProvider,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(providerFeed({ environmentId, input: {} }))),
    }),
    saveProvider: command(WS_METHODS.computeSaveProvider, showProviders),
    setUpProvider: command(WS_METHODS.computeSetUpProvider, showProviders),
    cancelSetUp: createEnvironmentRpcCommand(runtime, {
      label: WS_METHODS.computeCancelSetUp,
      tag: WS_METHODS.computeCancelSetUp,
      onSuccess: ({ environmentId }, registry, result) =>
        Effect.sync(() => showProviders(registry, environmentId, result)),
    }),
    removeProvider: command(WS_METHODS.computeRemoveProvider, showProviders),
    orderProviders: command(WS_METHODS.computeOrderProviders, showProviders),
    allowLink: command(WS_METHODS.computeAllowLink, showProviders),
    configureAdapter: command(WS_METHODS.computeConfigureAdapter),
    runElsewhere: command(WS_METHODS.computeRunElsewhere),
    stopElsewhere: createEnvironmentRpcCommand(runtime, {
      label: WS_METHODS.computeStopElsewhere,
      tag: WS_METHODS.computeStopElsewhere,
    }),
  };
}

export const sameComputeTarget = (a: ComputeTargetRef, b: ComputeTargetRef) =>
  a.targetId === b.targetId && a.generation === b.generation;

/** T3 Code names the sandboxes it creates with 32 random digits; lists show the first eight. */
export const computeShortName = (name: string): string =>
  name.replace(/^(t3-[0-9a-f]{8})[0-9a-f]{24}$/, "$1");

/** A kind this client doesn't know goes by its adapter's name. */
export function computeProviderName(
  provider: ComputeProvider,
  resolve: M,
  adapterName: string = provider,
): string {
  switch (provider) {
    case "sbx":
      return resolve(msg({ context: "product name" })`Docker Sandboxes`);
    case "boat":
      return resolve(msg({ context: "product name" })`Boat`);
    default:
      return adapterName;
  }
}

/** Who runs a sandbox, also where that provider belongs to a linked machine. */
export const computeTargetProvider = (
  { provider, via }: Pick<ComputeSandboxTarget, "provider" | "via">,
  resolve: M,
) => computeProviderName(via?.provider ?? provider, resolve, via?.name);

/** Whole micros of a dollar; amounts under a cent keep their digits so none reads as free. */
export function formatMicros(micros: number): string {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: micros > 0 && micros < 10_000 ? 6 : 2,
  }).format(micros / 1_000_000);
}

/** What `ttlSeconds` costs at an hourly rate, rounded up as the server charges it. */
export function computeCostMicros(hourlyMicros: number, ttlSeconds: number): number {
  return Math.ceil((hourlyMicros * ttlSeconds) / 3600);
}

/** An hour costs fractions of a cent, which a price rounded like an amount would hide. */
export const formatHourly = (micros: number): string => {
  const digits = micros === 0 || micros >= 100_000 ? 2 : micros >= 1_000 ? 3 : 6;
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Math.min(digits, 3),
    maximumFractionDigits: digits,
  }).format(micros / 1_000_000);
};

// The server counts from the moment every provider has listed its sandboxes, up to 15 seconds later.
const LEASE_DELAY_SECONDS = 20;

/** The longest reservation the server takes at `nowMs`, and one that lasts until the sandbox stops. */
export function computeLeaseSeconds(
  { cost, expiresAtMs, provider }: Pick<ComputeEligibleTarget, "cost" | "expiresAtMs" | "provider">,
  budget: Pick<ComputeBudget, "policy" | "monthlyFromMs"> | undefined,
  nowMs: number,
): { readonly max: number; readonly untilStop: number | null } {
  const until = (endMs: number) => Math.floor((endMs - nowMs) / 1000) - LEASE_DELAY_SECONDS;
  const untilStop = expiresAtMs === null ? null : until(expiresAtMs);
  const limits =
    cost.kind === "included"
      ? [cost.maxTtlSeconds]
      : // The limits here are for what this server pays, which isn't what a linked machine lends.
        budget && provider !== COMPUTE_MACHINE
        ? [
            budget.policy.maxTtlSeconds,
            // What runs on after a month counts in the next one.
            ...(budget.monthlyFromMs === undefined ? [until(budget.policy.endsAtMs)] : []),
          ]
        : [];
  return {
    max: Math.min(until(cost.validUntilMs), untilStop ?? Number.POSITIVE_INFINITY, ...limits),
    untilStop,
  };
}

/** A `price` that a linked machine pays. */
export const computePaidBy = (price: string, machine: string, resolve: M): string =>
  resolve(msg`${{ price }}, paid by ${{ machine }}`);

export function computeCostLabel(
  cost:
    | { readonly kind: Exclude<ComputeReuseCost["kind"], "metered"> }
    | {
        readonly kind: "metered";
        readonly hourlyMicros: number;
        readonly paidBy?: string | undefined;
      },
  resolve: M,
): string {
  switch (cost.kind) {
    case "included":
      return resolve(msg({ context: "sandbox that adds no cost" })`No extra cost`);
    case "metered": {
      const price = resolve(msg`${{ price: formatHourly(cost.hourlyMicros) }} an hour`);
      return cost.paidBy ? computePaidBy(price, cost.paidBy, resolve) : price;
    }
    case "unknown":
      return resolve(msg("Cost unknown"));
  }
}

/** A time of day, with its date unless that is today. */
export const computeTimeLabel = (atMs: number) => {
  const day = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
  // oxlint-disable-next-line effecttsgo/global-date -- The reader's own day, outside any Effect.
  const isToday = day.format(atMs) === day.format(Date.now());
  return new Intl.DateTimeFormat(undefined, {
    ...(!isToday && { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(atMs);
};

/** A size in GB, without the zero of a whole one. */
export const computeGiB = (bytes: number) => Number(formatGiB(bytes));

/** Why a provider makes no new sandbox once its plan's starts are used. They come back within a day. */
export function computeNoStartsLabel(
  provider: string | null,
  againAtMs: number | undefined,
  resolve: M,
): string {
  if (againAtMs === undefined)
    return provider === null
      ? resolve(msg("The provider’s plan allows no start right now"))
      : resolve(msg`${{ provider }}’s plan allows no start right now`);
  const time = computeTimeLabel(againAtMs);
  return provider === null
    ? resolve(msg`The provider’s plan has no starts left until ${{ time }}`)
    : resolve(msg`${{ provider }}’s plan has no starts left until ${{ time }}`);
}

/** Beside a sandbox that is still to be made: the most its start may cost. */
export const computeStartPriceLabel = (micros: number, resolve: M) =>
  resolve(msg`Up to ${{ price: formatMicros(micros) }} to start it if the plan has no starts left`);

/** What a start past the plan costs, and which limit is in its way. */
export function computeExtraStartLabel({ micros, limit }: ComputeExtraStart, resolve: M): string {
  const price = formatMicros(micros);
  if (limit === undefined) return resolve(msg`The next start costs ${{ price }}.`);
  const [used, most] = [formatMicros(limit.usedMicros), formatMicros(limit.limitMicros)];
  switch (limit.kind) {
    case "price":
      return resolve(msg`The next start costs ${{ price }}, and the most for one is ${{ most }}.`);
    case "month":
      return resolve(
        msg`The next start costs ${{ price }}. This month ${{ used }} of ${{ most }} for extra starts is spent.`,
      );
    case "spending":
      return resolve(
        msg`The next start costs ${{ price }}. ${{ used }} of ${{ most }} is spent or reserved.`,
      );
  }
}

export function computeResourcesLabel(resources: ComputeResources, resolve: M): string {
  return resolve(
    msg`${{ cpu: Number((resources.cpuMillicores / 1000).toFixed(1)) }} CPU · ${{ memory: computeGiB(resources.memoryBytes) }} GB memory · ${{ disk: computeGiB(resources.diskBytes) }} GB disk`,
  );
}

export const SANDBOX_SIZE_TITLE = msg("Sandbox size");
export const SANDBOX_SIZE_NOTE = msg(
  "What a thread’s new sandbox gets. A larger one takes more of the limits and can cost more.",
);

/** The sizes a project can ask for, smallest first. */
export const sandboxSizeChoices = (resolve: M) =>
  SandboxSize.literals.map((size) => ({
    size,
    label: computeResourcesLabel(SANDBOX_SIZES[size], resolve),
  }));

/** The changed files that a sandbox started from `base`, the checked-out branch, gets only if asked. */
export function computeUncommitted(
  status: Pick<VcsStatusResult, "refName" | "workingTree"> | null,
  base: string | null,
): { readonly count: number; readonly paths: readonly string[] } | null {
  if (status === null || (base !== null && base !== status.refName)) return null;
  const { files, fileCount = files.length } = status.workingTree;
  return fileCount === 0
    ? null
    : { count: fileCount, paths: files.slice(0, 8).map(({ path }) => path) };
}

export const computeUncommittedCount = (count: number) => (count > 99 ? "99+" : String(count));

export const computeUncommittedLabel = (count: number, resolve: M, taken = false) =>
  resolve(
    taken
      ? msg`${plural(
          { count },
          {
            one: part`${{ count }} uncommitted change comes along`,
            other: part`${{ shown: computeUncommittedCount(count) }} uncommitted changes come along`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`${{ count }} uncommitted change stays behind`,
            other: part`${{ shown: computeUncommittedCount(count) }} uncommitted changes stay behind`,
          },
        )}`,
  );

export const computeTakeUncommittedLabel = (count: number, resolve: M) =>
  resolve(
    msg`${plural(
      { count },
      {
        one: part`Take ${{ count }} uncommitted change along`,
        other: part`Take ${{ shown: computeUncommittedCount(count) }} uncommitted changes along`,
      },
    )}`,
  );

/** `computeUncommittedLabel` where a line is short. */
export const computeUncommittedShortLabel = (count: number, resolve: M, taken = false) =>
  resolve(
    taken
      ? msg`${plural(
          { count },
          {
            one: part`${{ count }} comes along`,
            other: part`${{ shown: computeUncommittedCount(count) }} come along`,
          },
        )}`
      : msg`${plural(
          { count },
          {
            one: part`${{ count }} stays behind`,
            other: part`${{ shown: computeUncommittedCount(count) }} stay behind`,
          },
        )}`,
  );

/** The files, one a line, and what of them can come along. */
export const computeUncommittedDetail = (
  { count, paths }: { readonly count: number; readonly paths: readonly string[] },
  resolve: M,
  offered = false,
): readonly string[] => [
  ...paths,
  ...(paths.length > 0 && count > paths.length
    ? [resolve(msg`and ${{ rest: count - paths.length }} more`)]
    : []),
  resolve(
    offered
      ? msg(
          "These stay here: new files over 32 MB, files named like ones with logins, hard links, links out of the project and Git repositories inside it.",
        )
      : msg("Commit them to bring them along."),
  ),
];

/** What the thread's sandbox is doing. A binding alone never says that it still runs. */
export type ComputeConnection = NonNullable<ComputeBindingStatus["connection"]>;

type SandboxStatus = Pick<
  ComputeBindingStatus,
  | "connection"
  | "continues"
  | "continuesIfSilent"
  | "againIfSilent"
  | "cannotContinue"
  | "ended"
  | "savedAtMs"
  | "changedSinceSave"
  | "leftOut"
>;

/** Whether a person should look: not while it reconnects, nor after an end that saved every file. */
export function computeNeedsAttention(
  { state, failure }: Pick<ComputeBinding, "state" | "failure">,
  { connection, changedSinceSave }: SandboxStatus,
): boolean {
  if (connection === "stopped") return changedSinceSave === true;
  return state !== "bound" || failure !== undefined || connection === "unreachable";
}

export function computeStateLabel(
  { state, emptiedAtMs }: Pick<ComputeBinding, "state" | "emptiedAtMs">,
  connection: ComputeConnection | undefined,
  resolve: M,
): string {
  if (emptiedAtMs !== undefined && connection === "stopped")
    return resolve(msg({ context: "sandbox state, its files were saved and deleted" })`Cleared`);
  if (connection === "stopped" && (state === "bound" || state === "blocked"))
    return resolve(msg({ context: "sandbox state" })`Ended`);
  switch (state) {
    case "preparing":
      return resolve(msg({ context: "sandbox state" })`Preparing`);
    case "bound":
      switch (connection) {
        case "ready":
          return resolve(msg({ context: "sandbox state" })`Ready`);
        case "connecting":
          return resolve(msg({ context: "sandbox state" })`Connecting`);
        case "unreachable":
          return resolve(msg({ context: "sandbox state" })`No answer`);
        default:
          return resolve(msg({ context: "sandbox state, not known yet" })`Checking`);
      }
    case "blocked":
      return resolve(msg({ context: "sandbox state" })`Blocked`);
    case "replacing":
      return resolve(msg({ context: "sandbox state, moving to another one" })`Moving`);
  }
}

/** Why a thread that would go on in another sandbox by itself waits for a person. */
export const LOST_AGAIN = msg(
  "The one before it failed too, less than an hour earlier, so T3 Code waits for you.",
);

/**
 * What happened to a sandbox that is not ready, and up to when its files are saved. `formatTime`
 * writes a time in the reader's format.
 */
export function computeConnectionNote(
  { state, emptiedAtMs }: Pick<ComputeBinding, "state" | "emptiedAtMs">,
  status: SandboxStatus,
  formatTime: (atMs: number) => string,
  resolve: M,
): { readonly title: string; readonly detail: string } | null {
  const { connection, savedAtMs, leftOut } = status;
  if (state !== "bound" && !(state === "blocked" && connection === "stopped")) return null;
  const time = savedAtMs === undefined ? null : formatTime(savedAtMs);
  const silent = status.ended?.silentSinceMs !== undefined;
  switch (connection) {
    case "connecting":
      return {
        title: resolve(msg("Reconnecting to the sandbox")),
        detail: resolve(msg("A message you send now waits a moment for it.")),
      };
    case "stopped":
      if (emptiedAtMs !== undefined)
        return {
          title: resolve(msg("This thread’s folder was cleared")),
          detail: status.continues
            ? resolve(msg("Its files are saved, and your next message goes on from them."))
            : endedDetail(status, time, resolve),
        };
      return {
        title: silent
          ? resolve(msg("This sandbox stopped answering"))
          : resolve(msg("Sandbox ended")),
        detail: [
          ...(status.ended?.again ? [resolve(LOST_AGAIN)] : []),
          endedDetail(status, time, resolve),
          ...(leftOut ? [computeLostLabel(leftOut, status.ended, resolve)] : []),
        ].join(" "),
      };
    case "unreachable":
      return {
        title: resolve(msg("This sandbox doesn’t answer")),
        detail: [
          time === null
            ? resolve(msg("It may still be running. None of its files are saved."))
            : resolve(msg`It may still be running. Its files are saved up to ${{ time }}.`),
          ...(status.againIfSilent
            ? [resolve(LOST_AGAIN)]
            : status.continuesIfSilent
              ? [resolve(msg("If it stays silent, T3 Code goes on in another one."))]
              : []),
          ...(leftOut ? [computeLeftOutLabel(leftOut, resolve)] : []),
        ].join(" "),
      };
    default:
      return null;
  }
}

/** Why no message makes the thread a new sandbox. */
function blockedDetail({ reason, adapterName }: ComputeStartProblem, resolve: M): string {
  switch (reason) {
    case "limits_ended":
      return resolve(msg("The spending limits ended."));
    case "no_room":
      return resolve(
        msg("There is no room right now. T3 Code tries to make some when you send a message."),
      );
    case "size":
      return resolve(msg("This project’s sandbox size doesn’t fit"));
    case "no_docker":
      return resolve(msg("Sandboxes have no Docker"));
    case "spending_cap":
      return resolve(msg("The spending limit is reached."));
    case "emptying":
      return resolve(msg("The provider is being emptied and takes no new sandboxes."));
    case "provider_off":
      return adapterName === undefined
        ? resolve(msg("The provider picked for this thread is switched off or removed."))
        : resolve(
            msg`${{ provider: adapterName }}, picked for this thread, is switched off or removed.`,
          );
    case "provider_asks":
      return adapterName === undefined
        ? resolve(
            msg("The provider picked for this thread no longer creates sandboxes without asking."),
          )
        : resolve(
            msg`${{ provider: adapterName }}, picked for this thread, no longer creates sandboxes without asking.`,
          );
    default:
      return resolve(msg("This thread can’t have a new one."));
  }
}

function endedDetail(
  { continues, cannotContinue, ...status }: SandboxStatus,
  time: string | null,
  resolve: M,
): string {
  return cannotContinue
    ? `${blockedDetail(cannotContinue, resolve)} ${savedDetail(status, time, resolve)}`
    : savedDetail({ ...status, ...(continues && { continues }) }, time, resolve);
}

function savedDetail(
  { continues, changedSinceSave, ended, leftOut }: SandboxStatus,
  time: string | null,
  resolve: M,
): string {
  if (!changedSinceSave)
    return continues
      ? resolve(msg("Your next message starts a new one."))
      : resolve(msg("Its files are saved."));
  if (time === null)
    return continues
      ? resolve(msg("Your next message starts a new one. None of its files were saved."))
      : resolve(msg("None of its files were saved."));
  if (continues)
    return resolve(msg`Your next message starts a new one with the files of ${{ time }}.`);
  // `changedSinceSave` says no more than that then.
  return leftOut || ended?.silentSinceMs !== undefined
    ? resolve(msg`Its files are saved up to ${{ time }}.`)
    : resolve(msg`Its files are saved up to ${{ time }}. Later changes are lost.`);
}

function blockedRow({ reason }: ComputeStartProblem, resolve: M): string {
  switch (reason) {
    case "limits_ended":
      return resolve(msg("Sandbox ended · spending limits ended"));
    case "no_room":
      return resolve(msg("Sandbox ended · no room for a new one right now"));
    case "spending_cap":
      return resolve(msg("Sandbox ended · spending limit reached"));
    case "emptying":
      return resolve(msg("Sandbox ended · its provider takes no new ones"));
    case "provider_off":
      return resolve(msg("Sandbox ended · its provider is switched off or removed"));
    case "provider_asks":
      return resolve(msg("Sandbox ended · its provider creates none without asking"));
    default:
      return resolve(msg("Sandbox ended · this thread can’t have a new one"));
  }
}

/**
 * The line above the composer for a sandbox that ended or doesn't answer: what the next message
 * does. Null while it runs, and while it reconnects.
 */
export function computeSandboxRow(
  { state }: Pick<ComputeBinding, "state">,
  {
    connection,
    continues,
    continuesIfSilent,
    againIfSilent,
    cannotContinue,
    ended,
    savedAtMs,
    changedSinceSave,
  }: SandboxStatus,
  formatTime: (atMs: number) => string,
  resolve: M,
): string | null {
  if (state === "bound" && connection === "unreachable")
    return continuesIfSilent && !againIfSilent
      ? resolve(
          msg("The sandbox doesn’t answer · T3 Code goes on in another one if it stays silent"),
        )
      : resolve(msg("The sandbox doesn’t answer"));
  if (connection !== "stopped" || (state !== "bound" && state !== "blocked")) return null;
  if (cannotContinue) {
    const row = blockedRow(cannotContinue, resolve);
    if (!changedSinceSave || (ended?.silentSinceMs !== undefined && savedAtMs !== undefined))
      return row;
    return savedAtMs === undefined
      ? resolve(msg`${{ row }} · none of its files were saved`)
      : resolve(msg`${{ row }} · changes after ${{ time: formatTime(savedAtMs) }} are lost`);
  }
  if (continues && ended?.silentSinceMs !== undefined)
    return savedAtMs === undefined
      ? resolve(
          msg(
            "The sandbox stopped answering · your next message starts a new one without its files",
          ),
        )
      : resolve(
          msg`The sandbox stopped answering · your next message starts a new one with the files of ${{ time: formatTime(savedAtMs) }}`,
        );
  if (!changedSinceSave)
    return continues
      ? resolve(msg("Sandbox ended · your next message starts a new one"))
      : resolve(msg("Sandbox ended"));
  if (savedAtMs === undefined)
    return continues
      ? resolve(msg("Sandbox ended · your next message starts a new one without its changes"))
      : resolve(msg("Sandbox ended · none of its files were saved"));
  const time = formatTime(savedAtMs);
  return continues
    ? resolve(msg`Sandbox ended · your next message starts a new one with the files of ${{ time }}`)
    : resolve(msg`Sandbox ended · its files are saved up to ${{ time }}`);
}

/** Why the sandbox ended, or null when that isn't known. */
export function computeEndReason(
  { reason, atMs, silentSinceMs }: NonNullable<ComputeBindingStatus["ended"]>,
  formatTime: (atMs: number) => string,
  resolve: M,
): string | null {
  if (silentSinceMs !== undefined)
    return resolve(
      msg`No answer since ${{ time: formatTime(silentSinceMs) }}. It may still run and have newer files.`,
    );
  if (reason === "gone") return resolve(msg("T3 Code didn’t stop it."));
  if (atMs === undefined) return null;
  const time = formatTime(atMs);
  switch (reason) {
    case "time":
      return resolve(msg`Stopped ${{ time }} at its time limit.`);
    case "idle":
      return resolve(msg`Stopped ${{ time }} because nobody used it.`);
    case "stopped":
      return resolve(msg`Stopped ${{ time }} in T3 Code.`);
    case "settled":
      return resolve(msg`Stopped ${{ time }} when its threads were settled.`);
  }
}

/** When a sandbox's files were saved, or when it stopped, on the phones. */
export const savedAtLabel = (atMs: number) =>
  new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(atMs);

const SOON_MS = 15 * 60_000;
/** Work there would otherwise go on, so its end comes as a surprise. */
const CUT_SHORT_MS = 60 * 60_000;

/** For a sandbox that a linked machine lends, whose limits and providers are there. */
function cannotExtendThere(
  reason: ComputeStartProblem["reason"],
  machine: string,
  resolve: M,
): string {
  switch (reason) {
    case "spending_cap":
      return resolve(
        msg`It can’t run longer because the spending limit on ${{ machine }} is reached.`,
      );
    case "limits_ended":
      return resolve(
        msg`It can’t run longer because the spending limits on ${{ machine }} end then.`,
      );
    case "time_limit":
      return resolve(
        msg`It reaches its time limit then. Raise the limit in the sandbox settings of ${{ machine }}, and it runs on.`,
      );
    case "signed_out":
      return resolve(
        msg`It can’t run longer because its provider on ${{ machine }} is signed out.`,
      );
    case "not_allowed":
      return resolve(
        msg`It can’t run longer because ${{ machine }} no longer lends to this machine.`,
      );
    case "machine_version":
      return resolve(msg`It can’t run longer until T3 Code is updated on ${{ machine }}.`);
    default:
      return resolve(msg("It can’t run longer."));
  }
}

function cannotExtendDetail({ reason, machine }: ComputeStartProblem, resolve: M): string {
  if (machine !== undefined) return cannotExtendThere(reason, machine, resolve);
  switch (reason) {
    case "spending_cap":
      return resolve(msg("It can’t run longer because the spending limit is reached."));
    case "limits_ended":
      return resolve(msg("It can’t run longer because the spending limits end then."));
    case "time_limit":
      return resolve(
        msg(
          "It reaches its time limit then. Raise the limit in the sandbox settings, and it runs on.",
        ),
      );
    case "signed_out":
      return resolve(msg("It can’t run longer because its provider is signed out."));
    default:
      return resolve(msg("It can’t run longer."));
  }
}

/**
 * How long a running sandbox still has, whether that is short, and why it gets no more time. Null
 * for one without an end.
 */
export function computeTimeLeft(
  {
    connection,
    expiresAtMs,
    cannotExtend,
  }: Pick<ComputeBindingStatus, "connection" | "expiresAtMs" | "cannotExtend">,
  nowMs: number,
  resolve: M,
): { readonly label: string; readonly soon: boolean; readonly reason: string | null } | null {
  if (connection !== "ready" || expiresAtMs === undefined) return null;
  const left = expiresAtMs - nowMs;
  const minutes = Math.max(1, Math.floor(left / 60_000));
  const hours = Math.floor(minutes / 60);
  return {
    label:
      hours === 0
        ? resolve(msg`${{ minutes }} min left`)
        : resolve(msg`${{ hours }} h ${{ minutes: minutes % 60 }} min left`),
    soon: left < (cannotExtend ? CUT_SHORT_MS : SOON_MS),
    reason: cannotExtend ? cannotExtendDetail(cannotExtend, resolve) : null,
  };
}

/** Who else works in the sandbox. `title` names the first of them, where the client knows it. */
export function computeSharedLabel(others: number, title: string | undefined, resolve: M): string {
  if (title === undefined)
    return resolve(
      msg`${plural(
        { others },
        {
          one: part`Shared with ${{ others }} other thread`,
          other: part`Shared with ${{ others }} other threads`,
        },
      )}`,
    );
  return others === 1
    ? resolve(msg`Shared with ${{ title }}`)
    : resolve(msg`Shared with ${{ title }} and ${{ more: others - 1 }} more`);
}

/** For a thread whose sandbox got none of the machine's skills. */
export const NO_SANDBOX_SKILLS = msg("No skills in this sandbox");

/** Files a snapshot leaves behind for their credential names. Git status does not miss them. */
export function computeWithheldLabel(count: number, paths: readonly string[], resolve: M): string {
  const named = paths.join(", ");
  const rest = count - paths.length;
  if (rest > 0)
    return resolve(
      msg`${{ count }} files with credentials stay behind: ${{ named }} and ${{ rest }} more`,
    );
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} file with credentials stays behind: ${{ named }}`,
        other: part`${{ count }} files with credentials stay behind: ${{ named }}`,
      },
    )}`,
  );
}

type LeftOutFile = Pick<ComputeLeftOut["files"][number], "root" | "path"> &
  Partial<ComputeLeftOut["files"][number]>;

interface LeftOut {
  readonly count: number;
  readonly files: readonly LeftOutFile[];
}

const NAMED_LEFT_OUT = 5;
/** Where a person approves them. */
export const NAMED_TO_APPROVE = 20;

/** A file that a save left out, and why where that is known. */
export function computeLeftOutFile(file: LeftOutFile, resolve: M): string {
  const { reason, unreadable, projectSkill, sizeBytes, savedValue, savedValueRetired, kept } = file;
  const path = kept ? file.path.replace(/^\.\.\//, "") : file.path;
  if (savedValue !== undefined && savedValueRetired)
    return resolve(
      msg`${{ path }} (holds ${{ name: savedValue }}, a saved value that was removed or replaced)`,
    );
  if (savedValue !== undefined)
    return resolve(msg`${{ path }} (holds the saved value ${{ name: savedValue }})`);
  if (unreadable) return resolve(msg`${{ path }} (belongs to another user in the sandbox)`);
  if (projectSkill)
    return resolve(msg`${{ path }} (project skill or command: change it outside the sandbox)`);
  if (kept === "late") return resolve(msg`${{ path }} (still being saved)`);
  if (kept === "unread") return resolve(msg`${{ path }} (can't be read)`);
  switch (kept ?? reason) {
    case "size":
      return sizeBytes === undefined ? path : `${path} (${formatBytes(sizeBytes)})`;
    case "hard_link":
      return resolve(msg`${{ path }} (hard link)`);
    case "name":
      return resolve(msg`${{ path }} (may hold credentials)`);
    case "link":
      return resolve(msg`${{ path }} (link out of the project)`);
    case "repository":
      return resolve(msg`${{ path }} (Git repository)`);
    default:
      return path;
  }
}

export function computeLeftOutNames(
  { count, files }: LeftOut,
  resolve: M,
  limit = NAMED_LEFT_OUT,
): string {
  const named = files
    .slice(0, limit)
    .map((file) => computeLeftOutFile(file, resolve))
    .join(", ");
  const rest = count - Math.min(files.length, limit);
  return rest > 0 ? resolve(msg`${{ named }} and ${{ rest }} more`) : named;
}

/** All the files the server named, each on a line, below their folders where there are several. */
export const computeLeftOutLines = (
  { count, files }: LeftOut,
  roots: readonly string[],
  resolve: M,
): readonly string[] => [
  ...files.map((file) =>
    computeLeftOutFile(
      roots.length > 1 ? { ...file, path: `${roots[file.root] ?? file.root}/${file.path}` } : file,
      resolve,
    ),
  ),
  ...(count > files.length ? [resolve(msg`and ${{ rest: count - files.length }} more`)] : []),
];

/** Above the files a move gives up. The old sandbox runs on while other threads use it. */
export const computeMoveLeavesLabel = (
  { sharedWith }: Pick<ComputeBindingStatus, "sharedWith">,
  resolve: M,
) =>
  sharedWith?.length
    ? resolve(msg("Not saved, so these stay behind in this sandbox:"))
    : resolve(
        msg("Not saved, so these stay behind and are lost when this sandbox stops after the move:"),
      );

export const computeLeftOutLabel = (leftOut: ComputeLeftOut, resolve: M) =>
  resolve(msg`Not saved: ${{ files: computeLeftOutNames(leftOut, resolve) }}`);

/** The same files, once their sandbox has ended. One that only stopped answering still has them. */
export const computeLostLabel = (
  leftOut: ComputeLeftOut,
  ended: ComputeBindingStatus["ended"],
  resolve: M,
) =>
  ended?.silentSinceMs === undefined
    ? resolve(msg`Lost: ${{ files: computeLeftOutNames(leftOut, resolve) }}`)
    : computeLeftOutLabel(leftOut, resolve);
/** What the machine kept of the changes that went into the sandbox with the thread. */
export const computeStayedLabel = (stayed: ComputeLeftOut, machine: string, resolve: M) =>
  resolve(msg`Stayed on ${{ machine }}: ${{ files: computeLeftOutNames(stayed, resolve) }}`);

/** Whether a person can have any of these saved too. */
export const computeCanSaveToo = ({ files }: ComputeLeftOut) =>
  files.some(
    ({ reason, savedValue }) => !savedValue && reason !== "link" && reason !== "repository",
  );

/** The files a snapshot asks for, with the reasons that the last save gave. */
export const computeApprovalFiles = (
  { paths }: ComputeCaptureExceptions,
  leftOut: ComputeLeftOut | undefined,
): LeftOut => ({
  count: paths.length,
  files: paths.map(
    (asked) =>
      leftOut?.files.find(({ root, path }) => root === asked.root && path === asked.path) ?? asked,
  ),
});

export const COMPUTE_APPROVAL_NOTE = msg(
  "A large file is also saved when it changes later. Any other file is saved only as it is now.",
);

/** For a thread whose every save fails, where a line is short. */
export const COMPUTE_NOT_SAVED = msg("Not saved");

/** In place of when the files were saved, while every save fails. */
export function computeSaveProblemLabel(
  { reason }: ComputeSaveProblem,
  savedAtMs: number | undefined,
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  const since =
    savedAtMs === undefined
      ? resolve(msg("Nothing is saved yet."))
      : resolve(msg`Nothing has been saved since ${{ time: formatTime(savedAtMs) }}.`);
  return `${since} ${saveProblem(reason, resolve)}`;
}

function saveProblem(reason: ComputeSaveProblem["reason"], resolve: M): string {
  switch (reason) {
    case "merge":
      return resolve(msg("Git has unresolved conflicts."));
    case "submodule":
      return resolve(msg("The project has a submodule."));
    case "size":
      return resolve(msg("More than 2 GB has changed."));
    case "other":
      return resolve(msg("Saving keeps failing."));
  }
}

/**
 * Beside the title of a thread's files or changes: until when they go if they come from the last
 * save, else when they were last saved.
 */
export function computeFilesNote(
  { savedAtMs: until }: { readonly savedAtMs?: number },
  { savedAtMs }: ComputeBindingStatus,
  formatTime: (atMs: number) => string,
  resolve: M,
): string | null {
  if (until !== undefined)
    return resolve(
      msg({
        context: "a thread's files or changes, as they were at that time",
      })`until ${{ time: formatTime(until) }}`,
    );
  return savedAtMs === undefined ? null : resolve(msg`Saved ${{ time: formatTime(savedAtMs) }}`);
}

/** What the list of changes leaves out, or null when it is complete. */
export function computeChangesGaps(
  {
    truncated,
    withheld,
    leftOut = 0,
    withheldUnknown,
  }: Pick<ComputeChanges, "truncated" | "withheld" | "leftOut" | "withheldUnknown">,
  resolve: M,
): string | null {
  const gaps = [
    ...(truncated ? [resolve(msg("Some changes are too large to show."))] : []),
    ...(withheld > 0
      ? [
          resolve(
            msg`${plural(
              { withheld },
              {
                one: part`${{ withheld }} changed file with credentials stays in the sandbox.`,
                other: part`${{ withheld }} changed files with credentials stay in the sandbox.`,
              },
            )}`,
          ),
        ]
      : []),
    ...(leftOut > 0
      ? [
          resolve(
            msg`${plural(
              { leftOut },
              {
                one: part`${{ leftOut }} file isn’t in the last save, so it isn’t compared.`,
                other: part`${{ leftOut }} files aren’t in the last save, so they aren’t compared.`,
              },
            )}`,
          ),
        ]
      : []),
    ...(withheldUnknown
      ? [resolve(msg("Files with credentials aren’t in the last save, so they aren’t compared."))]
      : []),
  ];
  return gaps.length > 0 ? gaps.join(" ") : null;
}

export const SAVED_FILES_PAGE = 200;

/** One page of a save's changed files. A file that is staged and changed again counts once. */
export const computeSavedFiles = (entries: ReadonlyArray<ComputeSnapshotEntry>, resolve: M) =>
  entries.flatMap(({ root, path, value }, index) => {
    const next = entries[index + 1];
    if (next?.root === root && next.path === path) return [];
    const label =
      value.kind === "deleted"
        ? resolve(msg`${{ path }} (deleted)`)
        : value.kind === "symlink"
          ? resolve(msg({ context: "a symbolic link" })`${{ path }} (link)`)
          : `${path} (${formatBytes(value.sizeBytes)})`;
    return [{ key: `${root}:${path}`, label }];
  });

/** The revision a view of a thread's files is read under: what the thread did, and where they are. */
export const computeFilesRevision = (activity: string | null, status: ComputeBindingStatus) =>
  `${activity ?? ""}:${status.connection ?? ""}`;

export type ComputeAction = "capture" | "move" | "replace" | "unbind";

/** What the server accepts for this binding; anything else is refused there with `stale_binding`. */
export function computeActions(
  binding: ComputeBinding,
  connection: ComputeConnection | undefined,
): ReadonlySet<ComputeAction> {
  const actions = new Set<ComputeAction>(["unbind"]);
  if (binding.state === "bound" && (connection ?? "ready") === "ready")
    actions.add("capture").add("move");
  if ((binding.state === "bound" || binding.state === "blocked") && binding.snapshotDigest !== null)
    actions.add("replace");
  return actions;
}

/** What a return that brings nothing along ends. */
export function computeSavedWayOn(
  binding: ComputeBinding,
  { connection, continues }: Pick<ComputeBindingStatus, "connection" | "continues">,
  resolve: M,
): string | null {
  const lost = connection === "stopped" || connection === "unreachable";
  return lost && !continues && computeActions(binding, connection).has("replace")
    ? resolve(
        msg(
          "The thread can also go on in another sandbox with its saved files. Once it has returned, it can’t.",
        ),
      )
    : null;
}

/** Whether a move is under way. One that failed waits for a person. */
export const computeMoving = ({ move }: Pick<ComputeBindingStatus, "move">) =>
  move !== undefined && move.problem === undefined;

type StartRun = Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "place">;

/** What an app knows of its threads' sandboxes. No server without them is ever asked. */
/** What the file picker of a sandboxed thread shows. */
export interface SandboxFileSearch {
  /** The text these were found for, or null before the first answer. */
  readonly query: string | null;
  readonly entries: ReadonlyArray<ProjectEntry>;
  readonly truncated: boolean;
}
const NOTHING_FOUND: SandboxFileSearch = { query: null, entries: [], truncated: false };

export function createThreadSandboxAtoms(options: {
  readonly compute: ReturnType<typeof createComputeEnvironmentAtoms>;
  readonly config: (environmentId: EnvironmentId) => Atom.Atom<{
    readonly environment: {
      readonly capabilities: Pick<
        ExecutionEnvironmentCapabilities,
        | "computeV1"
        | "computeSandboxRows"
        | "computeProviders"
        | "computeSwitch"
        | "computeReturn"
        | "computeOwnFolder"
      >;
    };
  } | null>;
  readonly runs: (ref: ScopedThreadRef) => Atom.Atom<ReadonlyArray<StartRun>>;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  const { compute, registry } = options;
  const bindingOf = ({ environmentId, threadId }: ScopedThreadRef) =>
    compute.binding({ environmentId, input: { threadId } });

  /** Whether `environmentId` runs threads in sandboxes. */
  const supportedAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) =>
        environmentId !== null &&
        get(options.config(environmentId))?.environment.capabilities.computeV1 === true,
    ).pipe(Atom.withLabel(`compute:supported:${environmentId}`)),
  );

  /** Whether its compute settings can be read and changed. Servers with sandboxes had none at first. */
  const providersSupportedAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) =>
        environmentId !== null &&
        get(options.config(environmentId))?.environment.capabilities.computeProviders === true,
    ).pipe(Atom.withLabel(`compute:providers-supported:${environmentId}`)),
  );

  /** Whether this connection may choose where threads there work. */
  const usableAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) => get(supportedAtom(environmentId)) && get(compute.bind.permissionAtom(environmentId)),
    ).pipe(Atom.withLabel(`compute:usable:${environmentId}`)),
  );

  /** Whether this connection may give a new thread there a machine. */
  const mayGiveMachineAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) =>
        get(supportedAtom(environmentId)) &&
        get(compute.startMachinesPermissionAtom(environmentId)),
    ).pipe(Atom.withLabel(`compute:may-give-machine:${environmentId}`)),
  );

  /** Whether this connection administers sandboxes there. */
  const adminAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) => get(supportedAtom(environmentId)) && get(compute.adminAtom(environmentId)),
    ).pipe(Atom.withLabel(`compute:admin:${environmentId}`)),
  );

  /** Whether this connection may switch threads there between their sandbox and the machine. */
  const switchAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(options.config(environmentId))?.environment.capabilities.computeSwitch === true &&
        get(compute.switch.permissionAtom(environmentId)),
    ).pipe(Atom.withLabel(`compute:switch-allowed:${environmentId}`)),
  );

  /** Whether work comes back with a thread there, and an ended sandbox can start again. */
  const returnAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => get(options.config(environmentId))?.environment.capabilities.computeReturn === true,
    ).pipe(Atom.withLabel(`compute:return-supported:${environmentId}`)),
  );

  /** Whether access to a sandbox there may name no folder, for one of the thread's own. */
  const ownFolderAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(options.config(environmentId))?.environment.capabilities.computeOwnFolder === true,
    ).pipe(Atom.withLabel(`compute:own-folder:${environmentId}`)),
  );

  const seesRows = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(options.config(environmentId))?.environment.capabilities.computeSandboxRows === true &&
        get(compute.rowsPermissionAtom(environmentId)),
    ),
  );

  /** Every sandbox there, from the one stream this connection may read; initial without any. */
  const allAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<ComputeInventory | ComputeSandboxes, unknown> => {
      if (get(adminAtom(environmentId))) return get(compute.inventory(environmentId));
      return get(seesRows(environmentId))
        ? get(compute.rows(environmentId))
        : AsyncResult.initial();
    }).pipe(Atom.withLabel(`compute:all:${environmentId}`)),
  );

  const sandboxed = Atom.family((threadKey: string) =>
    Atom.make((get) => {
      const ref = parseScopedThreadKey(threadKey);
      if (ref === null || !get(supportedAtom(ref.environmentId))) return false;
      // A failed reread keeps the last answer: a dropped connection never puts the thread back here.
      return Option.exists(
        AsyncResult.value(get(bindingOf(ref))),
        ({ binding }) => binding !== null,
      );
    }).pipe(Atom.withLabel(`compute:sandboxed:${threadKey}`)),
  );

  // Mounting it loads the thread's runs. Nothing announces a binding, so each step of a start reads
  // it again, and so does the end of a turn, whose commits the server counts a few seconds later.
  // While the sandbox reconnects or the thread moves, it is read every few seconds.
  const openSandboxed = Atom.family((threadKey: string) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null) return Atom.make(false);
    const binding = bindingOf(ref);
    const runs = options.runs(ref);
    // The next run of a thread that changes places carries that out.
    const changes = Atom.make((get) =>
      Option.exists(
        AsyncResult.value(get(binding)),
        ({ switching, onMachine }) => switching !== undefined || onMachine !== undefined,
      ),
    );
    const step = Atom.make((get) => {
      const run = get(runs).findLast(({ status }) => status !== "queued");
      return run?.place === "sandbox" || (run && get(changes)) ? `${run.id}:${run.status}` : null;
    });
    const reread = Atom.make((get) => get.subscribe(step, () => get.refresh(binding)));
    const bound = Atom.make((get) =>
      Option.exists(AsyncResult.value(get(binding)), (status) => status.binding !== null),
    );
    const turnEnded = Atom.make((get) => {
      const run = get(runs).findLast(({ status }) => status !== "queued");
      return run && !ACTIVE_RUN.has(run.status) ? run.id : null;
    });
    const rereadWork = Atom.make((get) =>
      get(turnEnded) === null || !get(bound)
        ? Effect.void
        : Effect.forEach(
            ["3 seconds", "7 seconds"] as const,
            (wait) =>
              Effect.sleep(wait).pipe(Effect.andThen(Effect.sync(() => get.refresh(binding)))),
            { discard: true },
          ),
    );
    const unsettled = Atom.make((get) =>
      Option.exists(
        AsyncResult.value(get(binding)),
        (status) =>
          status.connection === "connecting" ||
          status.connection === "unreachable" ||
          computeMoving(status),
      ),
    );
    const rereadUnsettled = Atom.make((get) =>
      get(unsettled)
        ? Effect.sync(() => get.refresh(binding)).pipe(Effect.delay("3 seconds"), Effect.forever)
        : Effect.void,
    );
    return Atom.make((get) => {
      if (!get(supportedAtom(ref.environmentId))) return false;
      get(reread);
      get.subscribe(rereadWork, () => {});
      get.subscribe(rereadUnsettled, () => {});
      return threadInSandbox(Option.getOrNull(AsyncResult.value(get(binding))), get(runs));
    });
  });

  const searches = Atom.family((key: string) => {
    const { threadKey, limit } = JSON.parse(key) as { threadKey: string; limit: number };
    const ref = parseScopedThreadKey(threadKey);
    const typed = Atom.make<string | null>(null);
    interface Search {
      readonly bindingRevision: number;
      readonly asked: string | null;
      readonly waiting: boolean;
      readonly failed: boolean;
      readonly found: SandboxFileSearch;
    }
    const search = Atom.make((get): Search | null => {
      if (ref === null || !get(supportedAtom(ref.environmentId))) return null;
      const { environmentId, threadId } = ref;
      const status = Option.getOrNull(AsyncResult.value(get(bindingOf(ref))));
      if (!status?.binding) return null;
      const bindingRevision = status.binding.revision;
      const ask = (query: string, before: Search): Search => {
        const input = {
          threadId,
          bindingRevision,
          query: query.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
          limit,
        };
        const result = get(compute.searchFiles({ environmentId, input }));
        if (result.waiting || AsyncResult.isInitial(result))
          return { ...before, asked: query, waiting: true };
        const found = AsyncResult.isSuccess(result) ? { ...result.value, query } : null;
        return {
          bindingRevision,
          asked: query,
          waiting: false,
          failed: found === null,
          found: found ?? NOTHING_FOUND,
        };
      };
      const query = get(typed);
      const last = Option.getOrNull(get.self<Search | null>());
      const before =
        last?.bindingRevision === bindingRevision
          ? last
          : { bindingRevision, asked: null, waiting: false, failed: false, found: NOTHING_FOUND };
      if (query === null) return { ...before, asked: null, waiting: false };
      // What was typed meanwhile waits for the search that runs, so a slow link still shows some.
      const next = ask(before.waiting && before.asked !== null ? before.asked : query, before);
      return next.waiting || next.asked === query ? next : ask(query, next);
    });
    return Atom.writable(
      (get): SandboxFileSearch | null => {
        const now = get(search);
        return now === null || now.failed ? null : now.found;
      },
      (context, query: string | null) => context.set(typed, query),
    );
  });

  const keyOf = (ref: ScopedThreadRef | null) => (ref === null ? "" : scopedThreadKey(ref));
  const sandboxedAtom = (ref: ScopedThreadRef | null) => sandboxed(keyOf(ref));
  return {
    supportedAtom,
    providersSupportedAtom,
    usableAtom,
    adminAtom,
    switchAtom,
    returnAtom,
    ownFolderAtom,
    allAtom,
    /** Whether the thread works in a sandbox, as far as this client has heard. */
    sandboxedAtom,
    /** `sandboxedAtom` for a thread that is open, also while its sandbox is being made. */
    openSandboxedAtom: (ref: ScopedThreadRef | null) => openSandboxed(keyOf(ref)),
    /**
     * The files of the thread's sandbox for the text written to it, one search at a time. Null where
     * the machine's own files are the ones to show: outside a sandbox, or when it can't be searched.
     */
    fileSearchAtom: (ref: ScopedThreadRef | null, limit: number) =>
      searches(JSON.stringify({ threadKey: keyOf(ref), limit })),
    /** Where a new thread like this one may run. */
    startAtom: ({ environmentId, ...input }: ComputeNewThread) =>
      compute.threadStart({ environmentId, input }),
    mayGiveMachineAtom,
    /** The machines a new thread like this one can be given. */
    startMachinesAtom: ({ environmentId, ...input }: ComputeNewThreadModes) =>
      compute.startMachines({ environmentId, input }),
    read: (ref: ScopedThreadRef) => registry.get(sandboxedAtom(ref)),
    /** `read`, after the server's first answer. Rejects when none comes. */
    confirm: async (ref: ScopedThreadRef) =>
      registry.get(supportedAtom(ref.environmentId)) && awaitBound(registry, bindingOf(ref)),
  };
}

export type ComputeNewThread = ComputeThreadStartInput & { readonly environmentId: EnvironmentId };
export type ComputeNewThreadModes = ComputeStartMachinesInput & {
  readonly environmentId: EnvironmentId;
};

/** Whether the thread is bound, once the server has said so. Rejects when it gives no answer. */
export const awaitBound = <E>(
  registry: AtomRegistry.AtomRegistry,
  binding: Atom.Atom<AsyncResult.AsyncResult<ComputeBindingStatus, E>>,
): Promise<boolean> => {
  const result = registry.get(binding);
  const known = AsyncResult.value(result);
  if (Option.isSome(known)) return Promise.resolve(known.value.binding !== null);
  // A failed read stays until the next poll, though the server may answer by now.
  if (AsyncResult.isFailure(result) && !result.waiting) registry.refresh(binding);
  return Effect.runPromise(
    AtomRegistry.getResult(registry, binding, { suspendOnWaiting: true }).pipe(
      Effect.map((status) => status.binding !== null),
      Effect.timeout("10 seconds"),
    ),
  );
};

/** Beside a menu entry that would take the server's folder, and not the sandbox's files. */
export const NOT_FROM_SANDBOX = msg("Not from a sandbox");

/** Where such an action was opened anyway. */
export const RETURN_FROM_SANDBOX_FIRST = msg(
  "This would use the files on the thread’s machine, not the ones in its sandbox. To go ahead, leave the sandbox first. The thread can take its commits and changes along.",
);

/** The providers that take nothing new because an administrator is emptying them. */
const emptiedAdapters = ({ adapters }: Pick<ComputeInventory, "adapters">) =>
  new Set(adapters.flatMap(({ adapterId, draining }) => (draining ? [adapterId] : [])));

/** Beside a sandbox that a linked machine made here. Only that one knows what runs in it. */
export const computeUsedByLabel = (machine: string, resolve: M) =>
  resolve(msg`Used by ${{ machine }}`);

/** A sandbox as either stream shows it: only administrators hear what it costs and reserves. */
export interface ComputeSandboxItem extends Omit<ComputeSandboxRow, "target"> {
  readonly target: ComputeSandboxRow["target"] &
    Partial<Pick<ComputeSandboxTarget, "cost" | "expiresAtMs">>;
  readonly holds?: readonly ComputeHold[];
}

export function computeSandboxItems(
  seen: ComputeInventory | ComputeSandboxes,
): readonly ComputeSandboxItem[] {
  if (!("adapters" in seen)) return seen.items;
  const emptied = emptiedAdapters(seen);
  return seen.items.map((item) => ({ ...item, emptying: emptied.has(item.target.adapterId) }));
}

/** The threads in a sandbox by the title of one of them. */
export const computeThreadsLabel = (title: string, threads: number, resolve: M) =>
  threads > 1 ? resolve(msg`${{ title }} and ${{ others: threads - 1 }} more`) : title;

/** Sandboxes an administrator could still approve: running and reporting. */
export function grantableTargets(
  inventory: ComputeInventory | null,
  granted: readonly ComputeTargetRef[],
) {
  if (inventory === null) return [];
  const emptied = emptiedAdapters(inventory);
  return inventory.items.filter(
    ({ target, stale }) =>
      !stale &&
      target.status === "running" &&
      !emptied.has(target.adapterId) &&
      !granted.some((other) => sameComputeTarget(other, target)),
  );
}

/**
 * What another thread's sandbox means for this one's files. One from before threads had accounts of
 * their own is never offered to others.
 */
export const computeSharedFilesLabel = (
  { docker }: Pick<ComputeSandboxTarget, "docker">,
  resolve: M,
): string =>
  docker
    ? resolve(
        msg(
          "This sandbox runs for another thread. Each thread has its own folder, but threads in one sandbox can read and change each other’s files.",
        ),
      )
    : resolve(
        msg(
          "This sandbox runs for another thread. Each thread has its own folder and account, so the others can’t read or change its files. They share CPU, memory, network and local servers.",
        ),
      );

/** Why a sandbox request failed and what to do next, in the active language. */
export function computeFailureCopy(
  {
    code,
    reason,
    quota,
    startsAgainAtMs,
    extraStart,
  }: Pick<ComputeFailure, "code" | "reason" | "quota" | "startsAgainAtMs" | "extraStart">,
  resolve: M,
): string {
  if (reason === "storage" && (code === "unavailable" || code === "unsupported_surface"))
    return resolve(msg("The server couldn’t read its sandbox records."));
  switch (code) {
    case "denied":
      switch (reason) {
        case "grant":
          return resolve(msg("This thread has no access to that sandbox. An admin can grant it."));
        case "link":
          return resolve(
            msg("The link to that machine changed. Link it again in Settings → Environments."),
          );
        case "expired":
          return resolve(msg("The access expired. An admin can grant it again."));
        case "withheld":
        case "roots":
          return resolve(
            msg(
              "One of these folders can’t be used. In a sandbox, all of them have to be in the same home folder.",
            ),
          );
        case "generation":
          return resolve(msg("That sandbox no longer exists."));
        case "lease":
          return resolve(msg("Another thread has reserved that sandbox."));
        // A sandbox could open pages on that machine's desktop, so its server creates none.
        case "provider":
          return resolve(
            msg(
              "Docker Sandboxes can open a browser on that machine, so nothing was created. Run “sbx settings set browser.enabled false” there and try again.",
            ),
          );
        case "policy":
          return resolve(
            msg("The thread is settled or its permissions changed. Reopen it and try again."),
          );
        default:
          return resolve(msg("This connection or this thread isn’t allowed to do that."));
      }
    case "no_capacity":
      switch (reason) {
        case "stale_sample":
          return resolve(msg("That sandbox stopped reporting."));
        case "unknown_cost":
          return resolve(msg("Nobody has confirmed what that sandbox costs."));
        case "lease":
          return resolve(msg("That sandbox has to be reserved first."));
        case "quota":
          return resolve(msg("That sandbox has too little CPU, memory or disk free."));
        case "ttl":
          return resolve(msg("That sandbox stops before then. Pick a shorter time."));
        default:
          return resolve(msg("No running sandbox has room."));
      }
    case "unavailable":
      return reason === "folder"
        ? resolve(
            msg(
              "Git couldn’t change the thread’s worktree. Some of the work may be in it already.",
            ),
          )
        : reason === "workspace"
          ? resolve(msg("Something went wrong in the sandbox. Try again."))
          : resolve(msg("The sandbox can’t be reached."));
    case "unsupported_surface":
      if (reason === "merge" || reason === "submodule") return saveProblem(reason, resolve);
      if (reason === "outdated")
        return resolve(
          msg("This sandbox started before an update and can’t show what a single commit changed."),
        );
      return reason === "native_tools" || reason === "startup_reads"
        ? resolve(msg("This agent can’t run in a sandbox. Switch the thread to Codex or Claude."))
        : resolve(msg("That doesn’t work in a sandbox."));
    case "stale_binding":
      return resolve(msg("The thread’s sandbox changed meanwhile. Check it and try again."));
    case "request_conflict":
      return resolve(msg("Someone else changed this meanwhile. Check it and try again."));
    case "budget_exceeded":
      switch (reason) {
        case "rate":
          return resolve(msg("No price is set for this kind of sandbox."));
        case "ttl":
          return resolve(msg("The spending limits don't cover that time."));
        case "quota":
          return quota === undefined
            ? resolve(msg("That is more CPU, memory or disk than the budget allows."))
            : resolve(
                msg`No room for it. All sandboxes together may use ${{ limit: computeResourcesLabel(quota.limit, resolve) }}, and ${{ inUse: computeResourcesLabel(quota.inUse, resolve) }} is in use. This one needs ${{ asked: computeResourcesLabel(quota.asked, resolve) }}.`,
              );
        default:
          return resolve(msg("That would pass the spending cap."));
      }
    case "outcome_unknown":
      return resolve(
        msg("No answer came back, so it may have worked. Trying again checks the first request."),
      );
    case "snapshot_mismatch":
      return resolve(msg("The snapshot no longer matches the files. Take a new one."));
    case "approval_required":
      return reason === "unsaved"
        ? resolve(msg("Not stopped: some of the work in that sandbox couldn’t be saved."))
        : resolve(msg("This needs your approval first."));
    case "busy":
      return reason === "job"
        ? resolve(msg("Something still runs in the sandbox. Stop it first."))
        : reason === "lease"
          ? resolve(msg("Threads still use that sandbox."))
          : reason === "roots"
            ? resolve(msg("That sandbox already holds another thread's files."))
            : reason === "unsaved"
              ? resolve(
                  msg(
                    "A job of this thread left files in that sandbox, and they couldn’t be saved. Pick another sandbox.",
                  ),
                )
              : reason === "rate"
                ? extraStart
                  ? computeExtraStartLabel(extraStart, resolve)
                  : computeNoStartsLabel(null, startsAgainAtMs, resolve)
                : resolve(msg("Another sandbox change is in progress. Try again in a moment."));
    case "not_found":
      return reason === "expired"
        ? resolve(
            msg(
              "The changes can’t be listed: the commit this thread began at was not saved with its files.",
            ),
          )
        : reason === "storage"
          ? resolve(
              msg(
                "What this commit changed can’t be shown, because the commit before it is missing.",
              ),
            )
          : resolve(msg("That no longer exists."));
    case "invalid_request":
      return resolve(msg("The server refused these values."));
  }
}

/** The sandbox reason inside any error, or null when the error is about something else. */
export const computeFailureOf = (error: unknown) => (carriesComputeFailure(error) ? error : null);

/** Whose work kept a sandbox from being stopped: that of threads here, or a linked machine's. */
export interface ComputeUnsavedWork {
  readonly threads: readonly ComputeUnsaved[];
  readonly machine?: string | undefined;
}

/** Null for any other error. Without threads it can still be stopped without saving. */
export const computeUnsavedOf = (error: unknown): ComputeUnsavedWork | null =>
  isComputeFailure(error) && error.unsaved
    ? { threads: error.unsaved, machine: error.linked?.[0]?.machine }
    : null;

/** The sandboxes only a linked machine can save, or null for any other error. */
export const computeLinkedOf = (error: unknown) =>
  isComputeFailure(error) && error.linked?.length ? error.linked : null;

/** The sandboxes past their time that only a person can say are gone, or null for any other error. */
export const computeOverdueOf = (error: unknown) =>
  isComputeFailure(error) && error.overdue?.length ? error.overdue : null;

export function computeErrorCopy(error: unknown, resolve: M): string | null {
  return carriesComputeFailure(error) ? computeFailureCopy(error, resolve) : null;
}

export function computeErrorMessage(error: unknown, resolve: M): string {
  return (
    computeErrorCopy(error, resolve) ??
    errorDisplayMessage(error, resolve) ??
    resolve(msg("The request failed."))
  );
}

/** Why a request failed. `copy` words the reasons its view knows more about. */
export function computeRequestError(
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  resolve: M,
  copy?: (error: unknown) => string | null,
): string {
  if (isAtomCommandOutcomeUnknown(result))
    return resolve(
      msg(
        "The connection dropped before this finished, so it may have worked. Once you’re connected again, check whether it did before you try again.",
      ),
    );
  const error = squashAtomCommandFailure(result);
  return copy?.(error) ?? computeErrorMessage(error, resolve);
}
