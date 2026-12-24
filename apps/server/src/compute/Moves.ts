import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureResult,
  ComputeFailure,
  ComputeMove,
  ComputeMoveInput,
  ComputeSandboxTarget,
  ComputeStartProblem,
  ComputeTargetRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import { linkRights, readChoices } from "./Allowance.ts";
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
import { isQuiet, ownJobs, spareOf } from "./Reclaim.ts";
import { awaitConnection, type ControllerPorts } from "./Routing.ts";
import type { ComputeStartFailure, starts } from "./Start.ts";
import { untilKept } from "./workspace/AutoCapture.ts";
import { isLate } from "./workspace/Kept.ts";
import { wasShown } from "./workspace/Manifest.ts";
import { checkBound, isGone, isTaken } from "./WorkspaceAccess.ts";

type Unsaved = NonNullable<ComputeMove["unsaved"]>;
type Failed = { readonly problem: ComputeStartProblem; readonly unsaved?: Unsaved };

const notSaved = (
  unsaved?: Unsaved,
  changing = false,
): { readonly failed: Failed; readonly changing: boolean } => ({
  failed: { problem: { reason: "copy" }, ...(unsaved && { unsaved }) },
  changing,
});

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
  // A pick made since then stays.
  if (move?.to.kind !== "new" || status.pickedAdapterId !== move.to.adapterId) return status;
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
  { stop, discard }: Pick<ReturnType<typeof capacity>, "stop" | "discard">,
  { endJobs }: Pick<ReturnType<typeof jobs>, "endJobs">,
  capture: ComputeService["Service"]["capture"],
  emptyLater: (left: ComputeBinding) => Effect.Effect<void>,
) {
  const { store, policy } = ports;
  const running = new Map<ThreadId, Fiber.Fiber<void>>();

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
    { withoutFiles }: ComputeMove,
  ) {
    yield* reach(actor, threadId, target);
    const saved = yield* Effect.result(
      untilKept(
        Effect.suspend(() =>
          capture(actor, { threadId, bindingRevision, clientRequestId: operationId() }),
        ),
      ),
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
    if (isLate(leftOut)) return notSaved(undefined, true);
    if (leftOut && !wasShown(leftOut, withoutFiles)) return notSaved("approval");
    return { snapshotDigest: result.snapshot.digest };
  });

  /** Moves the thread once its turn is over. Answers why it could not. */
  const attempt = Effect.fn("ComputeMoves.attempt")(function* (
    threadId: ThreadId,
    id: string,
    made: (target: ComputeSandboxTarget) => void,
  ) {
    const actor = { kind: "t3", threadId } as const;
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
      if (!(yield* isQuiet(ports, binding))) {
        if (move.stage !== "waiting") yield* update(threadId, id, { stage: "waiting" });
        yield* Effect.sleep("1 second");
        continue;
      }
      // What can't be saved is known before a sandbox is made or a command ends.
      const first = yield* save(actor, binding, move);
      // A command that keeps writing ends before the last save.
      if ("failed" in first && !first.changing) return first;
      const { to } = move;
      if (to.kind === "new") yield* update(threadId, id, { stage: "creating" });
      const target =
        to.kind === "sandbox"
          ? to.target
          : yield* makeBeside(threadId, to.adapterId, binding.target).pipe(
              Effect.tap((target) => Effect.sync(() => made(target))),
              Effect.map(ref),
            );
      yield* reach(actor, threadId, target);
      if (!(yield* current(threadId, id))) return null;
      if (!(yield* isQuiet(ports, binding))) continue;
      yield* update(threadId, id, { stage: "copying" });
      yield* endJobs(yield* ownJobs(store, binding));
      const quietSinceMs = yield* Clock.currentTimeMillis;
      const last = yield* save(actor, binding, move);
      if ("failed" in last) return last;
      const moved = yield* moveTo(actor, {
        threadId,
        clientRequestId: operationId(),
        bindingRevision: binding.revision,
        target,
        quietSinceMs,
        ...last,
      }).pipe(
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
    // It can have been made for a thread that left before.
    const maker = yield* spareOf(store, target);
    if (maker) return yield* discard(maker, ref(target), threadId);
    yield* stop(
      { kind: "t3", threadId },
      { threadId, target: ref(target), clientRequestId: operationId() },
    );
  });

  const perform = Effect.fn("ComputeMoves.perform")(function* (threadId: ThreadId, id: string) {
    let made: ComputeSandboxTarget | null = null;
    let used = false;
    yield* Effect.gen(function* () {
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
      if ("failed" in result) return yield* update(threadId, id, result.failed);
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
    { threadId, bindingRevision, clientRequestId, to, withoutFiles }: ComputeMoveInput,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const known =
      !to ||
      to.kind === "sandbox" ||
      (yield* readChoices(ports, undefined, yield* linkRights(ports, threadId)))?.choices.some(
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
          if (!row || !status.move) return { status, taken: false };
          if (status.binding?.state === "replacing") return yield* failure("busy", "workspace");
          const next = takenBack(status);
          yield* written(yield* store.bindings.replace(next, row.version));
          return { status: next, taken: true };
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
    for (const { value } of yield* store.bindings.active())
      if (value.move && !value.move.problem)
        yield* begin(value.threadId, value.move.clientRequestId);
  }).pipe(publicResult);

  return { move, settled, resume };
}
