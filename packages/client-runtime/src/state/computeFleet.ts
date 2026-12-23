// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The timer that ages an unreachable server's sandboxes, in an atom outside an Effect runtime.
import {
  COMPUTE_STOP_AHEAD_MS,
  type ComputeBudget,
  type ComputeHold,
  type ComputeInventory,
  type ComputeSandboxes,
  type ComputeSandboxTarget,
  type ComputeUnsaved,
  type EnvironmentId,
} from "@t3tools/contracts";
import { type M, msg, part, plural } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  computeCostLabel,
  computeErrorMessage,
  computeSandboxItems,
  type ComputeSandboxItem,
  type ComputeUnsavedWork,
  computeLeftOutNames,
  computeShortName,
  computeThreadsLabel,
  computeUsedByLabel,
  formatMicros,
} from "./compute.ts";
import type { ClusterSource } from "./machineCluster.ts";
import { formatAge, formatGiB } from "./machineFormat.ts";

// The server reads its sandboxes every 30 seconds and trusts a measurement this long.
const READING_HOLDS_MS = 90_000;

// As often as the row of the server itself moves its "last seen" on.
const AWAY_REFRESH_MS = 60_000;

/** A sandbox as a row of the machines view. */
export interface FleetSandbox extends Pick<
  ComputeSandboxItem,
  "target" | "threadIds" | "activeJobs" | "emptying" | "usedBy"
> {
  /** None too where this connection may not hear of them. */
  readonly holds: readonly ComputeHold[];
  /** What it adds to the cluster's total while it runs; its id also keys the row. */
  readonly source: ClusterSource;
  /** The server that manages it, whose threads use it. */
  readonly environmentId: EnvironmentId;
  readonly state: "running" | "idle" | "shared" | "reserved" | "silent" | "starting" | "ended";
  /** The row of the server that stops it instead, where this connection may not do that here. */
  readonly stopAt?: FleetSandbox;
  /** How long ago it last reported; null when it never did. */
  readonly seenAgeMs: number | null;
}

export interface SandboxFleet {
  readonly sandboxes: ReadonlyArray<FleetSandbox>;
  /** One a server that has limits. */
  readonly budgets: ReadonlyArray<{ readonly label: string; readonly budget: ComputeBudget }>;
  readonly errors: ReadonlyArray<{ readonly label: string; readonly error: unknown }>;
}

const listed = ({ target, holds = [], activeJobs }: ComputeSandboxItem) =>
  target.status !== "deleted" &&
  (target.status !== "stopped" || holds.length > 0 || activeJobs > 0);

function stateOf(item: ComputeSandboxItem, silent: boolean): FleetSandbox["state"] {
  const { target, holds = [], activeJobs, threadIds, idleSinceMs, usedBy } = item;
  if (target.status === "starting") return "starting";
  if (target.status !== "running" && target.status !== "unknown") return "ended";
  if (silent || target.status === "unknown") return "silent";
  // Only the machine it was made for knows whether anything runs in it.
  if (usedBy !== undefined) return "running";
  if (idleSinceMs !== undefined || (activeJobs === 0 && threadIds.length === 0)) return "idle";
  if (threadIds.length > 1) return "shared";
  return holds.some(({ kind }) => kind === "exclusive") ? "reserved" : "running";
}

/** `awayMs`: how long the server that manages them hasn't answered, null while it does. */
function fleetSandboxes(
  environmentId: EnvironmentId,
  seen: ComputeInventory | ComputeSandboxes,
  receivedAtMs: number,
  awayMs: number | null,
): ReadonlyArray<FleetSandbox> {
  return computeSandboxItems(seen)
    .filter(listed)
    .map((item): FleetSandbox => {
      const { target, holds = [], threadIds, activeJobs } = item;
      const state = stateOf(item, item.stale || awayMs !== null);
      const { sample, lastPingAtMs } = target;
      const ageMs = (atMs: number) => Math.max(0, seen.observedAtMs - atMs);
      return {
        target,
        holds,
        threadIds,
        activeJobs,
        ...(item.usedBy !== undefined && { usedBy: item.usedBy }),
        environmentId,
        emptying: state !== "ended" && item.emptying,
        state,
        seenAgeMs: lastPingAtMs === null ? null : ageMs(lastPingAtMs) + (awayMs ?? 0),
        source: {
          id: `${environmentId}/${target.targetId}`,
          label: computeShortName(target.name),
          state: state === "silent" ? "unreachable" : "reachable",
          // Docker's sandboxes run on the host's own cores and memory; any other has a machine of its own.
          sharesHostId:
            (target.via?.provider ?? target.provider) === "sbx" ? target.environmentId : null,
          reading: {
            receivedAtMs,
            sampleAgeMs: sample === null ? 0 : ageMs(sample.receivedAtMs),
            holdsMs: READING_HOLDS_MS,
            totals: sample && {
              cpuUtilization: 1 - sample.available.cpuMillicores / sample.total.cpuMillicores,
              cpuCount: sample.total.cpuMillicores / 1000,
              memoryTotalBytes: sample.total.memoryBytes,
              memoryAvailableBytes: sample.available.memoryBytes,
            },
          },
        },
      };
    });
}

/**
 * Both servers list a sandbox that one made at the other's provider. The one whose threads work in
 * it can save them, so its row stays while that server answers. It is stopped there too, unless only
 * the other one takes this connection for an administrator.
 */
function withoutTwins(
  sandboxes: readonly FleetSandbox[],
  administered: ReadonlySet<EnvironmentId>,
): readonly FleetSandbox[] {
  const isElsewhere = ({ environmentId, target }: FleetSandbox) =>
    environmentId !== target.environmentId;
  const byId = (rows: readonly FleetSandbox[]) =>
    new Map(rows.map((one) => [one.target.targetId, one] as const));
  const lent = byId(sandboxes.filter(({ usedBy }) => usedBy !== undefined));
  const heard = byId(sandboxes.filter((one) => isElsewhere(one) && one.state !== "silent"));
  return sandboxes.flatMap((sandbox) => {
    const { targetId } = sandbox.target;
    if (sandbox.usedBy !== undefined) return heard.has(targetId) ? [] : [sandbox];
    const twin = isElsewhere(sandbox) ? lent.get(targetId) : undefined;
    if (twin === undefined) return [sandbox];
    if (!heard.has(targetId)) return [];
    return administered.has(sandbox.environmentId) ? [sandbox] : [{ ...sandbox, stopAt: twin }];
  });
}

/** The sandboxes of every server where this connection may see them, in the order of the servers. */
export function createSandboxFleetAtom(options: {
  readonly serversAtom: Atom.Atom<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >;
  readonly unreachable: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** Read only while someone looks: the server asks its providers for it. */
  readonly sandboxes: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<ComputeInventory | ComputeSandboxes, unknown>>;
}): Atom.Atom<SandboxFleet> {
  return Atom.make((get): SandboxFleet => {
    const sandboxes: FleetSandbox[] = [];
    const budgets: SandboxFleet["budgets"][number][] = [];
    const errors: SandboxFleet["errors"][number][] = [];
    const administered = new Set<EnvironmentId>();
    let refreshInMs = Number.POSITIVE_INFINITY;
    for (const { environmentId, label } of get(options.serversAtom)) {
      const result = get(options.sandboxes(environmentId));
      const last = AsyncResult.isFailure(result)
        ? Option.getOrNull(result.previousSuccess)
        : AsyncResult.isSuccess(result)
          ? result
          : null;
      if (last === null) {
        if (AsyncResult.isFailure(result))
          errors.push({ label, error: Cause.squash(result.cause) });
        continue;
      }
      const awayMs = get(options.unreachable(environmentId))
        ? Math.max(0, Date.now() - last.timestamp)
        : null;
      const own = fleetSandboxes(environmentId, last.value, last.timestamp, awayMs);
      if (awayMs !== null && own.length > 0)
        refreshInMs = Math.min(refreshInMs, AWAY_REFRESH_MS - (awayMs % AWAY_REFRESH_MS));
      sandboxes.push(...own);
      if ("budget" in last.value) administered.add(environmentId);
      const budget = "budget" in last.value ? last.value.budget : null;
      if (budget !== null && own.length > 0) budgets.push({ label, budget });
    }
    if (Number.isFinite(refreshInMs)) {
      const timer = setTimeout(() => get.refreshSelf(), refreshInMs);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return { sandboxes: withoutTwins(sandboxes, administered), budgets, errors };
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("compute:fleet"));
}

/** What the cluster's total counts. One that ended is no machine any more. */
export const fleetSandboxSources = ({ sandboxes }: SandboxFleet) =>
  sandboxes.filter(({ state }) => state !== "ended").map(({ source }) => source);

export function computeTargetStatusLabel(
  status: ComputeSandboxTarget["status"],
  resolve: M,
): string {
  switch (status) {
    case "starting":
      return resolve(msg({ context: "sandbox status" })`Starting`);
    case "running":
      return resolve(msg({ context: "sandbox status" })`Running`);
    case "stopping":
      return resolve(msg({ context: "sandbox status" })`Stopping`);
    case "stopped":
      return resolve(msg({ context: "sandbox status" })`Stopped`);
    case "failed":
      return resolve(msg({ context: "sandbox status" })`Failed`);
    case "deleted":
      return resolve(msg({ context: "sandbox status" })`Deleted`);
    case "unknown":
      return resolve(msg({ context: "sandbox status" })`Unknown`);
  }
}

function stateLabel({ state, target }: FleetSandbox, resolve: M): string {
  switch (state) {
    case "idle":
      return resolve(msg({ context: "a sandbox nothing runs in" })`Idle`);
    case "shared":
      return resolve(msg({ context: "a sandbox several threads work in" })`Shared`);
    case "reserved":
      return resolve(msg({ context: "a sandbox one thread has to itself" })`Reserved`);
    case "silent":
      return resolve(
        msg({ context: "a sandbox that stopped sending measurements" })`Not reporting`,
      );
    default:
      return computeTargetStatusLabel(target.status, resolve);
  }
}

/** What it does now, and what that costs or whose hardware it is on. `host` names that machine. */
export function fleetSandboxLabel(sandbox: FleetSandbox, host: string, resolve: M): string {
  const { state, emptying, seenAgeMs, source, target } = sandbox;
  const about =
    state === "silent"
      ? seenAgeMs === null
        ? null
        : resolve(msg`seen ${{ age: formatAge(seenAgeMs) }} ago`)
      : source.sharesHostId === null
        ? target.cost && computeCostLabel(target.cost, resolve)
        : resolve(
            msg({
              context: "a sandbox that uses this machine's cores and memory",
            })`shares ${{ host }}`,
          );
  return [
    stateLabel(sandbox, resolve),
    ...(emptying
      ? [
          resolve(
            msg({
              context: "a sandbox whose provider takes nothing new and stops the quiet ones",
            })`Emptying`,
          ),
        ]
      : []),
    ...(about ? [about] : []),
  ].join(" · ");
}

/** The threads and jobs in it. `title`: that of the first thread, where it is to be named. */
export function fleetSandboxUse(
  { threadIds, activeJobs, usedBy }: FleetSandbox,
  resolve: M,
  title?: string,
): string {
  if (usedBy !== undefined) return computeUsedByLabel(usedBy, resolve);
  const threads = threadIds.length;
  return [
    title === undefined
      ? resolve(
          msg`${plural({ count: threads }, { one: part`${{ count: threads }} thread`, other: part`${{ count: threads }} threads` })}`,
        )
      : computeThreadsLabel(title, threads, resolve),
    ...(activeJobs > 0
      ? [
          resolve(
            msg`${plural({ count: activeJobs }, { one: part`${{ count: activeJobs }} running job`, other: part`${{ count: activeJobs }} running jobs` })}`,
          ),
        ]
      : []),
  ].join(" · ");
}

/** What stopping it does, for the person who is about to. */
export const fleetSandboxStopNote = (sandbox: FleetSandbox, resolve: M) => {
  const { threadIds, usedBy } = sandbox.stopAt ?? sandbox;
  return usedBy !== undefined
    ? resolve(
        msg`Only ${{ machine: usedBy }} can save the work in it. If some isn’t saved yet, the sandbox isn’t stopped and you decide.`,
      )
    : threadIds.length === 0
      ? resolve(msg("It cannot be started again from here."))
      : resolve(
          msg(
            "Stopping ends what these threads run in it. Their files are saved first, which can take 10 minutes for a large project. If something can’t be saved, the sandbox isn’t stopped and you decide.",
          ),
        );
};

/** Above the threads whose work could not be saved, each with its `fleetUnsavedLoss`. */
export function fleetUnsavedNote({ threads, machine }: ComputeUnsavedWork, resolve: M): string {
  if (machine !== undefined)
    return resolve(
      msg`Not stopped: ${{ machine }} has work in this sandbox that isn’t saved, and only ${{ machine }} can save it. Stopping without saving may lose it.`,
    );
  const count = threads.length;
  if (count === 0)
    return resolve(
      msg(
        "Not stopped: some of the work in this sandbox couldn’t be saved. Stopping without saving loses it.",
      ),
    );
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`Not stopped: some work of ${{ count }} thread couldn’t be saved. Stopping without saving loses:`,
        other: part`Not stopped: some work of ${{ count }} threads couldn’t be saved. Stopping without saving loses:`,
      },
    )}`,
  );
}

export function fleetUnsavedLoss(
  { savedAtMs, leftOut }: ComputeUnsaved,
  formatTime: (atMs: number) => string,
  resolve: M,
): string {
  if (savedAtMs === undefined) return resolve(msg("everything it did there"));
  const time = formatTime(savedAtMs);
  return leftOut
    ? resolve(
        msg`${{ files: computeLeftOutNames(leftOut, resolve) }}, and everything since ${{ time }}`,
      )
    : resolve(msg`everything since ${{ time }}`);
}

export const fleetBudgetLabel = (
  { committedMicros, reservedMicros, policy }: ComputeBudget,
  resolve: M,
) =>
  resolve(
    msg`${{ spent: formatMicros(committedMicros + reservedMicros) }} of ${{ cap: formatMicros(policy.capMicros) }} spent or reserved`,
  );

export const fleetErrorLabel = (error: unknown, resolve: M) =>
  resolve(msg`Could not read the sandboxes: ${{ reason: computeErrorMessage(error, resolve) }}`);

const used = (total: number, available: number) => Math.max(0, total - available);

/** Everything else there is to say, a line each. `time` writes a moment as the client does. */
export function fleetSandboxDetails(
  { target: { sample, status, expiresAtMs }, holds, seenAgeMs }: FleetSandbox,
  time: (atMs: number) => string,
  resolve: M,
): readonly string[] {
  const lines: string[] = [];
  if (sample !== null) {
    const { total, available } = sample;
    const cores = (millicores: number) => (millicores / 1000).toFixed(1);
    lines.push(
      [
        resolve(
          msg`CPU ${{ used: cores(used(total.cpuMillicores, available.cpuMillicores)) }} of ${{ total: cores(total.cpuMillicores) }}`,
        ),
        resolve(
          msg`Memory ${{ used: formatGiB(used(total.memoryBytes, available.memoryBytes)) }} of ${{ total: formatGiB(total.memoryBytes) }} GB`,
        ),
        resolve(
          msg`Disk ${{ used: formatGiB(used(total.diskBytes, available.diskBytes)) }} of ${{ total: formatGiB(total.diskBytes) }} GB`,
        ),
      ].join(" · "),
    );
  }
  lines.push(
    seenAgeMs === null
      ? resolve(msg`Never reported`)
      : resolve(msg`Reported ${{ age: formatAge(seenAgeMs) }} ago`),
  );
  for (const { kind, expiresAtMs: endsAtMs, reservedMicros } of holds) {
    const until = time(endsAtMs);
    const price = formatMicros(reservedMicros);
    lines.push(
      kind === "shared"
        ? resolve(msg`Shared use until ${{ until }}, up to ${{ price }}`)
        : reservedMicros > 0
          ? resolve(msg`Reserved by one thread until ${{ until }}, up to ${{ price }}`)
          : resolve(msg`Reserved by one thread until ${{ until }}`),
    );
  }
  if (expiresAtMs) {
    const stopsAt = time(expiresAtMs - COMPUTE_STOP_AHEAD_MS);
    lines.push(
      // oxlint-disable-next-line effecttsgo/global-date -- Read as the page is drawn, outside any Effect.
      expiresAtMs <= Date.now() && status !== "stopped"
        ? resolve(msg`Should have stopped at ${{ time: stopsAt }}`)
        : resolve(msg`Stops at ${{ time: stopsAt }}`),
    );
  }
  return lines;
}

/** Until when it is paid for or kept, under its state in the row. */
export function fleetSandboxHeld(
  { holds }: FleetSandbox,
  time: (atMs: number) => string,
  resolve: M,
): string | null {
  const [first] = holds;
  if (first === undefined) return null;
  const last = holds.reduce((a, b) => (b.expiresAtMs > a.expiresAtMs ? b : a), first);
  const until = time(last.expiresAtMs);
  return last.reservedMicros > 0
    ? resolve(
        msg({
          context: "a reserved sandbox",
        })`until ${{ until }}, up to ${{ price: formatMicros(last.reservedMicros) }}`,
      )
    : resolve(msg({ context: "a reserved sandbox" })`until ${{ until }}`);
}
