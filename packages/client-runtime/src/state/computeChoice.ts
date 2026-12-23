import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeEligibility,
  ComputeHold,
  ComputeInventory,
  ComputeLeaseInput,
  ComputeMoveInput,
  ComputeReplaceInput,
  ComputeSandboxTarget,
  ComputeTargetRef,
  ComputeThreadStart,
  ComputeWorkspaceSource,
  EnvironmentId,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";

import {
  computeActions,
  computeCostLabel,
  computeCostMicros,
  computeFailureCopy,
  computeLeaseSeconds,
  computeMoving,
  computeProviderName,
  computeResourcesLabel,
  computeShortName,
  computeStartPriceLabel,
  formatHourly,
  formatMicros,
  sameComputeTarget,
} from "./compute.ts";
import { computeSizeLabel } from "./computeProviders.ts";
import { isNewSandbox, newSandboxes, type NewSandbox } from "./computeStart.ts";

type Request<Input> = Omit<Input, "clientRequestId">;

const refOf = ({ target: { targetId, generation } }: ComputeEligibility): ComputeTargetRef => ({
  targetId,
  generation,
});

/** Sandboxes that have not answered yet. A new one is known before the inventory lists it. */
function startingTargets(
  inventory: ComputeInventory | null,
  created: ComputeSandboxTarget | null,
  ready: readonly ComputeEligibility[],
) {
  const known = (inventory?.items ?? []).map(({ target }) => target);
  if (created && !known.some((target) => sameComputeTarget(target, created))) known.push(created);
  return known.filter(
    (target) =>
      (target.status === "starting" ||
        (target.status === "running" && target.lastPingAtMs === null)) &&
      !ready.some((option) => sameComputeTarget(option.target, target)),
  );
}

/**
 * What a thread may move into, except the sandbox it is in, and which one is chosen. One it
 * reserved comes first, also right after it was reserved. Nothing takes the place of one that a
 * person picked and that is `gone`.
 */
export function computeSandboxChoice(
  { binding, holds = [] }: Pick<ComputeBindingStatus, "binding" | "holds">,
  targets: readonly ComputeEligibility[] | null,
  inventory: ComputeInventory | null,
  picked: string | null,
  created: ComputeSandboxTarget | null = null,
) {
  const ready = targets ?? [];
  const options = ready.filter(
    ({ target }) => binding === null || !sameComputeTarget(target, binding.target),
  );
  const holdOn = (option: ComputeEligibility | undefined) =>
    holds.find(
      ({ kind, state, target }) =>
        kind === "exclusive" &&
        (state === "held" || state === "consumed") &&
        option !== undefined &&
        sameComputeTarget(target, option.target),
    );
  const isPicked = ({ targetId }: ComputeTargetRef) => targetId === picked;
  const chosen =
    picked === null
      ? (options.find(holdOn) ?? options[0])
      : options.find(({ target }) => isPicked(target));
  const hold = holdOn(chosen);
  const starting = startingTargets(inventory, created, ready);
  const missing =
    picked !== null &&
    !isNewSandbox(picked) &&
    targets !== null &&
    !ready.some(({ target }) => isPicked(target));
  // The inventory hears of one just made before the list has it.
  const coming =
    created !== null &&
    isPicked(created) &&
    inventory?.items.some(({ target }) => isPicked(target) && target.status === "running");
  return {
    options,
    chosen,
    hold,
    starting,
    gone: missing && !coming && !starting.some(isPicked),
    /** Whether the list has to be asked for again. */
    waits: missing || starting.length > 0,
    // Using a metered sandbox spends money, so it starts with a reservation whose price was shown.
    // One made for another thread is paid for already.
    reserveFirst: chosen?.target.cost.kind === "metered" && !chosen.shared && hold === undefined,
  };
}

/**
 * The move or replacement for the chosen sandbox, once nothing is left to answer. While the current
 * one answers, everything comes along (`planned`). Otherwise only the last save is left, and
 * `accepted` gives up what came after it. A new one is chosen only where no running one is offered.
 */
export function computeMoveChoice(
  binding: ComputeBinding,
  status: Pick<ComputeBindingStatus, "connection" | "leftOut" | "move" | "pickedAdapterId">,
  inventory: ComputeInventory | ComputeThreadStart | null,
  { chosen, gone }: Pick<ReturnType<typeof computeSandboxChoice>, "chosen" | "gone">,
  {
    picked,
    accepted,
    wanted,
  }: {
    readonly picked: string | null;
    readonly accepted: boolean;
    readonly wanted: Parameters<typeof newSandboxes>[1];
  },
) {
  const { threadId, revision: bindingRevision, snapshotDigest } = binding;
  const { leftOut } = status;
  const planned = computeActions(binding, status.connection).has("move");
  const fresh = planned && inventory ? newSandboxes(inventory, wanted) : [];
  // The provider a person picked for the thread comes first, and is its provider again.
  const own = fresh.find(({ adapter }) => adapter.adapterId === status.pickedAdapterId);
  const madeNew =
    picked === null
      ? chosen
        ? undefined
        : (own ?? fresh[0])
      : fresh.find(({ key }) => key === picked);
  const existing = madeNew ? undefined : chosen;
  const to: ComputeMoveInput["to"] = madeNew
    ? { kind: "new", adapterId: madeNew.adapter.adapterId }
    : existing
      ? { kind: "sandbox", target: refOf(existing) }
      : null;
  const move: Request<ComputeMoveInput> | null =
    planned && to !== null && !computeMoving(status)
      ? { threadId, bindingRevision, to, ...(leftOut ? { withoutFiles: leftOut } : {}) }
      : null;
  const replace: Request<ComputeReplaceInput> | null =
    !planned &&
    status.connection !== "connecting" &&
    existing &&
    snapshotDigest !== null &&
    accepted
      ? {
          threadId,
          bindingRevision,
          snapshotDigest,
          target: refOf(existing),
          acceptRecoveryGap: true,
        }
      : null;
  return {
    planned,
    fresh,
    existing,
    gone: gone || (picked !== null && isNewSandbox(picked) && madeNew === undefined),
    value: madeNew?.key ?? existing?.target.targetId,
    move,
    replace,
  };
}

/** What an answer to a move is given for. A sandbox that reconnects most often answers again. */
export const computeMoveState = (
  { snapshotDigest }: Pick<ComputeBinding, "snapshotDigest">,
  { connection = "ready" }: Pick<ComputeBindingStatus, "connection">,
) =>
  `${connection === "connecting" ? "ready" : connection}:${connection === "unreachable" ? snapshotDigest : ""}`;

/**
 * What was selected and accepted counts only for the `state` in which it was: another one loses
 * other work, and may not have the same sandboxes to move to.
 */
export function computeMoveAnswer<
  Choice extends Pick<ReturnType<typeof computeSandboxChoice>, "chosen" | "gone">,
>(
  state: string,
  asked: { readonly state: string; readonly accepted: boolean },
  choice: Choice & { readonly picked: string | null },
) {
  const current = asked.state === state;
  return {
    current,
    accepted: current && asked.accepted,
    picked: current ? choice.picked : "",
    choice: current ? choice : { ...choice, chosen: undefined },
  };
}

/** Said when the chosen sandbox is `gone`. */
export const COMPUTE_CHOICE_GONE = msg(
  "The sandbox you chose has ended or can’t be used any more. Choose another one.",
);

/** Said in place of the list. `bound` is a thread that is in a sandbox already. */
export function computeNoChoiceLabel(bound: boolean, admin: boolean, resolve: M): string {
  if (admin)
    return bound
      ? resolve(msg("No other sandbox is ready for this thread."))
      : resolve(msg("No sandbox is running."));
  return bound
    ? resolve(
        msg(
          "No other running sandbox is available to this thread. An administrator has to set one up or give it access.",
        ),
      )
    : resolve(
        msg(
          "No running sandbox is available to this thread. An administrator has to set one up or give it access.",
        ),
      );
}

/** The running and the new sandboxes in the order they are offered, each with what decides. */
export function computeChoiceRows(
  fresh: readonly NewSandbox[],
  options: readonly ComputeEligibility[],
  hostName: (environmentId: EnvironmentId) => string,
  resolve: M,
): ReadonlyArray<{ readonly value: string; readonly name: string; readonly detail: string }> {
  return [
    ...options.map(({ target, available }) => ({
      value: target.targetId,
      name: computeShortName(target.name),
      detail: [
        [
          computeCostLabel(target.cost, resolve),
          computeProviderName(target.provider, resolve),
          hostName(target.environmentId),
        ].join(" · "),
        resolve(msg`${{ resources: computeResourcesLabel(available, resolve) }} free`),
      ].join("\n"),
    })),
    ...fresh.map(({ key, adapter, hourlyMicros, size, startMicros }) => ({
      value: key,
      name: resolve(msg("New sandbox")),
      detail: [
        computeCostLabel(
          hourlyMicros === 0 ? { kind: "included" } : { kind: "metered", hourlyMicros },
          resolve,
        ),
        ...(startMicros ? [computeStartPriceLabel(startMicros, resolve)] : []),
        ...(size ? [computeSizeLabel({ size }, resolve)] : []),
        computeProviderName(adapter.provider, resolve, adapter.name),
        ...(adapter.environmentId ? [hostName(adapter.environmentId)] : []),
      ].join(" · "),
    })),
  ];
}

export const isFullCommit = (text: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text);

/** Compared with itself, HEAD is its own merge base, which is returned in full. */
export const CURRENT_COMMIT_PREVIEW = {
  baseRef: "HEAD",
  sourceKind: "branch-range",
  metadataOnly: true,
  trackedOnly: true,
} as const;

/** The commit and branch a folder is on, read with `CURRENT_COMMIT_PREVIEW`. */
export function computeCurrentCommit(preview: ReviewDiffPreviewResult | null) {
  const head = preview?.sources[0];
  return {
    commit: head?.mergeBase && isFullCommit(head.mergeBase) ? head.mergeBase : null,
    branch: head && head.headRef !== "HEAD" ? head.headRef : null,
  };
}

export type ComputeStartFrom = "current" | "commit" | "worker";

/**
 * What a thread's files in the sandbox start from, and which `choices` there are. `first` is false
 * once it had a sandbox. In a `shared` one it gets a folder of its own, which is not there before it
 * has worked in it.
 */
export function computeStartFiles(
  picked: ComputeStartFrom | null,
  typed: string,
  roots: readonly string[],
  first: boolean,
  shared: boolean,
  current: { readonly loading: boolean; readonly commit: string | null },
) {
  // The server imports a commit into a single folder only.
  const commits = roots.length === 1;
  const hasCurrent = commits && (current.loading || current.commit !== null);
  const files = !commits || !first || !shared;
  const choices: readonly ComputeStartFrom[] = [
    ...(hasCurrent ? ["current" as const] : []),
    ...(commits ? ["commit" as const] : []),
    ...(files ? ["worker" as const] : []),
  ];
  // Later on the sandbox can hold the thread's own work, which a commit would move aside.
  const wanted = picked ?? (first || shared ? "current" : "worker");
  const from = choices.includes(wanted)
    ? wanted
    : files
      ? "worker"
      : hasCurrent
        ? "current"
        : "commit";
  const commit = from === "current" ? current.commit : typed.trim().toLowerCase();
  const source: ComputeWorkspaceSource | null =
    from === "worker"
      ? { kind: "worker" }
      : commit !== null && isFullCommit(commit)
        ? { kind: "revision", commit }
        : null;
  return { from, choices, source };
}

const HOUR_SECONDS = 3600;
export const SANDBOX_DURATIONS = [1, 4, 8, 24, 72, 168].map((hours) => hours * HOUR_SECONDS);
/** Among durations: as long as the sandbox itself lasts, which changes every second. */
export const UNTIL_STOP = 0;

/** In words of our own: on iOS, Hermes has no name for a day. */
export function computeDurationLabel(seconds: number, resolve: M): string {
  if (seconds === UNTIL_STOP) return resolve(msg("Until it stops"));
  const days = seconds / (24 * HOUR_SECONDS);
  if (Number.isInteger(days))
    return resolve(
      msg`${plural({ days }, { one: part`${{ days }} day`, other: part`${{ days }} days` })}`,
    );
  const hours = Math.round((seconds / HOUR_SECONDS) * 10) / 10;
  return resolve(
    msg`${plural({ hours }, { one: part`${{ hours }} hour`, other: part`${{ hours }} hours` })}`,
  );
}

/**
 * A reservation of `option` for `picked`, one of the `durations` it can last at `nowMs`. `sent` is
 * the time of an attempt whose answer was lost: only the same one asks about it instead of
 * reserving again. Without an `input` it can't be made, for the reason `problem`.
 */
export function computeReservation(
  { target, operations }: ComputeEligibility,
  budget: Parameters<typeof computeLeaseSeconds>[1],
  picked: number,
  sent: number | null,
  nowMs: number,
  resolve: M,
) {
  const { cost } = target;
  const { max, untilStop } = computeLeaseSeconds(target, budget, nowMs);
  const durations = SANDBOX_DURATIONS.filter((seconds) => seconds <= max);
  if (untilStop !== null && untilStop > 0 && untilStop <= max) durations.push(UNTIL_STOP);
  const choice = durations.includes(picked) ? picked : durations.at(-1);
  const seconds = sent ?? (choice === UNTIL_STOP ? untilStop : choice) ?? 0;
  const price =
    cost.kind === "metered" && !cost.paidBy ? computeCostMicros(cost.hourlyMicros, seconds) : 0;
  const problem = !operations.includes("lease")
    ? resolve(msg("This thread may not reserve that sandbox. An admin can allow it."))
    : seconds > 0
      ? null
      : untilStop !== null && untilStop <= 0
        ? resolve(msg("That sandbox is about to stop."))
        : computeFailureCopy({ code: "budget_exceeded", reason: "ttl" }, resolve);
  const input: Omit<Request<ComputeLeaseInput>, "threadId"> | null =
    problem === null
      ? {
          target: { targetId: target.targetId, generation: target.generation },
          ttlSeconds: seconds,
          maxCostMicros: price,
        }
      : null;
  return { durations, choice, seconds, price, problem, input };
}

/** The most a metered sandbox costs, for a `duration` or `until` a time, both ready to read. */
export function computePriceLabel(
  hourlyMicros: number,
  totalMicros: number,
  time: { readonly duration: string } | { readonly until: string },
  resolve: M,
): string {
  const total = formatMicros(totalMicros);
  const hourly = formatHourly(hourlyMicros);
  return "until" in time
    ? resolve(msg`At most ${{ total }}: ${{ hourly }} an hour until ${{ until: time.until }}`)
    : resolve(msg`At most ${{ total }}: ${{ hourly }} an hour for ${{ duration: time.duration }}`);
}

export const computeReserveLabel = (priceMicros: number, resolve: M) =>
  priceMicros === 0
    ? resolve(msg("Reserve at no extra cost"))
    : resolve(msg`Reserve for ${{ price: formatMicros(priceMicros) }}`);

/**
 * Everything the thread has reserved, also a sandbox it left or may no longer use. One given up
 * while a job runs lets that job end, and nothing new start.
 */
export const computeReservations = ({ holds = [] }: Pick<ComputeBindingStatus, "holds">) =>
  holds.filter(
    ({ kind, state }) => kind === "exclusive" && state !== "released" && state !== "draining",
  );

export const computeReservedLabel = (
  { reservedMicros }: Pick<ComputeHold, "reservedMicros">,
  until: string,
  resolve: M,
) =>
  reservedMicros > 0
    ? resolve(msg`Reserved until ${{ until }} for up to ${{ price: formatMicros(reservedMicros) }}`)
    : resolve(msg`Reserved until ${{ until }}`);
