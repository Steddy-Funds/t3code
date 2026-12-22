import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureResult,
  ComputeFailure,
  ComputeMove,
  ComputeMoveInput,
  ComputeSandboxTarget,
  ComputeSnapshotSummary,
  ComputeStartProblem,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import { newPlace, noStartForMove, readChoices } from "./Allowance.ts";
import type { bindings } from "./Bindings.ts";
import type { capacity } from "./Capacity.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  openThread,
  operationId,
  pickedProvider,
  pickProvider,
  publicResult,
  readBinding,
  ref,
  publicStatus,
  sameTarget,
  sandboxScope,
  written,
} from "./Core.ts";
import type { jobs } from "./Jobs.ts";
import { MOVE_AGAIN_AFTER } from "./Limits.ts";
import { getsMoreTime, refusalKey, type Refusals } from "./Extension.ts";
import { isQuiet, ownJobs, startOf } from "./Reclaim.ts";
import { endOf, isHeld, noticesDue, readRelocation } from "./Relocate.ts";
import { awaitConnection, type ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";
import type { sharing } from "./Sharing.ts";
import { cannotStart, whileMoving, type ComputeStartFailure, type starts } from "./Start.ts";
import { wasShown } from "./workspace/Manifest.ts";
import { checkBound, isGone, isTaken } from "./WorkspaceAccess.ts";

type Unsaved = NonNullable<ComputeMove["unsaved"]>;
type Failed = Pick<ComputeMove, "withheld"> & {
  readonly problem: ComputeStartProblem;
  readonly unsaved?: Unsaved;
};

const notSaved = (
  unsaved?: Unsaved,
  changing = false,
): { readonly failed: Failed; readonly changing: boolean } => ({
  failed: { problem: { reason: "copy" }, ...(unsaved && { unsaved }) },
  changing,
});

/** Files made there that no save takes. Nobody was asked about them, so T3 leaves none behind by itself. */
const withheldIn = ({ behind, withheldCount }: ComputeSnapshotSummary): Failed | null => {
  // An older worker doesn't say whether they were made there.
  if (behind ? !behind.withheld.count : !withheldCount) return null;
  return { problem: { reason: "copy" }, withheld: behind?.withheld.names ?? [] };
};

/** Whether files keep the thread there. That is known before anything is made or copied. */
const isHeldByFiles = ({ unsaved, withheld }: Pick<Failed, "unsaved" | "withheld">) =>
  unsaved !== undefined || withheld !== undefined;

/** Whether a person can do something about a move of T3's own that failed. Another one is no news. */
const isNews = (failed: Failed) =>
  isHeldByFiles(failed) || !["copy", "no_answer", "other"].includes(failed.problem.reason);

const problemOf = (error: ComputeStartFailure | ComputeFailure | ComputeStoreError): Failed => {
  if (error._tag === "ComputeStartFailure")
    return { problem: error.start.problem ?? { reason: "other" } };
  if (error._tag === "ComputeFailure" && error.code === "snapshot_mismatch")
    return { problem: { reason: "copy" } };
  const silent = error._tag === "ComputeFailure" && error.code === "unavailable";
  return { problem: { reason: silent ? "no_answer" : "other" } };
};

/** Without its move, and with the pick the thread had before that one. */
const takenBack = ({ move, ...status }: ComputeBindingStatus): ComputeBindingStatus => {
  // A pick made since then stays, and T3 picks none by itself.
  if (move?.why || move?.to.kind !== "new" || status.pickedAdapterId !== move.to.adapterId)
    return status;
  const { pickedAdapterId: _, ...rest } = status;
  return { ...rest, ...(move.pickedBefore && { pickedAdapterId: move.pickedBefore }) };
};

/**
 * Moves a thread to another sandbox while its own still runs. The new one is made and the files are
 * saved before anything ends. The thread changes over only if nothing happened since the snapshot,
 * so nothing is lost but the files a person was shown and gave up.
 */
export function moves(
  ports: ControllerPorts,
  { makeBeside, endLater, giveUp }: ReturnType<typeof starts>,
  { moveTo }: Pick<ReturnType<typeof bindings>, "moveTo">,
  { stop }: Pick<ReturnType<typeof capacity>, "stop">,
  { endJobs }: Pick<ReturnType<typeof jobs>, "endJobs">,
  capture: ComputeService["Service"]["capture"],
  emptyLater: (left: ComputeBinding) => Effect.Effect<void>,
  { choose, opened, arrived }: Pick<ReturnType<typeof sharing>, "choose" | "opened" | "arrived">,
  refusals: Refusals,
) {
  const { store, policy } = ports;
  const running = new Map<ThreadId, Fiber.Fiber<void>>();
  /** When a move of T3's own last failed, unless for the thread's files, and out of which sandbox. */
  const failures = new Map<ThreadId, { readonly from: string; readonly atMs: number }>();
  /** How many notices of its sandbox's end a thread's agent has had. */
  const noticed = new Map<ThreadId, { readonly of: string; readonly count: number }>();

  const settled = Effect.fn("ComputeService.settled")(function* (threadId: ThreadId) {
    const changing = Effect.gen(function* () {
      const { binding } = (yield* readBinding(store, threadId)).status;
      // A subagent in the same files waits as well.
      return (
        binding !== null &&
        (yield* store.bindings.forTarget(binding.target.targetId)).some(
          ({ value }) =>
            value.binding?.state === "replacing" &&
            value.binding.workspaceId === binding.workspaceId,
        )
      );
    });
    yield* changing.pipe(
      Effect.repeat({ while: (still) => still, schedule: Schedule.spaced("250 millis") }),
    );
  }, publicResult);

  /** The move and where the thread is, or null once it was taken back or the thread left. */
  const current = Effect.fn("ComputeMoves.current")(function* (threadId: ThreadId, id: string) {
    const { row, status } = yield* readBinding(store, threadId);
    const { binding, move } = status;
    return row && binding?.state === "bound" && move?.clientRequestId === id && !move.problem
      ? { row, status, binding, move }
      : null;
  });

  const update = (threadId: ThreadId, id: string, patch: Partial<ComputeMove> | null) =>
    store.transaction(
      Effect.gen(function* () {
        const found = yield* current(threadId, id);
        if (!found) return;
        const { move: _, ...rest } = found.status;
        yield* written(
          yield* store.bindings.replace(
            patch ? { ...rest, move: { ...found.move, ...patch } } : rest,
            found.row.version,
          ),
        );
      }),
    );

  /** After a restart of the server or a dropped line, T3 connects again first. */
  const reach = Effect.fn("ComputeMoves.reach")(function* (
    actor: ComputeActor,
    threadId: ThreadId,
    target: ComputeTargetRef,
  ) {
    yield* awaitConnection(ports, yield* policy.resolve(actor, threadId), target);
  });

  const save = Effect.fn("ComputeMoves.save")(function* (
    actor: ComputeActor,
    { threadId, revision: bindingRevision, target }: ComputeBinding,
    { withoutFiles, why }: ComputeMove,
  ) {
    yield* reach(actor, threadId, target);
    const clientRequestId = operationId();
    const saved = yield* Effect.result(
      capture(actor, { threadId, bindingRevision, clientRequestId }),
    );
    if (Result.isFailure(saved)) {
      const { code } = saved.failure;
      if (code === "unavailable") return yield* saved.failure;
      return notSaved(code === "approval_required" ? "approval" : undefined, code === "busy");
    }
    const result: ComputeCaptureResult = saved.success;
    if (result.kind !== "captured") return notSaved("approval");
    const { refsLeft, leftOut } = result.snapshot;
    if (refsLeft) return notSaved("refs");
    if (leftOut && !wasShown(leftOut, withoutFiles)) return notSaved("approval");
    const withheld = why ? withheldIn(result.snapshot) : null;
    if (withheld) return { failed: withheld, changing: false };
    return { snapshotDigest: result.snapshot.digest };
  });

  /** Moves the thread once its turn is over. Answers why it could not. */
  const attempt = Effect.fn("ComputeMoves.attempt")(function* (
    threadId: ThreadId,
    id: string,
    made: (target: ComputeSandboxTarget) => void,
  ) {
    const actor = { kind: "t3", threadId } as const;
    let hasNew = false;
    while (true) {
      const found = yield* current(threadId, id);
      if (!found) return null;
      yield* openThread(store, threadId);
      const { binding, move } = found;
      // The thread's next message goes on in a new one by itself.
      if (yield* isGone(store, binding)) {
        yield* update(threadId, id, null);
        return null;
      }
      const { why } = move;
      const isBusy = why
        ? isHeld(ports, binding)
        : Effect.map(isQuiet(ports, binding), (quiet) => !quiet);
      if (yield* isBusy) {
        // The turn that waits for it runs here instead.
        if (why) {
          yield* update(threadId, id, null);
          return null;
        }
        if (move.stage !== "waiting") yield* update(threadId, id, { stage: "waiting" });
        yield* Effect.sleep("1 second");
        continue;
      }
      // What can't be saved is known before a sandbox is made or a command ends.
      const first = yield* save(actor, binding, move);
      // A command that keeps writing ends before the last save.
      if ("failed" in first && !first.changing) return first;
      const { to } = move;
      const starts = why && to.kind === "new" && !hasNew;
      const none = starts && (yield* noStartForMove(ports, to.adapterId));
      if (none) return yield* cannotStart({ reason: "no_starts", ...none });
      if (to.kind === "new") yield* update(threadId, id, { stage: "creating" });
      const target =
        to.kind === "sandbox"
          ? to.target
          : yield* makeBeside(threadId, to.adapterId, binding.target).pipe(
              Effect.tap((target) =>
                Effect.sync(() => {
                  hasNew = true;
                  made(target);
                }),
              ),
              Effect.tap((target) => (why ? opened(threadId, target) : Effect.void)),
              Effect.map(ref),
            );
      yield* reach(actor, threadId, target);
      if (!(yield* current(threadId, id))) return null;
      if (yield* isBusy) continue;
      yield* update(threadId, id, { stage: "copying" });
      yield* endJobs(yield* ownJobs(store, binding));
      const quietSinceMs = yield* Clock.currentTimeMillis;
      const last = yield* save(actor, binding, move);
      if ("failed" in last) return last;
      const moving = moveTo(actor, {
        threadId,
        clientRequestId: operationId(),
        bindingRevision: binding.revision,
        target,
        quietSinceMs,
        turnWaits: why !== undefined,
        ...last,
      });
      const moved = yield* (why ? whileMoving(moving) : moving).pipe(
        Effect.as(true),
        // Someone went on or saved in the old one meanwhile. That comes along on the next try.
        Effect.catchIf(
          ({ code, reason }) => code === "busy" && reason === "workspace",
          () => Effect.succeed(false),
        ),
      );
      if (moved) return { left: { ...binding, ...last } };
      yield* Effect.sleep("1 second");
    }
  });

  /** Another thread there may have work that is not saved. Then it ends once nobody needs it. */
  const stopOld = Effect.fn("ComputeMoves.stopOld")(function* (
    threadId: ThreadId,
    left: ComputeBinding,
  ) {
    const { target, workspaceId } = left;
    const others = yield* store.bindings.forTarget(target.targetId);
    if (others.some(({ value }) => value.binding?.workspaceId !== workspaceId))
      return yield* emptyLater(left);
    yield* stop(
      { kind: "t3", threadId },
      { threadId, target: ref(target), clientRequestId: operationId() },
    );
  });

  /** One that T3 asked for joins a sandbox that runs, or the one another thread is making. */
  const joinFirst = Effect.fn("ComputeMoves.joinFirst")(function* (threadId: ThreadId, id: string) {
    const found = yield* current(threadId, id);
    if (!found?.move.why || found.move.to.kind !== "new") return;
    const target = yield* choose(threadId, found.status.pickedAdapterId, [
      found.binding.target,
    ]).pipe(Effect.orElseSucceed(() => null));
    if (target) yield* update(threadId, id, { to: { kind: "sandbox", target } });
  });

  const perform = Effect.fn("ComputeMoves.perform")(function* (threadId: ThreadId, id: string) {
    let made: ComputeSandboxTarget | null = null;
    let used = false;
    yield* Effect.gen(function* () {
      yield* joinFirst(threadId, id);
      const result = yield* attempt(threadId, id, (target) => {
        made = target;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not move a thread to another sandbox", { threadId, error }).pipe(
            Effect.as({ failed: problemOf(error) }),
          ),
        ),
      );
      if (!result) return;
      if ("failed" in result) {
        const { failed } = result;
        const found = yield* current(threadId, id);
        if (!found?.move.why) return yield* update(threadId, id, failed);
        const { binding, move } = found;
        const atMs = yield* Clock.currentTimeMillis;
        if (!isHeldByFiles(failed))
          failures.set(threadId, { from: refusalKey(binding.target), atMs });
        return yield* update(threadId, id, move.why === "ends" && isNews(failed) ? failed : null);
      }
      used = true;
      yield* giveUp(threadId).pipe(Effect.ignore);
      yield* stopOld(threadId, result.left).pipe(
        Effect.catch((error) =>
          Effect.logInfo("The sandbox a thread moved out of was not stopped", { threadId, error }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => (made && !used ? endLater(threadId, made) : Effect.void)),
      ),
      Effect.catch((error) => Effect.logWarning("A move has stopped", { threadId, error })),
      Effect.ensuring(Effect.suspend(() => afterwards(threadId, id))),
    );
  });

  const begin = Effect.fnUntraced(function* (
    threadId: ThreadId,
    id: string,
  ): Effect.fn.Return<void> {
    if (!running.has(threadId))
      running.set(threadId, yield* perform(threadId, id).pipe(Effect.forkDetach));
  });

  /** Another move can be asked for while this one still stops the old sandbox. */
  const afterwards = Effect.fnUntraced(
    function* (threadId: ThreadId, id: string) {
      running.delete(threadId);
      const { move } = (yield* readBinding(store, threadId)).status;
      if (move && !move.problem && move.clientRequestId !== id)
        yield* begin(threadId, move.clientRequestId);
    },
    Effect.catch((error) => Effect.logWarning("The next move has not begun", { error })),
  );

  const move = Effect.fn("ComputeService.move")(function* (
    actor: ComputeActor,
    { threadId, bindingRevision, clientRequestId, to, stays, withoutFiles }: ComputeMoveInput,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const known =
      !to ||
      to.kind === "sandbox" ||
      (yield* readChoices(ports))?.choices.some(
        ({ adapter }) => adapter.adapterId === to.adapterId,
      );
    if (to?.kind === "new" && actor.kind === "client") {
      const picked = yield* store.transaction(
        Effect.gen(function* () {
          const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
          // The next one is made there. A thread that never had one stays on its machine.
          if (
            binding ? !(yield* isGone(store, binding)) : !(yield* pickedProvider(store, threadId))
          )
            return null;
          if (!known) return yield* failure("denied", "grant");
          return yield* pickProvider(store, threadId, to.adapterId, bindingRevision);
        }),
      );
      if (picked) return publicStatus(picked);
    }
    if (!to) {
      const { status, taken } = yield* store.transaction(
        Effect.gen(function* () {
          const { row, status } = yield* readBinding(store, threadId, bindingRevision);
          // A person who takes back a move of T3's own keeps the thread here.
          const ownPending = status.move?.why !== undefined && !status.move.problem;
          const keeps = stays ?? (ownPending || status.stays === true);
          const takes = status.move !== undefined && stays !== false;
          if (!row || !status.binding || (!takes && keeps === (status.stays === true)))
            return { status, taken: false };
          if (status.binding.state === "replacing") return yield* failure("busy", "workspace");
          const { stays: _, ...rest } = takes ? takenBack(status) : status;
          const next = { ...rest, ...(keeps && { stays: true }) };
          yield* written(yield* store.bindings.replace(next, row.version));
          return { status: next, taken: takes };
        }),
      );
      const fiber = taken && running.get(threadId);
      if (fiber) yield* Fiber.interrupt(fiber);
      return publicStatus(status);
    }
    const requestedAtMs = yield* Clock.currentTimeMillis;
    const status = yield* store.transaction(
      Effect.gen(function* () {
        yield* openThread(store, threadId);
        const binding = yield* checkBound(ports, authority, bindingRevision);
        if (
          !known ||
          !sandboxScope(authority, binding.target, "replace") ||
          (to.kind === "sandbox" && !sandboxScope(authority, to.target, "bind"))
        )
          return yield* failure("denied", "grant");
        if (to.kind === "sandbox" && sameTarget(to.target, binding.target))
          return yield* failure("invalid_request", "workspace");
        const there = to.kind === "sandbox" && sandboxScope(authority, to.target, "bind");
        if (there && (yield* isTaken(store, threadId, there.target, there.roots)))
          return yield* failure("busy", "roots");
        const { row, status } = yield* readBinding(store, threadId);
        if (!row || status.move?.clientRequestId === clientRequestId) return status;
        if (
          (status.move && !status.move.problem) ||
          (status.switching && !status.switching.problem)
        )
          return yield* failure("busy", "workspace");
        const pickedBefore = to.kind === "new" && takenBack(status).pickedAdapterId;
        const next: ComputeBindingStatus = {
          ...status,
          // Kept even if the old sandbox ends before the new one is made.
          ...(to.kind === "new" && { pickedAdapterId: to.adapterId }),
          move: {
            clientRequestId,
            to,
            ...(pickedBefore && { pickedBefore }),
            requestedAtMs,
            ...(withoutFiles && { withoutFiles }),
            stage: "waiting",
          },
        };
        yield* written(yield* store.bindings.replace(next, row.version));
        return next;
      }),
    );
    if (status.move && !status.move.problem) yield* begin(threadId, status.move.clientRequestId);
    return publicStatus(status);
  }, publicResult);

  /** Goes on with the moves an earlier run of the server left. */
  const resume = Effect.gen(function* () {
    for (const { value } of yield* store.bindings.active()) {
      const { threadId, move } = value;
      if (!move || move.problem) continue;
      // The turn that waited starts again and asks again. It finds a sandbox that was made for it.
      if (move.why) yield* update(threadId, move.clientRequestId, null);
      else yield* begin(threadId, move.clientRequestId);
    }
  }).pipe(publicResult);

  const failedAt = ({ threadId, binding }: ComputeBindingStatus) => {
    const failed = failures.get(threadId);
    return failed && binding && failed.from === refusalKey(binding.target) ? failed.atMs : null;
  };
  const relocationOf = (status: ComputeBindingStatus) =>
    readRelocation(ports, refusals, status, failedAt(status));

  /** Asks for a move of T3's own, or null where the thread stays. */
  const ask = Effect.fn("ComputeMoves.ask")(function* (threadId: ThreadId) {
    const { row, status } = yield* readBinding(store, threadId);
    const found = yield* relocationOf(status);
    const now = yield* Clock.currentTimeMillis;
    // The sandbox got more time since, so nobody needs to know what was in the way.
    const isOld = now - (failedAt(status) ?? 0) >= MOVE_AGAIN_AFTER;
    if (!found && row && status.move?.why && status.move.problem && isOld) {
      const { move: _, ...rest } = status;
      yield* store.bindings.replace(rest, row.version);
    }
    if (!row || !found || found.held) return null;
    const { binding, why, makesNew } = found;
    const to = makesNew
      ? yield* newPlace(ports, threadId)
      : yield* Effect.map(
          choose(threadId, status.pickedAdapterId, [binding.target], true),
          (target) => target && { kind: "sandbox" as const, target },
        );
    if (!to) return null;
    const move: ComputeMove = {
      clientRequestId: operationId(),
      to,
      requestedAtMs: now,
      stage: to.kind === "new" ? "creating" : "copying",
      why,
    };
    const { move: _, ...rest } = status;
    // Someone else changed it just now. Then the turn runs here.
    const asked = yield* store.bindings.replace({ ...rest, move }, row.version);
    return asked ? move.clientRequestId : null;
  });

  /** Stops waiting for a move with a turn that was stopped. */
  const giveBack = Effect.fnUntraced(function* (threadId: ThreadId, id: string) {
    yield* update(threadId, id, null);
    const { status } = yield* readBinding(store, threadId);
    // Once its files are there, it ends as it would have.
    const fiber = status.binding?.state === "bound" && running.get(threadId);
    if (fiber) yield* Fiber.interrupt(fiber);
  });

  /**
   * Called where a turn starts, before any of it runs. Moves the thread out of a sandbox that ends
   * soon or is given up. Whatever fails, the thread is still in the one it was in, and the turn runs
   * there.
   */
  const relocate = Effect.fn("ComputeService.relocate")(
    function* (threadId: ThreadId) {
      const id = yield* ask(threadId);
      if (!id) return;
      const pending = Effect.gen(function* () {
        const { move } = (yield* readBinding(store, threadId)).status;
        return running.has(threadId) && move?.clientRequestId === id && !move.problem;
      });
      yield* begin(threadId, id);
      yield* pending.pipe(
        Effect.repeat({ while: (still) => still, schedule: Schedule.spaced("250 millis") }),
        Effect.onInterrupt(() => giveBack(threadId, id).pipe(Effect.ignore({ log: true }))),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.ensuring(arrived(threadId)),
        Effect.catch((error) =>
          Effect.logWarning("Could not look for another sandbox", { threadId, error }),
        ),
      ),
  );

  /** Whether the thread's next turn goes on in another sandbox, or what it still waits for. */
  const movesOn = Effect.fn("ComputeService.movesOn")(function* (threadId: ThreadId) {
    const found = yield* relocationOf((yield* readBinding(store, threadId)).status);
    if (!found?.makesNew) return "no" as const;
    return found.held ? ("held" as const) : ("yes" as const);
  }, publicResult);

  /** Said to an agent at most twice, with the result of a tool: that its sandbox ends soon. */
  const endNotice = Effect.fn("ComputeService.endNotice")(function* (threadId: ThreadId) {
    const { status } = yield* readBinding(store, threadId);
    const { binding } = status;
    const target = binding && (yield* store.targets.get(binding.target.targetId))?.value;
    const endsAtMs = target ? endOf(target) : null;
    if (!binding || !target || endsAtMs === null) return null;
    const left = endsAtMs - (yield* Clock.currentTimeMillis);
    const due = left > 0 ? noticesDue(left) : 0;
    const of = refusalKey(binding.target);
    const before = noticed.get(threadId);
    if (due <= (before?.of === of ? before.count : 0)) return null;
    const start = yield* startOf(store, binding.target);
    if (start && (yield* getsMoreTime(store, refusals, target, start))) return null;
    noticed.set(threadId, { of, count: due });
    const { move } = status;
    const inTheWay = move?.why && move.problem && isHeldByFiles(move) ? move : null;
    const hide = hideSavedValues(yield* ports.workspaces.savedValues(threadId));
    return {
      endsAtMs,
      minutes: Math.ceil(left / 60_000),
      ...(target.docker && { docker: true as const }),
      movesOn: (yield* movesOn(threadId)) !== "no",
      ...(inTheWay?.withheld && { withheld: inTheWay.withheld.map(hide.text) }),
      ...(inTheWay?.unsaved && { unsaved: inTheWay.unsaved }),
    };
  }, publicResult);

  return { move, settled, resume, relocate, movesOn, endNotice };
}
