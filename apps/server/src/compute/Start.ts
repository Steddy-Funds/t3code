import {
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBindingStatus,
  type ComputeBudget,
  type ComputeDigest,
  type ComputeExtraStart,
  type ComputeFailure,
  type ComputeQuotaUse,
  ComputeSandboxStart,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeTargetRef,
  type ComputeThreadStart,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { allowance, capProblem, mayStart, priceOf, readChoices } from "./Allowance.ts";
import type { bindings } from "./Bindings.ts";
import { CREATED_ROOT, type capacity } from "./Capacity.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import {
  failure,
  fingerprint,
  operationId,
  publicResult,
  readBinding,
  ref,
  refused,
  sameTarget,
  START,
  updateReceipt,
} from "./Core.ts";
import { connectionOf, dimensions, hasEnded } from "./Placement.ts";
import type { reclaim } from "./Reclaim.ts";
import { awaitConnection, transport, type ControllerPorts } from "./Routing.ts";
import { CLOSE_BROWSER } from "./sbx/SbxDriver.ts";
import { isTaken } from "./WorkspaceAccess.ts";

const toGib = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
const AMOUNT = {
  cpuMillicores: (millicores: number) => millicores / 1000,
  memoryBytes: toGib,
  diskBytes: toGib,
};
const UNIT = { cpuMillicores: "CPUs", memoryBytes: "GB of memory", diskBytes: "GB of disk" };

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
  repositories: "A sandbox gets one repository, and this project has several.",
  subfolder: "Only a repository's top folder can go into a sandbox yet.",
  emptying: "The sandbox provider is being emptied and takes no new sandboxes.",
  limits_ended: "The spending limits for sandboxes have ended.",
  no_room: "There is no room for another sandbox.",
  spending_cap: "The spending limit for sandboxes is reached.",
  signed_out: "The sandbox provider is signed out.",
  no_starts: "The sandbox provider's plan allows no start right now.",
  not_running: "The sandbox provider isn't running.",
  no_answer: "The sandbox provider didn't answer.",
  needs_setting: "The sandbox provider needs a setting.",
  copy: "The project couldn't be copied to the sandbox.",
  other: "The sandbox wasn't created.",
};

const usd = (micros: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 6,
  }).format(micros / 1_000_000);

const extraStartText = ({ micros, limit }: ComputeExtraStart) => {
  const costs = `The sandbox provider's plan has no included start left, and the next one costs ${usd(micros)}`;
  if (!limit) return `${costs}, which this request doesn't accept.`;
  const [most, used] = [usd(limit.limitMicros), usd(limit.usedMicros)];
  switch (limit.kind) {
    case "price":
      return `${costs}. The user allows at most ${most} for one start.`;
    case "month":
      return `${costs}. The user allows ${most} a month for such starts, and ${used} of that is used.`;
    case "spending":
      return `${costs}. That would pass the user's spending limit: ${used} of ${most} is spent or reserved.`;
  }
};

export const noStartsText = ({
  startsAgainAtMs,
  startsKept,
  extraStart,
}: Pick<ComputeStartProblem, "startsAgainAtMs" | "startsKept" | "extraStart">) => {
  const time =
    startsAgainAtMs === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(startsAgainAtMs));
  if (extraStart)
    return `${extraStartText(extraStart)}${time ? ` By ${time} the plan has included ones again.` : ""}`;
  if (startsKept)
    return `The sandbox provider's plan keeps its last starts of the day for threads a person starts, and no other is left. ${time ? `By ${time} there are more.` : "The provider doesn't say when there are more."}`;
  return time ? `The sandbox provider's plan has no starts left until ${time}.` : TEXT.no_starts;
};

export class ComputeStartFailure extends Schema.TaggedError<ComputeStartFailure>()(
  "ComputeStartFailure",
  { start: ComputeSandboxStart, detail: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    if (this.detail) return this.detail;
    const { quota } = this.start.problem ?? {};
    if (quota) {
      const { asked, inUse, limit } = quota;
      const missing = dimensions
        .filter((key) => inUse[key] + asked[key] > limit[key])
        .map((key) => `${AMOUNT[key](inUse[key])} of ${AMOUNT[key](limit[key])} ${UNIT[key]}`);
      return `There is no room for another sandbox: ${missing.join(" and ")} are in use.`;
    }
    const { reason = "other", ...problem } = this.start.problem ?? {};
    return reason === "no_starts" ? noStartsText(problem) : TEXT[reason];
  }
}

export const cannotStart = (problem: ComputeStartProblem, start: ComputeSandboxStart = {}) =>
  new ComputeStartFailure({ start: { ...start, problem } });

/** For a task that found no room or no start, what the thread that gave it can do instead. */
export const withShared = (error: ComputeStartFailure) =>
  error.start.problem?.reason === "no_room" || error.start.problem?.reason === "no_starts"
    ? new ComputeStartFailure({
        start: error.start,
        detail: `${error.message} Isolation "shared" runs this task in the sandbox of the thread that gave it.`,
      })
    : error;

/** Why a task can't start from the files of the thread that gave it, for that thread's agent. */
export function parentUnsaved({ code, reason }: ComputeFailure, approve: readonly string[] = []) {
  const more = approve.length - 5;
  const names = `${approve
    .slice(0, 5)
    .map((path) => `\`${path}\``)
    .join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  const why =
    code === "approval_required"
      ? `The user has to approve ${names} first, because of its name or size.`
      : code === "denied" && reason === "roots"
        ? "A symbolic link there leads out of the project or to a file T3 keeps back."
        : code === "unsupported_surface"
          ? "T3 can't save a repository inside the project, a changed submodule or an unfinished merge."
          : code === "invalid_request" && reason === "quota"
            ? "Too much has changed there."
            : code === "busy"
              ? "They changed meanwhile, so it can work the next time."
              : code === "unavailable"
                ? "Its sandbox did not answer."
                : "";
  return new ComputeStartFailure({
    start: { problem: { reason: code === "unavailable" ? "no_answer" : "copy" } },
    detail: `The files of the thread that gave this task could not be saved, so it got no sandbox. ${why && `${why} `}Isolation "shared" runs it in that thread's own sandbox.`,
  });
}

export interface ComputeStartInput {
  readonly threadId: ThreadId;
  /** Null when it can't be read. Then only a saved snapshot can fill the sandbox. */
  readonly source:
    | { readonly commit: string; readonly branch?: string }
    /** Its parent's files, from `parentFiles`, or a run's, from `runSource`. */
    | { readonly snapshotDigest: ComputeDigest }
    | null;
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
  { provider, adapterId }: ComputeAdapter,
  budget: ComputeBudget,
  costMicros: number,
): ComputeStartProblem => {
  const { code, reason, quota, startsAgainAtMs, startsKept, extraStart } = error;
  if (quota) return { reason: "no_room", quota };
  const overCap = reason === "cap" ? capProblem(budget, adapterId, costMicros) : null;
  if (overCap) return overCap;
  if (code === "denied" && reason === "provider")
    return { reason: "needs_setting", command: CLOSE_BROWSER };
  if (code === "unsupported_surface" && reason === "provider") return { reason: "not_running" };
  if (reason === "signed_out") return { reason: "signed_out" };
  if (code === "busy" && reason === "rate")
    return {
      reason: "no_starts",
      ...(startsAgainAtMs !== undefined && { startsAgainAtMs }),
      ...(startsKept && { startsKept }),
      ...(extraStart && { extraStart }),
    };
  if (code === "unavailable")
    return { reason: reason === "quota" && provider === "sbx" ? "not_running" : "no_answer" };
  return { reason: refused(error) && code !== "not_found" ? "other" : "no_answer" };
};

type MakeInput = Pick<ComputeStartInput, "threadId" | "onProgress"> & {
  /** Only at this provider. */
  readonly only?: ComputeAdapterId;
};

/** Makes the sandbox a thread starts in, or goes on in once its earlier one has ended. */
export function starts(
  ports: ControllerPorts,
  {
    create,
    recoverCreate,
    discard: stop,
  }: Pick<ReturnType<typeof capacity>, "create" | "recoverCreate" | "discard">,
  {
    bind,
    startFromParent,
    replace,
    leave,
  }: Pick<ReturnType<typeof bindings>, "bind" | "startFromParent" | "replace" | "leave">,
  { makeRoom }: Pick<ReturnType<typeof reclaim>, "makeRoom">,
) {
  const { store, policy } = ports;
  const actorOf = (threadId: ThreadId) => ({ kind: "thread", threadId }) as const;

  const startPlace = Effect.fn("ComputeService.startPlace")(function* () {
    const found = yield* readChoices(ports);
    const now = yield* Clock.currentTimeMillis;
    if (!found || now < found.budget.policy.startsAtMs) return null;
    const { startInSandbox, endsAtMs } = found.budget.policy;
    const problem: ComputeStartProblem | null =
      now >= endsAtMs
        ? { reason: "limits_ended", limitsEndAtMs: endsAtMs }
        : found.choices.length
          ? null
          : { reason: "emptying" };
    const place: ComputeThreadStart = {
      default: startInSandbox === false ? "machine" : "sandbox",
      ...(problem && { problem }),
    };
    return place;
  }, publicResult);

  const startReceipts = Effect.fn("ComputeStart.startReceipts")(function* (threadId: ThreadId) {
    const receipts: ComputeReceipt[] = [];
    while (true) {
      const receipt = (yield* store.operations.byRequest({
        namespace: fingerprint(["thread", threadId]),
        threadId,
        verb: "create",
        clientRequestId: `${START}${receipts.length}`,
      }))?.value;
      if (!receipt) return receipts;
      receipts.push(receipt);
    }
  });

  /**
   * The last `usable` sandbox T3 made for the thread that still runs, with its folder free, and the
   * providers that can't say what became of an earlier create. Those get no second one, since the
   * first may have worked.
   */
  const latest = Effect.fn("ComputeStart.latest")(function* (
    threadId: ThreadId,
    usable: (target: ComputeSandboxTarget) => boolean = () => true,
  ) {
    const silent = new Set<ComputeAdapterId>();
    let target: ComputeSandboxTarget | null = null;
    for (const receipt of yield* startReceipts(threadId)) {
      const now = yield* Clock.currentTimeMillis;
      const { state, quote, adapterId, operationId } = receipt;
      if (state === "failed" || (!receipt.target && (quote?.validUntilMs ?? 0) <= now)) continue;
      const made = yield* recoverCreate(operationId).pipe(Effect.option);
      if (Option.isNone(made)) {
        if (!receipt.target && adapterId) silent.add(adapterId);
      } else if (
        made.value &&
        made.value.status !== "stopping" &&
        !hasEnded(made.value, made.value, now) &&
        usable(made.value) &&
        !(yield* isTaken(store, threadId, made.value, [CREATED_ROOT]))
      )
        target = made.value;
    }
    return { target, silent };
  }, publicResult);

  /** One that can't be stopped now ends at its deadline, or is used by the next try. */
  const discard = (threadId: ThreadId, target: ComputeSandboxTarget) =>
    stop(threadId, ref(target)).pipe(Effect.ignore);

  /** The thread works elsewhere now, so what an unanswered create made is stopped once it turns up. */
  const giveUp = (threadId: ThreadId) =>
    store.transaction(
      Effect.gen(function* () {
        for (const { operationId, state, target } of yield* startReceipts(threadId))
          if (!target && state !== "failed")
            yield* updateReceipt(store, operationId, { state, givenUp: true });
      }),
    );

  /** What stopped starts still have to end. The thread's next start waits for it, nobody else. */
  const endings = new Map<ThreadId, Fiber.Fiber<void>>();
  const end = Effect.fnUntraced(function* (threadId: ThreadId, ending: Effect.Effect<void>) {
    const before = endings.get(threadId);
    const all = before ? Effect.andThen(Fiber.await(before), ending) : ending;
    endings.set(threadId, yield* Effect.forkDetach(all));
  });

  const endLater = (threadId: ThreadId, target: ComputeSandboxTarget) =>
    end(threadId, discard(threadId, target));

  const make = Effect.fn("ComputeStart.make")(function* (
    { threadId, onProgress, only }: MakeInput,
    start: ComputeSandboxStart,
    silent: ReadonlySet<ComputeAdapterId>,
    stopped: () => boolean,
  ) {
    const found = yield* readChoices(ports).pipe(
      publicResult,
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
    if (!found?.choices.length)
      return yield* cannotStart({ reason: found ? "emptying" : "other" }, start);
    let firstRefusal: ComputeStartFailure | null = null;
    let full: ComputeQuotaUse | undefined;
    const fullFor: ComputeAdapter[] = [];
    /** Those without an included start whose next one may be paid for. */
    const payable = new Set<ComputeAdapterId>();
    const tryAll = Effect.fnUntraced(function* (paying: boolean) {
      for (const { adapter, rate } of found.choices) {
        if (stopped()) return null;
        const { provider, name: adapterName, adapterId } = adapter;
        if ((only && adapterId !== only) || (paying && !payable.has(adapterId))) continue;
        const here = { ...start, provider, adapterName };
        yield* onProgress("create", here);
        const no = (problem: ComputeStartProblem) => cannotStart(problem, here);
        if (silent.has(adapterId)) {
          firstRefusal ??= no({ reason: "no_answer" });
          continue;
        }
        const allowed = yield* allowance(store, threadId, found.budget, adapter, rate).pipe(
          Effect.mapError(() => no({ reason: "other" })),
        );
        if ("problem" in allowed) {
          full ??= allowed.problem.quota;
          if (allowed.problem.quota) fullFor.push(adapter);
          firstRefusal ??= no(allowed.problem);
          continue;
        }
        const own = found.budget.providers?.find((one) => one.adapterId === adapterId);
        const maxStartMicros = paying ? own?.extraStarts?.maxMicros : undefined;
        const { plan } = allowed;
        const earlier = yield* startReceipts(threadId).pipe(
          Effect.mapError(() => no({ reason: "other" })),
        );
        // One that sleeps costs a moment here, where nothing is reserved yet.
        const made = yield* transport(ports, adapter.environmentId)
          .enrolled(adapter.environmentId, adapterId)
          .pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () => Effect.fail(failure("unavailable", "link")),
            }),
            Effect.filterOrFail(
              () => !stopped(),
              () => failure("busy", "provider"),
            ),
            Effect.andThen(
              create(actorOf(threadId), {
                threadId,
                clientRequestId: `${START}${earlier.length}`,
                adapterId,
                product: rate.product,
                ...plan,
                ...(maxStartMicros !== undefined && { maxStartMicros }),
              }),
            ),
            logged(threadId, "create"),
            Effect.result,
          );
        if (Result.isSuccess(made)) return { target: made.success, start: here };
        // TODO(#169): out of starts, join a running sandbox that gets tighter, before the next provider.
        full ??= made.failure.quota;
        if (made.failure.quota) fullFor.push(adapter);
        if (priceOf(made.failure) !== undefined) payable.add(adapterId);
        firstRefusal ??= no(createProblem(made.failure, adapter, found.budget, plan.maxCostMicros));
      }
      return null;
    });
    const made = yield* tryAll(false);
    if (made) return made;
    // No thread loses its sandbox for a start that is known to be refused.
    const possible = Effect.findFirst(fullFor, (adapter) => mayStart(ports, threadId, adapter));
    if (full && !stopped() && Option.isSome(yield* possible) && (yield* makeRoom(threadId, full))) {
      firstRefusal = null;
      const again = yield* tryAll(false);
      if (again) return again;
    }
    if (payable.size > 0 && !stopped()) {
      firstRefusal = null;
      const paid = yield* tryAll(true);
      if (paid) return paid;
    }
    return yield* firstRefusal ?? cannotStart({ reason: "other" }, start);
  });

  /** A stop doesn't wait for a create, which runs on so that its sandbox can be ended. */
  const makeOrEnd = Effect.fn("ComputeStart.makeOrEnd")(function* (
    input: MakeInput,
    start: ComputeSandboxStart,
    silent: ReadonlySet<ComputeAdapterId>,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const { threadId } = input;
    let stopped = false;
    const making = yield* make(input, start, silent, () => stopped).pipe(Effect.forkDetach);
    return yield* restore(Fiber.join(making)).pipe(
      Effect.onInterrupt(() => {
        stopped = true;
        // First, so that one still waiting for its turn doesn't pay for its start.
        return giveUp(threadId).pipe(
          Effect.ignore,
          Effect.andThen(
            end(
              threadId,
              Fiber.join(making).pipe(
                Effect.flatMap(({ target }) => discard(threadId, target)),
                Effect.ignore,
              ),
            ),
          ),
        );
      }),
    );
  });

  /** The sandbox T3 made for the thread before, or a new one. */
  const obtain = Effect.fn("ComputeStart.obtain")(function* (
    input: MakeInput,
    start: ComputeSandboxStart,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    usable?: (target: ComputeSandboxTarget) => boolean,
  ) {
    const { threadId } = input;
    const ending = endings.get(threadId);
    if (ending) yield* restore(Fiber.await(ending));
    endings.delete(threadId);
    const { target, silent } = yield* restore(latest(threadId, usable)).pipe(
      logged(threadId, "latest"),
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
    return target
      ? { target, start: { ...start, provider: target.provider } }
      : yield* makeOrEnd(input, start, silent, restore);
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

  /** For a thread whose sandbox ended before any snapshot: its own branch, or its first commit. */
  const unsaved = Effect.fn("ComputeStart.unsaved")(function* ({
    threadId,
    binding,
    work,
  }: ComputeBindingStatus) {
    const workspace = binding && (yield* store.workspaces.get(binding.workspaceId))?.value;
    if (!workspace) return null;
    if (work?.named) {
      const { branchState } = yield* ports.workspaces.branch(threadId, work.branch);
      if (branchState !== "none")
        return {
          startedFrom: "branch" as const,
          commit: `refs/heads/${work.branch}`,
          branch: work.branch,
        };
    }
    const { startCommit } = workspace;
    return startCommit ? { startedFrom: "start" as const, commit: startCommit } : null;
  });

  const fill = Effect.fn("ComputeStart.fill")(function* (
    { threadId, source }: ComputeStartInput,
    target: ComputeSandboxTarget,
  ) {
    const actor = actorOf(threadId);
    const { status } = yield* readBinding(store, threadId);
    const request = { threadId, target: ref(target), clientRequestId: operationId() };
    const expectedRevision = status.revision;
    if (status.binding) {
      const { snapshotDigest } = status.binding;
      if (snapshotDigest) {
        const { savedAtMs } = yield* replace(actor, {
          ...request,
          bindingRevision: status.revision,
          snapshotDigest,
        }).pipe(
          // Its message can come while the earlier sandbox is still being stopped.
          Effect.retry({
            while: ({ reason }) => reason === "recovery_gap",
            schedule: Schedule.spaced("1 second"),
            times: 60,
          }),
        );
        return { ...(savedAtMs !== undefined && { restoredAtMs: savedAtMs }) };
      }
      const lost = yield* unsaved(status);
      if (lost) {
        const { startedFrom, ...from } = lost;
        yield* bind(actor, {
          ...request,
          expectedRevision,
          source: { kind: "revision", ...from },
        });
        return { startedFrom };
      }
    }
    if (!source) return yield* failure("not_found", "workspace");
    if ("snapshotDigest" in source) {
      yield* startFromParent(actor, {
        ...request,
        expectedRevision,
        parentSnapshot: source.snapshotDigest,
      });
      return {};
    }
    yield* bind(actor, {
      ...request,
      expectedRevision,
      source: { kind: "revision", ...source },
    });
    return {};
  }, publicResult);

  const startSandbox = Effect.fn("ComputeService.startSandbox")(function* (
    input: ComputeStartInput,
  ) {
    const { threadId, source, onProgress } = input;
    const commit: ComputeSandboxStart =
      source && "commit" in source ? { commit: source.commit } : {};
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { target, start } = yield* obtain(input, commit, restore);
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
            yield* giveUp(threadId).pipe(Effect.ignore);
            return { ...here, ...filled };
          }),
        ).pipe(Effect.onError(() => endLater(threadId, target)));
      }),
    );
  });

  /** One for a thread a person moves out of `current`, connected. The caller ends it if it isn't used. */
  const makeBeside = (threadId: ThreadId, adapterId: ComputeAdapterId, current: ComputeTargetRef) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const { target } = yield* obtain(
          { threadId, onProgress: () => Effect.void, only: adapterId },
          {},
          restore,
          (made) => made.adapterId === adapterId && !sameTarget(made, current),
        );
        yield* restore(connect(threadId, target)).pipe(
          logged(threadId, "connect"),
          Effect.mapError(() => cannotStart({ reason: "no_answer" })),
          Effect.onError(() => endLater(threadId, target)),
        );
        return target;
      }),
    );

  /** Gives up what `startSandbox` made, so that the thread starts on this machine. */
  const dropSandbox = Effect.fn("ComputeService.dropSandbox")(function* (threadId: ThreadId) {
    // Bound to one that has ended, or to one it was given, it would still not run here.
    const { status } = yield* readBinding(store, threadId);
    if (status.binding)
      yield* leave(actorOf(threadId), {
        threadId,
        bindingRevision: status.revision,
        clientRequestId: operationId(),
      });
    yield* giveUp(threadId);
    yield* end(
      threadId,
      latest(threadId).pipe(
        Effect.flatMap(({ target }) => (target ? discard(threadId, target) : Effect.void)),
        Effect.ignore,
      ),
    );
  }, publicResult);

  return { startPlace, startSandbox, dropSandbox, makeBeside, endLater, giveUp };
}
