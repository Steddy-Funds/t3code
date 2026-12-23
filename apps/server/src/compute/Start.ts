import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeBindingStatus,
  type ComputeBudget,
  type ComputeCreateGrant,
  type ComputeDigest,
  type ComputeExtraStart,
  type ComputeFailure,
  ComputeGrantId,
  type ComputeQuotaUse,
  type ComputeResources,
  ComputeSandboxStart,
  type ComputeSandboxTarget,
  type ComputeStartChoice,
  type ComputeStartProblem,
  type ComputeTargetRef,
  type ComputeThreadStart,
  type ComputeThreadStartInput,
  isRuntimeModeAbove,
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

import {
  allowance,
  capProblem,
  choiceOf,
  atLeast,
  linkRights,
  longest,
  mayStart,
  mostForStart,
  otherChoices,
  pickedProblem,
  priceOf,
  productSize,
  readChoices,
  sizesFor,
  wantedFor,
} from "./Allowance.ts";
import type { bindings } from "./Bindings.ts";
import type { capacity } from "./Capacity.ts";
import type { ProjectSandbox } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  operationId,
  pickedProvider,
  pickProvider,
  publicResult,
  readBinding,
  ref,
  refused,
  required,
  sameTarget,
  START,
  threadRoot,
  updateReceipt,
  written,
} from "./Core.ts";
import { withoutByUser } from "./Jobs.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { isSilentAgain } from "./Ended.ts";
import { connectionOf, dimensions, hasEnded, isGivenUp } from "./Placement.ts";
import type { reclaim } from "./Reclaim.ts";
import { awaitConnection, relinked, transport, waitOut, type ControllerPorts } from "./Routing.ts";
import { CLOSE_BROWSER } from "./sbx/SbxDriver.ts";
import { sizeOf, type sharing } from "./Sharing.ts";
import { bringMachineWork } from "./Switch.ts";
import { CopyMoved, isTaken } from "./WorkspaceAccess.ts";

const toGib = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;
export const AMOUNT = {
  cpuMillicores: (millicores: number) => millicores / 1000,
  memoryBytes: toGib,
  diskBytes: toGib,
};
export const UNIT = { cpuMillicores: "CPUs", memoryBytes: "GB of memory", diskBytes: "GB of disk" };

/** Why a thread in these modes gets no new sandbox, whatever else is in the way. */
export const modeProblem = ({
  runtimeMode,
  interactionMode,
}: Pick<ComputeThreadStartInput, "runtimeMode" | "interactionMode">): ComputeStartProblem | null =>
  isRuntimeModeAbove("auto", runtimeMode)
    ? { reason: "access_mode" }
    : interactionMode !== "default"
      ? { reason: "interaction_mode" }
      : null;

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
  time_limit: "The sandbox has reached the time limit in the settings.",
  limits_ended: "The spending limits for sandboxes have ended.",
  no_room: "There is no room for another sandbox.",
  size: "The sandbox size of this project is larger than the limits or any sandbox provider allow.",
  no_docker:
    "No sandbox provider here can give a sandbox Docker, or T3 Code on the machine that runs the sandboxes is too old for it.",
  spending_cap: "The spending limit for sandboxes is reached.",
  signed_out: "The sandbox provider is signed out.",
  no_starts: "The sandbox provider's plan allows no start right now.",
  not_running: "The sandbox provider isn't running.",
  no_answer: "The sandbox provider didn't answer.",
  host_version: "The machine that would run the sandbox needs a newer T3 Code.",
  needs_setting: "The sandbox provider needs a setting.",
  not_allowed: "That machine doesn't let this one use its sandbox providers.",
  not_lent: "That machine has no sandbox provider that may be used without asking.",
  copy: "The project couldn't be copied to the sandbox.",
  provider_off: "The provider picked for this thread's sandboxes is switched off or removed.",
  provider_asks:
    "The provider picked for this thread's sandboxes no longer creates any without asking.",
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
    const { reason = "other", adapterName, ...problem } = this.start.problem ?? {};
    if (this.start.silentAgain)
      return "The sandbox stopped answering, and the one before it failed too, less than an hour earlier. T3 makes no other one by itself: send a message or try again to get one.";
    if (reason === "no_answer" && this.start.targetName)
      return "The new sandbox didn't answer, so it was stopped. Trying again makes another one.";
    if (adapterName && reason === "provider_off")
      return `${adapterName}, the provider picked for this thread's sandboxes, is switched off or removed.`;
    if (adapterName && reason === "provider_asks")
      return `${adapterName}, the provider picked for this thread's sandboxes, no longer creates any without asking.`;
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
export function parentUnsaved({ code, reason }: ComputeFailure, paths: readonly string[] = []) {
  const more = paths.length - 5;
  const names = `${paths
    .slice(0, 5)
    .map((path) => `\`${path}\``)
    .join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  const inTheWay = names
    ? ` In the way: ${names}. What Git ignores is not needed, so add what can be made again, such as a database's folder, to \`.gitignore\`.`
    : "";
  const why =
    code === "approval_required"
      ? `The user has to approve ${names} first, because of its name or size.`
      : code === "denied" && reason === "roots"
        ? `A symbolic link there leads out of the project or to a file T3 keeps back, or a file can be read only by another user of the sandbox.${inTheWay}`
        : code === "unsupported_surface"
          ? `T3 can't save a repository inside the project, a changed submodule or an unfinished merge.${inTheWay}`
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

/** Docker downloads an image it has published since, and `sbx` doesn't say so. */
const IMAGE_DOWNLOAD_AFTER = "30 seconds";

export interface ComputeStartInput {
  readonly threadId: ThreadId;
  /** Null when it can't be read. Then only a saved snapshot can fill the sandbox. */
  readonly source:
    | {
        readonly commit: string;
        readonly branch?: string;
        /** With what the project's checkout has beside that commit, which it is on. */
        readonly uncommitted?: true;
      }
    /** Its parent's files, from `parentFiles`, or a run's, from `runSource`. */
    | { readonly snapshotDigest: ComputeDigest }
    | null;
  /** Only at this provider, as all later ones of the thread, until a person picks another. */
  readonly only?: ComputeAdapterId;
  /** The person asked for a new one, so it joins none that runs. */
  readonly fresh?: boolean;
  /** T3 starts a turn again by itself. That replaces no second silent sandbox in a row. */
  readonly byItself?: boolean;
  readonly onProgress: (
    stage: "create" | "copy",
    start: ComputeSandboxStart,
  ) => Effect.Effect<void>;
}

/**
 * The threads that work there can hold a new one up. Once nothing has moved for so long, it gets a
 * sandbox of its own. A large project may take longer than that in all.
 */
const STUCK_AFTER_MS = 5 * 60_000;

const whileMoving = Effect.fn("ComputeStart.whileMoving")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  let movedAtMs = yield* Clock.currentTimeMillis;
  const moved = Effect.map(Clock.currentTimeMillis, (now) => {
    movedAtMs = now;
  });
  const stuck = Effect.gen(function* () {
    while (true) {
      const left = movedAtMs + STUCK_AFTER_MS - (yield* Clock.currentTimeMillis);
      if (left <= 0) return yield* failure("unavailable", "channel");
      yield* Effect.sleep(left);
    }
  });
  return yield* Effect.raceFirst(Effect.provideService(effect, CopyMoved, moved), stuck);
});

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
  { provider, adapterId, linkId }: ComputeAdapter,
  budget: ComputeBudget,
  costMicros: number,
): ComputeStartProblem => {
  const { code, reason, quota, startsAgainAtMs, startsKept, extraStart } = error;
  if (quota) return { reason: "no_room", quota };
  if (provider === COMPUTE_MACHINE && code === "budget_exceeded")
    return { reason: reason === "cap" ? "spending_cap" : "limits_ended" };
  if (linkId !== null) {
    if (code === "denied" && reason === "grant") return { reason: "not_allowed" };
    if (code === "no_capacity" && reason === "provider") return { reason: "not_lent" };
  }
  const overCap = reason === "cap" ? capProblem(budget, adapterId, costMicros) : null;
  if (overCap) return overCap;
  if (code === "denied" && reason === "provider")
    return { reason: "needs_setting", command: CLOSE_BROWSER };
  if (code === "unsupported_surface" && reason === "provider") return { reason: "not_running" };
  if (code === "unsupported_surface" && reason === "protocol") return { reason: "host_version" };
  if (code === "unsupported_surface" && reason === "docker") return { reason: "no_docker" };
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

type MakeInput = Pick<ComputeStartInput, "threadId" | "onProgress" | "only"> & {
  /** Within these rights of its thread, or else what may be made without asking. */
  readonly rights?: ReadonlyArray<typeof ComputeCreateGrant.Type>;
  /** It has at least this, or none is made. */
  readonly needed?: ComputeResources;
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
  { choose, opened, arrived, staysIn }: ReturnType<typeof sharing>,
  { keepAll }: Pick<ReturnType<typeof jobFiles>, "keepAll">,
) {
  const { store, policy } = ports;
  const actorOf = (threadId: ThreadId) => ({ kind: "thread", threadId }) as const;

  const startPlace = Effect.fn("ComputeService.startPlace")(function* (
    project: ProjectSandbox = { size: "standard", docker: false },
    ownOnly = false,
  ) {
    const wanted = sizesFor(project);
    const found = yield* readChoices(ports, wanted, undefined, ownOnly);
    const now = yield* Clock.currentTimeMillis;
    if (!found || now < found.budget.policy.startsAtMs) return null;
    const { startInSandbox, endsAtMs } = found.budget.policy;
    const lent = found.choices.some(({ adapter }) => adapter.provider === COMPUTE_MACHINE);
    const problem: ComputeStartProblem | null =
      now >= endsAtMs && !lent
        ? { reason: "limits_ended", limitsEndAtMs: endsAtMs }
        : found.choices.length
          ? null
          : { reason: "emptying" };
    const choices: ComputeStartChoice[] = [];
    for (const choice of found.choices) {
      const { adapter, steps } = choice;
      const maxStartMicros = mostForStart(found.budget, adapter.adapterId);
      const allowed = yield* allowance(store, wanted, found.budget, choice);
      if ("plan" in allowed) {
        choices.push(choiceOf({ adapter, plan: allowed.plan, maxStartMicros }));
        continue;
      }
      // What is in the way now can be gone when the thread starts.
      const last = steps.at(-1);
      const plan = last && longest(found.budget, last.rate, now);
      if (!plan || plan.ttlSeconds <= 0) continue;
      const resources = productSize(adapter.provider, last.rate.product) ?? last.size;
      choices.push(choiceOf({ adapter, plan: { ...plan, resources }, maxStartMicros }));
    }
    const place: ComputeThreadStart = {
      default: startInSandbox === false ? "machine" : "sandbox",
      ...(problem && { problem }),
      ...(choices.length && { choices }),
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
    usable: (
      target: ComputeSandboxTarget,
      size: ComputeResources,
    ) => Effect.Effect<boolean, ComputeFailure | ComputeStoreError> = () => Effect.succeed(true),
  ) {
    const silent = new Set<ComputeAdapterId>();
    let target: ComputeSandboxTarget | null = null;
    for (const receipt of yield* startReceipts(threadId)) {
      const now = yield* Clock.currentTimeMillis;
      const { state, quote, adapterId, operationId } = receipt;
      if (state === "failed" || (!receipt.target && (quote?.validUntilMs ?? 0) <= now)) continue;
      const made = yield* recoverCreate(operationId).pipe(Effect.option);
      const right = (yield* store.grants.get(ComputeGrantId.make(operationId)))?.value.scope;
      const roots = right?.kind === "sandbox" ? right.roots : [threadRoot(threadId)];
      if (Option.isNone(made)) {
        if (!receipt.target && adapterId) silent.add(adapterId);
      } else if (
        made.value &&
        made.value.status !== "stopping" &&
        !hasEnded(made.value, made.value, now) &&
        !(yield* isTaken(store, threadId, made.value, roots)) &&
        (!quote || (yield* usable(made.value, sizeOf(made.value, quote.resources))))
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

  const wants = Effect.fn("ComputeStart.wants")(function* (
    threadId: ThreadId,
    { rights, needed }: Pick<MakeInput, "rights" | "needed"> = {},
  ) {
    const wanted = atLeast(yield* wantedFor(ports, threadId), needed);
    return {
      ...wanted,
      found: yield* readChoices(ports, wanted, rights ?? (yield* linkRights(ports, threadId))),
    };
  }, publicResult);

  const make = Effect.fn("ComputeStart.make")(function* (
    { threadId, onProgress, only, rights, needed }: MakeInput,
    start: ComputeSandboxStart,
    silent: ReadonlySet<ComputeAdapterId>,
    stopped: () => boolean,
  ) {
    const { found, ...wanted } = yield* wants(threadId, {
      ...(rights && { rights }),
      ...(needed && { needed }),
    }).pipe(Effect.mapError(() => cannotStart({ reason: "other" }, start)));
    const choices = found?.choices.filter(({ adapter }) => !only || adapter.adapterId === only);
    if (!found || !choices?.length) {
      const problem: ComputeStartProblem = only
        ? yield* pickedProblem(store, only).pipe(
            Effect.orElseSucceed((): ComputeStartProblem => ({ reason: "other" })),
          )
        : { reason: found ? "emptying" : "other" };
      const there =
        only && (yield* store.adapters.get(only).pipe(Effect.orElseSucceed(() => null)));
      return yield* cannotStart(problem, {
        ...start,
        ...(there && { provider: there.value.provider, adapterName: there.value.name }),
      });
    }
    let firstRefusal: ComputeStartFailure | null = null;
    const full: { readonly quota: ComputeQuotaUse; readonly adapter: ComputeAdapter }[] = [];
    /** Those without an included start whose next one may be paid for. */
    const payable = new Set<ComputeAdapterId>();
    const tryAll = Effect.fnUntraced(function* (paying: boolean) {
      for (const choice of choices) {
        if (stopped()) return null;
        const { adapter } = choice;
        const { provider, name: adapterName, adapterId } = adapter;
        if (paying && !payable.has(adapterId)) continue;
        const here = { ...start, provider, adapterName };
        yield* onProgress("create", here);
        const no = (problem: ComputeStartProblem) => cannotStart(problem, here);
        if (silent.has(adapterId)) {
          firstRefusal ??= no({ reason: "no_answer" });
          continue;
        }
        const allowed = yield* allowance(store, wanted, found.budget, choice).pipe(
          Effect.mapError(() => no({ reason: "other" })),
        );
        if ("problem" in allowed) {
          const { quota } = allowed.problem;
          if (quota) full.push({ quota, adapter });
          firstRefusal ??= no(allowed.problem);
          continue;
        }
        const { rate, plan } = allowed;
        const maxStartMicros = paying ? mostForStart(found.budget, adapterId) : undefined;
        const earlier = yield* startReceipts(threadId).pipe(
          Effect.mapError(() => no({ reason: "other" })),
        );
        // One that sleeps costs a moment here, where nothing is reserved yet.
        const made = yield* relinked(ports, adapter).pipe(
          Effect.andThen(
            transport(ports, adapter.environmentId).enrolled(adapter.environmentId, adapterId),
          ),
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () => Effect.fail(failure("unavailable", "link")),
          }),
          Effect.filterOrFail(
            () => !stopped(),
            () => failure("busy", "provider"),
          ),
          Effect.andThen(
            create(
              actorOf(threadId),
              {
                threadId,
                clientRequestId: `${START}${earlier.length}`,
                adapterId,
                product: rate.product,
                ...(wanted.docker && { docker: true }),
                ...plan,
                ...(maxStartMicros !== undefined && { maxStartMicros }),
              },
              { asAsked: needed !== undefined },
            ).pipe(
              Effect.raceFirst(
                onProgress("create", { ...here, downloadsImage: true }).pipe(
                  Effect.delay(IMAGE_DOWNLOAD_AFTER),
                  Effect.when(Effect.succeed(provider === "sbx")),
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
          ),
          logged(threadId, "create"),
          Effect.result,
        );
        if (Result.isSuccess(made)) return { target: made.success, start: here };
        // TODO(#169): out of starts, join a running sandbox that gets tighter, before the next provider.
        // No room is made for the full size where a smaller one does as well.
        const { quota } = made.failure;
        const { cpuMillicores } = plan.resources;
        if (quota && !choice.steps.some(({ size }) => size.cpuMillicores < cpuMillicores))
          full.push({ quota, adapter });
        if (priceOf(made.failure) !== undefined) payable.add(adapterId);
        firstRefusal ??= no(createProblem(made.failure, adapter, found.budget, plan.maxCostMicros));
      }
      return null;
    });
    const made = yield* tryAll(false);
    if (made) return made;
    // No thread loses its sandbox for a start that is known to be refused.
    const possible = yield* Effect.findFirst(full, ({ adapter }) =>
      mayStart(ports, threadId, adapter),
    );
    if (
      Option.isSome(possible) &&
      !stopped() &&
      (yield* makeRoom(threadId, possible.value.quota, possible.value.adapter))
    ) {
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

  /** The last sandbox T3 made for the thread, once what an earlier start left has ended. */
  const earlier = Effect.fn("ComputeStart.earlier")(function* (
    threadId: ThreadId,
    start: ComputeSandboxStart,
    usable?: (target: ComputeSandboxTarget) => boolean,
    needed?: ComputeResources,
  ) {
    const ending = endings.get(threadId);
    if (ending) yield* Fiber.await(ending);
    endings.delete(threadId);
    const find = Effect.gen(function* () {
      const { least, docker } = yield* wants(threadId, needed && { needed });
      const { binding } = (yield* readBinding(store, threadId)).status;
      const isUsable = Effect.fnUntraced(function* (
        made: ComputeSandboxTarget,
        has: ComputeResources,
      ) {
        if (usable && !usable(made)) return false;
        if (binding && sameTarget(binding.target, made)) return true;
        // Made for an earlier start or move, so its project may have asked for something else then.
        if ((made.docker === true) !== docker) return false;
        if (
          least &&
          (has.cpuMillicores < least.cpuMillicores || has.memoryBytes < least.memoryBytes)
        )
          return false;
        // The thread's own files would take the place of what its jobs do or left there.
        const jobs = yield* withoutByUser(store, yield* store.jobs.forThread(threadId));
        if (jobs.some(({ value }) => sameTarget(value.target, made))) return false;
        return !(yield* keepAll(ref(made))).includes(threadId);
      });
      return yield* latest(threadId, isUsable);
    });
    return yield* find.pipe(
      publicResult,
      logged(threadId, "latest"),
      Effect.mapError(() => cannotStart({ reason: "other" }, start)),
    );
  });

  const connect = Effect.fn("ComputeStart.connect")(function* (
    threadId: ThreadId,
    target: ComputeTargetRef,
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
    const left = status.onMachine?.snapshotDigest;
    if (left) {
      yield* startFromParent(actor, {
        ...request,
        expectedRevision,
        parentSnapshot: left,
        own: true,
      });
      return {};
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
    const { uncommitted, ...revision } = source;
    yield* bind(actor, {
      ...request,
      expectedRevision,
      source: { kind: "revision", ...revision },
      ...(uncommitted && { uncommitted }),
    });
    return {};
  }, publicResult);

  /** Where the thread already works, while that runs. A start can end after it was bound. */
  const worksIn = Effect.fn("ComputeStart.worksIn")(function* (threadId: ThreadId) {
    const { binding } = (yield* readBinding(store, threadId)).status;
    const target =
      binding?.state === "bound" && (yield* store.targets.get(binding.target.targetId));
    return target &&
      connectionOf(target.value, binding.target, yield* Clock.currentTimeMillis) !== "stopped"
      ? target.value
      : null;
  }, publicResult);

  /** Whether the thread's sandbox doesn't answer, or not yet, and would be the second in a row. */
  const silentAgain = Effect.fn("ComputeStart.silentAgain")(function* (threadId: ThreadId) {
    const { status } = yield* readBinding(store, threadId);
    const bound = status.binding?.target;
    const target = bound && (yield* store.targets.get(bound.targetId))?.value;
    const now = yield* Clock.currentTimeMillis;
    return (
      bound !== undefined &&
      target !== undefined &&
      (isGivenUp(target, now) || connectionOf(target, bound, now) !== "stopped") &&
      isSilentAgain(status.continued, target, now)
    );
  }, publicResult);

  const enter = Effect.fn("ComputeStart.enter")(function* (
    input: ComputeStartInput,
    target: ComputeSandboxTarget,
    start: ComputeSandboxStart,
    connected: Effect.Effect<void> = Effect.void,
  ) {
    const { threadId, onProgress } = input;
    const here: ComputeSandboxStart = { ...start, targetName: target.name };
    const { status } = yield* readBinding(store, threadId).pipe(
      Effect.mapError(() => cannotStart({ reason: "other" }, here)),
    );
    yield* onProgress("create", here);
    yield* connect(threadId, target).pipe(
      logged(threadId, "connect"),
      Effect.mapError(() => cannotStart({ reason: "no_answer" }, here)),
    );
    yield* connected;
    yield* onProgress("copy", here);
    const filled = yield* fill(input, target).pipe(
      logged(threadId, "copy"),
      Effect.mapError(({ reason }) =>
        cannotStart({ reason: reason === "channel" ? "no_answer" : "copy" }, here),
      ),
    );
    yield* giveUp(threadId).pipe(Effect.ignore);
    const left = (yield* readBinding(store, threadId).pipe(Effect.option)).pipe(
      Option.flatMapNullishOr((now) => now.status.continued?.silent),
      Option.getOrNull,
    );
    if (status.onMachine)
      yield* bringMachineWork(ports, threadId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Work on the machine was not read", { threadId, error }),
        ),
      );
    return {
      ...here,
      ...filled,
      ...(left && { silent: true as const, stillRuns: left.jobs.length }),
    };
  });

  /** Null where the thread has to make one. Others work in one it can't start in, so that stays. */
  const join = Effect.fn("ComputeStart.join")(function* (
    input: ComputeStartInput,
    start: ComputeSandboxStart,
    only: ComputeAdapterId | undefined,
  ) {
    const { threadId } = input;
    const failed: ComputeTargetRef[] = [];
    while (true) {
      const chosen = yield* choose(threadId, only, failed).pipe(
        logged(threadId, "choose"),
        Effect.orElseSucceed(() => null),
      );
      if (!chosen) return null;
      const joined = yield* store.targets.get(chosen.targetId).pipe(
        Effect.flatMap((row) => required(row)),
        Effect.flatMap(({ value: target }) =>
          enter(input, target, { ...start, provider: target.provider }),
        ),
        whileMoving,
        Effect.catch(() => Effect.as(arrived(threadId), null)),
      );
      if (joined) return joined;
      failed.push(chosen);
    }
  });

  const startSandbox = Effect.fn("ComputeService.startSandbox")(
    function* (input: ComputeStartInput) {
      const { threadId, source, onProgress } = input;
      const only = yield* store
        .transaction(
          Effect.gen(function* () {
            // A person may have picked another one after the first start failed.
            const picked = yield* pickedProvider(store, threadId);
            if (!picked && input.only) yield* pickProvider(store, threadId, input.only);
            return picked ?? input.only;
          }),
        )
        .pipe(Effect.mapError(() => cannotStart({ reason: "other" })));
      const commit: ComputeSandboxStart =
        source && "commit" in source ? { commit: source.commit } : {};
      const other = () => cannotStart({ reason: "other" }, commit);
      const there = worksIn(threadId).pipe(
        Effect.map(
          (at): ComputeSandboxStart | null =>
            at && { ...commit, provider: at.provider, targetName: at.name },
        ),
        Effect.mapError(other),
      );
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const second =
            input.byItself === true &&
            (yield* restore(silentAgain(threadId).pipe(Effect.mapError(other))));
          const waiting: ComputeSandboxStart = {
            ...commit,
            silent: true,
            ...(second && { silentAgain: true }),
          };
          const isKnown = yield* restore(
            waitOut(store, threadId, onProgress("create", waiting)).pipe(Effect.mapError(other)),
          );
          if (!isKnown) return yield* cannotStart({ reason: "no_answer" }, waiting);
          const before = yield* restore(
            earlier(threadId, commit, (made) => !only || made.adapterId === only),
          );
          const current = yield* there;
          if (current) return current;
          if (second && !before.target) return yield* cannotStart({ reason: "no_answer" }, waiting);
          if (!before.target && !input.fresh) {
            const joined = yield* restore(join(input, commit, only));
            if (joined) return joined;
            // One that was given up can answer again. The thread never left it.
            const back = yield* there;
            if (back) return back;
          }
          const { target, start } = before.target
            ? { target: before.target, start: { ...commit, provider: before.target.provider } }
            : yield* makeOrEnd(
                { threadId, onProgress, ...(only && { only }) },
                commit,
                before.silent,
                restore,
              );
          return yield* restore(enter(input, target, start, opened(threadId, target))).pipe(
            Effect.onError(() => endLater(threadId, target)),
            Effect.catch((error) =>
              there.pipe(
                Effect.filterOrFail(
                  (back) => back !== null,
                  () => error,
                ),
              ),
            ),
          );
        }),
      ).pipe(
        Effect.catchTags({
          ComputeStartFailure: Effect.fn("ComputeStart.offerOthers")(function* (error) {
            // Elsewhere its files would be just as impossible to copy.
            if (!only || error.start.problem?.reason === "copy") return yield* error;
            const others = yield* otherChoices(ports, threadId, only).pipe(
              Effect.orElseSucceed(() => []),
            );
            return yield* others.length
              ? new ComputeStartFailure({
                  ...error,
                  start: { ...error.start, otherChoices: others },
                })
              : error;
          }),
        }),
      );
    },
    (effect, { threadId }) => Effect.ensuring(effect, arrived(threadId)),
  );

  /** One for a thread a person moves out of `current`, connected. The caller ends it if it isn't used. */
  const makeBeside = (threadId: ThreadId, adapterId: ComputeAdapterId, current: ComputeTargetRef) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const before = yield* restore(
          earlier(
            threadId,
            {},
            (made) => made.adapterId === adapterId && !sameTarget(made, current),
          ),
        );
        const input = { threadId, onProgress: () => Effect.void, only: adapterId };
        const target =
          before.target ?? (yield* makeOrEnd(input, {}, before.silent, restore)).target;
        yield* restore(connect(threadId, target)).pipe(
          logged(threadId, "connect"),
          Effect.mapError(() => cannotStart({ reason: "no_answer" })),
          Effect.onError(() => endLater(threadId, target)),
        );
        return target;
      }),
    );

  /**
   * A second one for a thread that goes on in the first of `besides`: its own that is free, the one
   * with the most room, or a new one. Call `arrived` in the end, whatever became of it.
   */
  const addSandbox = Effect.fn("ComputeStart.addSandbox")(function* (
    threadId: ThreadId,
    besides: ReadonlyArray<ComputeTargetRef>,
    rights: ReadonlyArray<typeof ComputeCreateGrant.Type>,
    needed: ComputeResources,
  ) {
    const only =
      (yield* pickedProvider(store, threadId).pipe(
        Effect.mapError(() => cannotStart({ reason: "other" })),
      )) ?? undefined;
    const isOther = (made: ComputeSandboxTarget) =>
      (!only || made.adapterId === only) && !besides.some((one) => sameTarget(one, made));
    const reach = (target: ComputeTargetRef) =>
      connect(threadId, target).pipe(
        logged(threadId, "connect"),
        Effect.mapError(() => cannotStart({ reason: "no_answer" })),
      );
    const joined = Effect.gen(function* () {
      const failed: ComputeTargetRef[] = [];
      while (true) {
        const chosen = yield* choose(threadId, only, failed, { besides, needed }).pipe(
          logged(threadId, "choose"),
          Effect.orElseSucceed(() => null),
        );
        if (!chosen) return null;
        const answers = yield* reach(chosen).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.as(arrived(threadId), false)),
        );
        if (answers) return chosen;
        failed.push(chosen);
      }
    });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const before = yield* restore(earlier(threadId, {}, isOther, needed));
        // Others can have filled the one it made since then, or it ends soon.
        const own =
          before.target &&
          (yield* staysIn(threadId, before.target, needed).pipe(Effect.orElseSucceed(() => true)))
            ? before.target
            : null;
        const found = own ? null : yield* restore(joined);
        if (found) return found;
        const input = {
          threadId,
          onProgress: () => Effect.void,
          rights,
          needed,
          ...(only && { only }),
        };
        const target = own ?? (yield* makeOrEnd(input, {}, before.silent, restore)).target;
        yield* restore(reach(target)).pipe(Effect.onError(() => endLater(threadId, target)));
        yield* opened(threadId, target);
        return ref(target);
      }),
    );
  });

  /** Gives up what `startSandbox` made, so that the thread starts on this machine. */
  const dropSandbox = Effect.fn("ComputeService.dropSandbox")(function* (threadId: ThreadId) {
    // Bound to one that has ended, or to one it was given, it would still not run here.
    const { row, status } = yield* readBinding(store, threadId);
    const { switching, ...rest } = status;
    if (row && !status.binding && switching)
      yield* written(yield* store.bindings.replace(rest, row.version));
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

  return {
    startPlace,
    startSandbox,
    dropSandbox,
    makeBeside,
    addSandbox,
    connect,
    endLater,
    giveUp,
  };
}
