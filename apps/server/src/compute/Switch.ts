import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeDigest,
  ComputeFailure,
  ComputeOnMachine,
  ComputeSwitch,
  ComputeStartProblem,
  ComputeSwitchInput,
  ComputeSwitchProblem,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { goesOn, noWayBack } from "./Allowance.ts";
import type { bindings } from "./Bindings.ts";
import type { capacity } from "./Capacity.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  openThread,
  operationId,
  publicResult,
  publicStatus,
  readBinding,
  ref,
  required,
  wantOwnSandbox,
  written,
} from "./Core.ts";
import { isSending, withoutByUser, type jobs } from "./Jobs.ts";
import type { moves } from "./Moves.ts";
import { spareOf } from "./Reclaim.ts";
import { awaitConnection, type ControllerPorts } from "./Routing.ts";
import { isGone, workspaceAccess } from "./WorkspaceAccess.ts";
import { untilKept } from "./workspace/AutoCapture.ts";
import { untouchedFiles } from "./workspace/Commits.ts";
import { isLate } from "./workspace/Kept.ts";

type Reason = ComputeSwitchProblem["reason"];
type Service = ComputeService["Service"];

/** What only the server adds to a request for a switch. */
export interface SwitchOptions {
  /** Set where the thread moves on to a linked machine. */
  readonly onwardTo?: EnvironmentId;
  /** What a thread's first sandbox starts from, in place of its folder's commit. */
  readonly base?: ComputeSwitch["base"];
  readonly wasOn?: ComputeSwitch["wasOn"];
  /** What was asked for before, put back where this one is taken back. */
  readonly back?: ComputeSwitch;
}

const whileBusy = {
  while: (error: ComputeFailure) => error.code === "busy",
  schedule: Schedule.spaced("1 second"),
  times: 10,
};

const reasonOf = (error: ComputeFailure | ComputeStoreError): Reason => {
  if (error._tag !== "ComputeFailure") return "other";
  const { code, reason } = error;
  if (code === "unavailable") return "no_answer";
  return code === "approval_required" ||
    reason === "merge" ||
    reason === "submodule" ||
    (code === "invalid_request" && reason === "quota")
    ? "unsaved"
    : "other";
};

/**
 * Gives a thread's new sandbox the commits it made on the machine, each line of them as a branch.
 * What can't come stays there and is said, so it never keeps the thread from starting.
 */
export const bringMachineWork = Effect.fn("ComputeSwitch.bringMachineWork")(function* (
  ports: ControllerPorts,
  threadId: ThreadId,
) {
  const { store, policy, workspaces } = ports;
  const actor = { kind: "t3", threadId } as const;
  const { status } = yield* readBinding(store, threadId);
  const { binding, work } = status;
  if (!binding || !status.cameBack) return;
  const { startCommit } = (yield* required(
    yield* store.workspaces.get(binding.workspaceId),
    "workspace",
  )).value;
  if (!startCommit) return;
  const snapshot = binding.snapshotDigest && (yield* store.snapshots.get(binding.snapshotDigest));
  const tip = (snapshot && snapshot.value.bases[0]?.commit) || null;
  const own = work?.named ? work.branch : yield* workspaces.branchName(threadId);
  const access = workspaceAccess(
    ports,
    actor,
    yield* policy.resolve(actor, threadId),
    binding,
    "bind",
  );
  const branches: string[] = [];
  const heads = new Set<string>();
  let uncommitted = 0;
  const copy = Effect.gen(function* () {
    let all = true;
    for (const from of ["HEAD", ...(work?.named ? [`refs/heads/${own}`] : [])]) {
      const found = yield* workspaces.machineCommits(threadId, { start: startCommit, tip, from });
      const { head, pack, ahead } = found;
      uncommitted = found.uncommitted;
      if (!head || ahead === 0 || heads.has(head)) continue;
      heads.add(head);
      if (!pack) {
        all = false;
        continue;
      }
      const branch = yield* workspaces
        .receive(access, { branch: own.replace(/^t3\//, "t3-machine/"), head, pack })
        .pipe(
          // A save at the same time clears what is only half sent.
          Effect.retry({ times: 2, schedule: Schedule.spaced("1 second") }),
        );
      if (branch && !branches.includes(branch)) branches.push(branch);
    }
    return all;
  });
  const all = yield* copy.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Commits stay on the machine", { threadId, error }).pipe(Effect.as(false)),
    ),
  );
  yield* store.transaction(
    Effect.gen(function* () {
      const { row, status } = yield* readBinding(store, threadId, binding.revision);
      if (!row || !status.cameBack) return;
      const { commitsLeft: _, ...before } = status.cameBack;
      const cameBack = {
        ...before,
        branches,
        ...(uncommitted && { uncommitted }),
        ...(!all && { commitsLeft: true as const }),
      };
      yield* written(yield* store.bindings.replace({ ...status, cameBack }, row.version));
    }),
  );
}, publicResult);

/**
 * Changes a thread between its sandbox and the machine it belongs to. Asking only writes it down:
 * it happens when the next turn starts, so it never cuts a turn off and survives a restart.
 */
export function switches(
  ports: ControllerPorts,
  { leave, binding: read }: Pick<ReturnType<typeof bindings>, "leave" | "binding">,
  { settled }: Pick<ReturnType<typeof moves>, "settled">,
  { discard }: Pick<ReturnType<typeof capacity>, "discard">,
  { endJobs }: Pick<ReturnType<typeof jobs>, "endJobs">,
  { capture, commits, bringCommits }: Pick<Service, "capture" | "commits" | "bringCommits">,
) {
  const { store, policy, workspaces } = ports;

  /** A turn that ends later would leave its changes where the thread no longer works. */
  const heldBy = Effect.fn("ComputeSwitch.heldBy")(function* (
    threadId: ThreadId,
    withChildren = false,
  ): Effect.fn.Return<ComputeSwitchProblem | null, ComputeFailure> {
    const children = withChildren ? [] : yield* policy.childrenAtWork(threadId);
    if (children.length === 0) return null;
    return { reason: "children", children, atMs: yield* Clock.currentTimeMillis };
  });

  const fail = (threadId: ThreadId, wanted: ComputeSwitch, problem: ComputeSwitchProblem) =>
    store.transaction(
      Effect.gen(function* () {
        const { row, status } = yield* readBinding(store, threadId);
        const { switching } = status;
        if (!row || switching?.clientRequestId !== wanted.clientRequestId) return;
        const failed = { ...status, switching: { ...switching, problem } };
        yield* written(yield* store.bindings.replace(failed, row.version));
      }),
    );

  const maySwitch = Effect.fn("ComputeService.maySwitch")(function* (threadId: ThreadId) {
    const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId);
    return (yield* policy.machines(authority)).maySwitch;
  }, publicResult);

  /** How many of the user's uncommitted files a save still has as they are on their machine. */
  const untouchedIn = Effect.fn("ComputeSwitch.untouchedIn")(function* (
    { workspaceId }: ComputeBinding,
    save: ComputeDigest | null | undefined,
  ) {
    const { changesFrom, parentSnapshot } = (yield* store.workspaces.get(workspaceId))?.value ?? {};
    if (!save || !changesFrom || !parentSnapshot) return 0;
    const started = (yield* store.snapshots.get(parentSnapshot))?.value;
    const saved = (yield* store.snapshots.get(save))?.value;
    return started && saved ? untouchedFiles(saved, started.entries) : 0;
  });

  /**
   * What the thread's agent would leave for good, where T3 can't make a sandbox to come back to.
   * Null where it can.
   */
  const stranded = Effect.fn("ComputeService.stranded")(function* (threadId: ThreadId) {
    const why = yield* noWayBack(ports, threadId);
    if (!why) return null;
    const none = { why, uncommitted: 0, commitsLeft: false };
    const { binding } = (yield* readBinding(store, threadId)).status;
    if (!binding || (yield* isGone(store, binding))) return none;
    const actor = { kind: "t3", threadId } as const;
    const bound = { threadId, bindingRevision: binding.revision };
    /** What can't be told apart counts. */
    const untouched = Effect.gen(function* () {
      const workspace = (yield* store.workspaces.get(binding.workspaceId))?.value;
      if (!workspace?.changesFrom) return 0;
      const saved = yield* capture(actor, { ...bound, clientRequestId: operationId() });
      return saved.kind === "captured" ? yield* untouchedIn(binding, saved.snapshot.digest) : 0;
    }).pipe(Effect.orElseSucceed(() => 0));
    return yield* commits(actor, bound).pipe(
      Effect.flatMap(({ uncommitted, problems }) =>
        Effect.map(uncommitted ? untouched : Effect.succeed(0), (same) => ({
          why,
          uncommitted: Math.max(0, uncommitted - same),
          commitsLeft: problems.length > 0,
        })),
      ),
      // Its worker filled it, so its commits have no place in the project.
      Effect.catchIf(
        ({ code }) => code === "unsupported_surface",
        () => Effect.succeed({ ...none, commitsLeft: true }),
      ),
    );
  }, publicResult);

  const switchTo = Effect.fn("ComputeService.switchTo")(function* (
    actor: ComputeActor,
    { threadId, bindingRevision, clientRequestId, to, reason, withChildren }: ComputeSwitchInput,
    { onwardTo, base, wasOn, back }: SwitchOptions = {},
  ) {
    yield* policy.resolve(actor, threadId);
    if (to && actor.kind !== "client" && !(yield* maySwitch(threadId)))
      return yield* failure("denied", "policy");
    const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
    // A person can ask for another sandbox once the one they chose has ended.
    const again = to === "sandbox" && binding !== null && actor.kind === "client";
    if (again) {
      if (!(yield* isGone(store, binding))) return yield* failure("invalid_request", "workspace");
      if (!(yield* goesOn(ports, threadId))) return yield* failure("denied", "grant");
    }
    const problem = to && !again && (yield* heldBy(threadId, withChildren));
    const requestedAtMs = yield* Clock.currentTimeMillis;
    return yield* store.transaction(
      Effect.gen(function* () {
        const { row, status } = yield* readBinding(store, threadId, bindingRevision);
        const { switching, takenBack: _, ...rest } = status;
        // One that failed is asked for again, also under its old id.
        const asked = switching?.clientRequestId === clientRequestId && !switching.problem;
        if ((!to && !switching) || asked) return publicStatus(status);
        // A person can only repeat what its agent asked for.
        const first = actor.kind === "thread" || switching?.to === "sandbox";
        if (to) {
          yield* openThread(store, threadId);
          const { binding, move, onMachine } = status;
          if (
            to === "machine" ? binding?.state !== "bound" : binding ? !again : !onMachine && !first
          )
            return yield* failure("invalid_request", "workspace");
          if (move && !move.problem) return yield* failure("busy", "workspace");
        }
        const from = actor.kind === "thread" ? { base, wasOn } : { ...switching };
        const next: ComputeBindingStatus = to
          ? {
              ...rest,
              switching: {
                clientRequestId,
                to,
                requestedAtMs,
                ...(reason && { reason }),
                // What a move goes on with is its own, and ends with it.
                ...(actor.kind !== "client" && !onwardTo && { byAgent: true }),
                ...(onwardTo && { onwardTo }),
                ...(from.base && { base: from.base }),
                ...(from.wasOn && { wasOn: from.wasOn }),
                ...(withChildren && { withChildren }),
                ...(problem && { problem }),
              },
            }
          : {
              ...rest,
              ...(back && { switching: back }),
              ...(actor.kind === "client" &&
                switching?.byAgent &&
                !switching.problem && { takenBack: { to: switching.to, atMs: requestedAtMs } }),
            };
        yield* written(
          row
            ? yield* store.bindings.replace(next, row.version)
            : yield* store.bindings.insert(next),
        );
        return publicStatus(next);
      }),
    );
  }, publicResult);

  const stopOld = Effect.fn("ComputeSwitch.stopOld")(function* ({
    threadId,
    target,
  }: ComputeBinding) {
    const maker = yield* spareOf(store, target);
    if (maker) yield* discard(maker, ref(target), threadId);
  });

  /** Everything the sandbox has, or why not all of it can be kept. */
  const save = Effect.fn("ComputeSwitch.save")(function* ({ threadId, revision }: ComputeBinding) {
    const saved = yield* untilKept(
      Effect.suspend(() =>
        capture(
          { kind: "t3", threadId },
          { threadId, bindingRevision: revision, clientRequestId: operationId() },
        ),
      ),
    );
    if (saved.kind !== "captured") return "unsaved" as const;
    const { refsLeft, leftOut, withheldCount } = saved.snapshot;
    // As for the project's own files, a command can still be writing them.
    if (isLate(leftOut)) return yield* failure("busy", "workspace");
    return refsLeft || leftOut ? ("unsaved" as const) : { withheldCount };
  });

  const toMachine = Effect.fn("ComputeSwitch.toMachine")(function* (
    threadId: ThreadId,
    { clientRequestId, reason }: ComputeSwitch,
    onJobsEnded: () => void,
  ): Effect.fn.Return<Reason | null, ComputeFailure | ComputeStoreError> {
    const actor = { kind: "t3", threadId } as const;
    // An agent asked under full access, which the user can have taken away since.
    if (reason && !(yield* maySwitch(threadId))) return "denied";
    const { binding } = (yield* readBinding(store, threadId)).status;
    if (!binding) return "other";
    let withheldCount = 0;
    let lost: ComputeOnMachine["lost"];
    let isLast = false;
    if (yield* isGone(store, binding)) {
      const { changedSinceSave, leftOut } = yield* read(actor, { threadId });
      const { snapshotDigest } = binding;
      const last = snapshotDigest && (yield* store.snapshots.get(snapshotDigest))?.value;
      if (last) ({ withheldCount } = last);
      if (changedSinceSave)
        lost = {
          ...(leftOut && { leftOut }),
          ...(last && last.refsLeft && { refsLeft: last.refsLeft }),
        };
    } else {
      yield* awaitConnection(ports, yield* policy.resolve(actor, threadId), binding.target);
      // It asked with everything committed, and can have changed files since.
      const left = reason ? yield* stranded(threadId) : null;
      isLast = left !== null;
      if (left?.uncommitted || left?.commitsLeft) return "one_way";
      const first = yield* save(binding).pipe(
        // A command that keeps writing ends before the last save.
        Effect.catchIf(
          ({ code }) => code === "busy",
          () => Effect.succeed("changing" as const),
        ),
      );
      if (first === "unsaved") return first;
      // It couldn't leave while files are being sent, and would have ended its commands for nothing.
      yield* isSending(store, threadId).pipe(
        Effect.flatMap((sending) => (sending ? failure("busy", "job") : Effect.void)),
        publicResult,
        Effect.retry(whileBusy),
      );
      const running = yield* withoutByUser(store, yield* store.jobs.forThread(threadId));
      // Some can have ended where not all of them do.
      if (running.length) onJobsEnded();
      yield* endJobs(running);
      const last = running.length || first === "changing" ? yield* save(binding) : first;
      if (last === "unsaved") return last;
      ({ withheldCount } = last);
    }
    const out = yield* bringCommits(actor, {
      threadId,
      bindingRevision: binding.revision,
      orSaved: true,
      push: false,
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Commits stay in the saved sandbox", { threadId, error }),
      ),
      Effect.orElseSucceed(() => null),
    );
    const commitsLeft = !out || out.problems.length > 0;
    if (isLast && commitsLeft) return "one_way";
    // One that ended before its first save left nothing to come back to.
    const saved = (yield* readBinding(store, threadId)).status.binding?.snapshotDigest;
    const left = (yield* store.targets.get(binding.target.targetId))?.value;
    const copies = (yield* store.workspaces.get(binding.workspaceId))?.value.changesFolder;
    // Nothing leads back for them, and the machine has the user's own.
    const uncommitted = (out?.uncommitted ?? 0) - (isLast ? yield* untouchedIn(binding, saved) : 0);
    const record = {
      name: yield* policy.thisMachine,
      sinceMs: yield* Clock.currentTimeMillis,
      ...(uncommitted > 0 && { uncommitted }),
      ...(withheldCount && { withheldCount }),
      ...(left?.docker && { docker: left.docker }),
      ...(saved && commitsLeft && { commitsLeft: true as const }),
      ...(copies && { copiesStayed: true as const }),
      ...(lost && { lost }),
      ...(reason && { reason }),
    };
    yield* leave(
      actor,
      { threadId, bindingRevision: binding.revision, clientRequestId: operationId() },
      { switched: { id: clientRequestId, record } },
    ).pipe(
      // A command that has just ended may still count.
      Effect.retry(whileBusy),
    );
    yield* stopOld(binding).pipe(
      Effect.catch((error) =>
        Effect.logInfo("The sandbox a thread switched out of was not stopped", { threadId, error }),
      ),
      Effect.forkDetach,
    );
    return null;
  });

  /**
   * Called where a turn starts. One that can't be done leaves the thread where it is and says why.
   */
  const applySwitch = Effect.fn("ComputeService.applySwitch")(function* (
    threadId: ThreadId,
    onward = false,
  ) {
    yield* settled(threadId);
    const { status } = yield* readBinding(store, threadId);
    const wanted = status.switching;
    if (wanted?.to !== "machine" || wanted.problem) return null;
    if (wanted.onwardTo && !onward) {
      yield* switchTo(
        { kind: "t3", threadId },
        {
          threadId,
          bindingRevision: status.revision,
          clientRequestId: operationId(),
          to: null,
        },
      );
      return null;
    }
    const held = yield* heldBy(threadId, wanted.withChildren);
    if (held) {
      yield* fail(threadId, wanted, held);
      return null;
    }
    let jobsEnded = false as boolean;
    const reason = yield* toMachine(threadId, wanted, () => {
      jobsEnded = true;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not switch a thread to the machine", { threadId, error }).pipe(
          Effect.as(reasonOf(error)),
        ),
      ),
    );
    if (!reason) return { machine: yield* policy.thisMachine, asked: wanted.reason !== undefined };
    yield* fail(threadId, wanted, {
      reason,
      atMs: yield* Clock.currentTimeMillis,
      ...(jobsEnded && { jobsEnded }),
    });
    return null;
  }, publicResult);

  /** Whether the thread's next turn waits for a sandbox to come back to. */
  const returning = Effect.fn("ComputeService.returning")(function* (threadId: ThreadId) {
    const { binding, switching } = (yield* readBinding(store, threadId)).status;
    if (binding || switching?.to !== "sandbox" || switching.problem) return false;
    const held = yield* heldBy(threadId, switching.withChildren);
    if (held) yield* fail(threadId, switching, held);
    return held === null;
  }, publicResult);

  /**
   * The sandbox a thread's next turn waited for did not start. Answers whether its agent had asked
   * for it, which goes on here and is told why. What a person asked for waits for them.
   */
  const startFailed = Effect.fn("ComputeService.startFailed")(function* (
    threadId: ThreadId,
    start: ComputeStartProblem,
  ) {
    const { binding, switching } = (yield* readBinding(store, threadId)).status;
    if (binding || switching?.to !== "sandbox" || !switching.byAgent) return false;
    const atMs = yield* Clock.currentTimeMillis;
    yield* fail(threadId, switching, { reason: "other", start, atMs });
    return true;
  }, publicResult);

  return {
    switchTo,
    wantOwnSandbox: Effect.fn("ComputeService.wantOwnSandbox")(
      (threadId: ThreadId, asked: boolean) =>
        store.transaction(wantOwnSandbox(store, threadId, asked)),
      publicResult,
    ),
    maySwitch,
    stranded,
    childrenAtWork: policy.childrenAtWork,
    atWorkIn: policy.atWorkIn,
    ownWorktree: workspaces.ownWorktree,
    applySwitch,
    returning,
    startFailed,
  };
}
