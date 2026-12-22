import {
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBudget,
  type ComputeDigest,
  type ComputeFailure,
  ComputeSandboxStart,
  type ComputeSandboxTarget,
  type ComputeStartProblem,
  type ComputeThreadStart,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { quotaUse } from "./Accounting.ts";
import type { bindings } from "./Bindings.ts";
import type { capacity } from "./Capacity.ts";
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
  taskParent,
} from "./Core.ts";
import { connectionOf, dimensions, hasEnded, providerRank } from "./Placement.ts";
import { awaitConnection, transport, type ControllerPorts } from "./Routing.ts";

const GIB = 1024 ** 3;
const WANTED = { cpuMillicores: 2000, memoryBytes: 4 * GIB, diskBytes: 20 * GIB };
/** A thread that does one task for another. */
const WANTED_FOR_TASK = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: 20 * GIB };
const LEAST = { cpuMillicores: 1000, memoryBytes: 2 * GIB, diskBytes: GIB };
const toGib = (bytes: number) => Math.round((bytes / GIB) * 10) / 10;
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
  { start: ComputeSandboxStart, detail: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    if (this.detail) return this.detail;
    const { quota } = this.start.problem ?? {};
    if (quota) {
      const { inUse, limit } = quota;
      return `There is no room for another sandbox: ${inUse.cpuMillicores / 1000} of ${limit.cpuMillicores / 1000} CPUs and ${toGib(inUse.memoryBytes)} of ${toGib(limit.memoryBytes)} GB of memory are in use.`;
    }
    return TEXT[this.start.problem?.reason ?? "other"];
  }
}

export const cannotStart = (problem: ComputeStartProblem, start: ComputeSandboxStart = {}) =>
  new ComputeStartFailure({ start: { ...start, problem } });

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
    /** Its parent's files, from `parentFiles`. */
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
  return { reason: refused(error) && code !== "not_found" ? "other" : "no_answer" };
};

/** Makes the sandbox a thread starts in, or goes on in once its earlier one has ended. */
export function starts(
  ports: ControllerPorts,
  {
    create,
    recoverCreate,
    stop,
  }: Pick<ReturnType<typeof capacity>, "create" | "recoverCreate" | "stop">,
  {
    bind,
    startFromParent,
    continueIn,
    leave,
  }: Pick<ReturnType<typeof bindings>, "bind" | "startFromParent" | "continueIn" | "leave">,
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
   * The sandbox T3 made for the thread, if it still runs, and the providers that can't say what
   * became of an earlier create. Those get no second one, since the first may have worked.
   */
  const latest = Effect.fn("ComputeStart.latest")(function* (threadId: ThreadId) {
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
        !hasEnded(made.value, made.value, now)
      )
        target = made.value;
    }
    return { target, silent };
  }, publicResult);

  /** One that can't be stopped now ends at its deadline, or is used by the next try. */
  const discard = (threadId: ThreadId, target: ComputeSandboxTarget) =>
    stop(actorOf(threadId), {
      threadId,
      target: ref(target),
      clientRequestId: operationId(),
    }).pipe(Effect.ignore);

  /** What stopped starts still have to end. The thread's next start waits for it, nobody else. */
  const endings = new Map<ThreadId, Fiber.Fiber<void>>();
  const end = Effect.fnUntraced(function* (threadId: ThreadId, ending: Effect.Effect<void>) {
    const before = endings.get(threadId);
    const all = before ? Effect.andThen(Fiber.await(before), ending) : ending;
    endings.set(threadId, yield* Effect.forkDetach(all));
  });

  const make = Effect.fn("ComputeStart.make")(function* (
    { threadId, onProgress }: ComputeStartInput,
    start: ComputeSandboxStart,
    silent: ReadonlySet<ComputeAdapterId>,
    stopped: () => boolean,
  ) {
    const found = yield* readChoices().pipe(
      publicResult,
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
    if (!found) return yield* cannotStart({ reason: "other" }, start);
    const { policy: limits } = found.budget;
    const parent = yield* taskParent(store, threadId).pipe(
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
    const wanted = parent ? WANTED_FOR_TASK : WANTED;
    let firstRefusal: ComputeStartFailure | null = null;
    for (const { adapter, rate } of found.choices) {
      if (stopped()) break;
      const { provider, name: adapterName, adapterId } = adapter;
      const here = { ...start, provider, adapterName };
      yield* onProgress("create", here);
      const no = (problem: ComputeStartProblem) => cannotStart(problem, here);
      if (silent.has(adapterId)) {
        firstRefusal ??= no({ reason: "no_answer" });
        continue;
      }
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
      const resources = { ...wanted };
      for (const key of dimensions)
        resources[key] = Math.min(wanted[key], limits.quota[key] - inUse[key]);
      if (dimensions.some((key) => resources[key] < LEAST[key]))
        return yield* no({
          reason: "no_room",
          quota: { asked: LEAST, inUse, limit: limits.quota, sandboxes },
        });
      const earlier = yield* startReceipts(threadId).pipe(
        Effect.mapError(() => no({ reason: "other" })),
      );
      const maxCostMicros = Math.ceil((rate.hourlyMicros * ttlSeconds) / 3600);
      // One that sleeps costs a moment here, where nothing is reserved yet.
      const made = yield* transport(ports, adapter.environmentId)
        .enrolled(adapter.environmentId, adapterId)
        .pipe(
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(failure("unavailable", "link")),
          }),
          Effect.andThen(
            create(actorOf(threadId), {
              threadId,
              clientRequestId: `${START}${earlier.length}`,
              adapterId,
              product: rate.product,
              resources,
              ttlSeconds,
              maxCostMicros,
            }),
          ),
          logged(threadId, "create"),
          Effect.result,
        );
      if (Result.isSuccess(made)) return { target: made.success, start: here };
      firstRefusal ??= no(createProblem(made.failure, adapter, found.budget, maxCostMicros));
    }
    return yield* firstRefusal ?? cannotStart({ reason: "other" }, start);
  });

  /** A stop doesn't wait for a create, which runs on so that its sandbox can be ended. */
  const makeOrEnd = Effect.fn("ComputeStart.makeOrEnd")(function* (
    input: ComputeStartInput,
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
        return end(
          threadId,
          Fiber.join(making).pipe(
            Effect.flatMap(({ target }) => discard(threadId, target)),
            Effect.ignore,
          ),
        );
      }),
    );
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
    if ("snapshotDigest" in source) {
      yield* startFromParent(actor, {
        ...request,
        expectedRevision: status.revision,
        parentSnapshot: source.snapshotDigest,
      });
      return {};
    }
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
    const commit: ComputeSandboxStart =
      source && "commit" in source ? { commit: source.commit } : {};
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const ending = endings.get(threadId);
        if (ending) yield* restore(Fiber.await(ending));
        endings.delete(threadId);
        const { target: running, silent } = yield* restore(latest(threadId)).pipe(
          logged(threadId, "latest"),
          Effect.mapError(() => cannotStart({ reason: "other" }, commit)),
        );
        const { target, start } = running
          ? { target: running, start: { ...commit, provider: running.provider } }
          : yield* makeOrEnd(input, commit, silent, restore);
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
        ).pipe(Effect.onError(() => end(threadId, discard(threadId, target))));
      }),
    );
  });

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
    yield* end(
      threadId,
      latest(threadId).pipe(
        Effect.flatMap(({ target }) => (target ? discard(threadId, target) : Effect.void)),
        Effect.ignore,
      ),
    );
  }, publicResult);

  return { startPlace, startSandbox, dropSandbox };
}
