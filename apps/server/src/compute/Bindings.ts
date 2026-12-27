import type {
  ChatAttachment,
  ComputeBinding,
  ComputeBindingStatus,
  ComputeBindInput,
  ComputeContinued,
  ComputeDigest,
  ComputeFailure,
  ComputeOnMachine,
  ComputeOperationId,
  ComputeReplaceInput,
  ComputeSnapshotManifest,
  ComputeThreadInput,
  ComputeUnbindInput,
  ComputeWorkspace,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { releaseThread } from "./Accounting.ts";
import { goesOn, noWayBack } from "./Allowance.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  failure,
  keepFolder,
  madeByThread,
  newReceipt,
  openThread,
  publicResult,
  readBinding,
  replay,
  required,
  publicStatus,
  sameTarget,
  ownGrants,
  sandboxScope,
  type Store,
  taskParent,
  updateReceipt,
  written,
} from "./Core.ts";
import { STOP_AHEAD_MS } from "./Drivers.ts";
import { refusalKey, type Refusals } from "./Extension.ts";
import { isLost, isLostAgain, readEnded } from "./Ended.ts";
import { isSending, withoutByUser, type jobs } from "./Jobs.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { connectionOf, isGivenUp } from "./Placement.ts";
import { isQuiet, ownJobs } from "./Reclaim.ts";
import { awaitConnection, refresh, type ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";
import {
  checkBound,
  hidesFrom,
  isGone,
  isTaken,
  matchesWorkspace,
  verifyAccess,
  workspaceAccess,
  workspaceId,
} from "./WorkspaceAccess.ts";
import { allLeftOut } from "./workspace/Kept.ts";

/** The first bind of a child, to its parent's files. Only the server starts one. */
type StartFromParent = Omit<ComputeBindInput, "source"> & {
  readonly parentSnapshot: ComputeDigest;
  /** They are the thread's own, from the sandbox it left for the machine. */
  readonly own?: true;
};
/**
 * With the uncommitted changes of the project's checkout, or of the thread's own worktree. Only the
 * server's start of a thread asks.
 */
type BindWithChanges = ComputeBindInput & { readonly uncommitted?: true | "own" };
/** The step of a planned move that changes sandboxes. Its snapshot was begun at `quietSinceMs`. */
type PlannedMove = Omit<ComputeReplaceInput, "acceptRecoveryGap"> & {
  readonly quietSinceMs: number;
};
type AnyBind = BindWithChanges | ComputeReplaceInput | StartFromParent | PlannedMove;

type Preparing = {
  readonly next: ComputeBinding;
  /** The revision the thread keeps until `next` is published. */
  readonly revision: number;
  readonly authority: ComputeAuthority;
  readonly receipt: ComputeReceipt;
  readonly snapshot: ComputeSnapshotManifest | null;
  /** The thread worked in a sandbox that has ended or doesn't answer. */
  readonly after: ComputeBindingStatus | null;
  /** It had ended or was given up by then. Otherwise a person moves the thread. */
  readonly over: boolean;
  readonly silent: ComputeContinued["silent"] | null;
  readonly planned: boolean;
  /** It brings files there, which nobody needs if it fails. */
  readonly fills: boolean;
  /** It isn't a move of T3's or a child's start in its parent's sandbox. */
  readonly named: boolean;
  /** Where the thread's `keep` folder is, if it is in no sandbox. */
  readonly keptIn?: ComputeDigest;
};

/** The thread keeps its branch in another sandbox, without the work of this one. */
const carried = ({ work }: ComputeBindingStatus): Pick<ComputeBindingStatus, "work"> =>
  work ? { work: { ...work, newCommits: 0, uncommitted: 0 } } : {};

/** Until a sandbox has what the last one left, only this record keeps that. */
const kept = ({ onMachine, switching, keptIn }: ComputeBindingStatus) => ({
  ...(keptIn && { keptIn }),
  ...(onMachine && { onMachine }),
  ...(switching && { switching }),
});

/** T3 connects again and tries a save once more by itself, so a short fault is no news. */
const lastingProblem = 15 * 60_000;

/** A capture that finds nothing new makes no snapshot, but knows that the last one is complete. */
export const lastSave = Effect.fn("ComputeController.lastSave")(function* (
  store: Store,
  { binding, savedAtMs, untold, listed }: ComputeBindingStatus,
) {
  if (!binding?.snapshotDigest) return null;
  const snapshot = (yield* store.snapshots.get(binding.snapshotDigest))?.value;
  const atMs = savedAtMs ?? snapshot?.verifiedAtMs;
  // After a move or a new start, what the snapshot lacks is not in the sandbox either.
  const last = snapshot?.workspaceId === binding.workspaceId ? allLeftOut(snapshot) : undefined;
  const leftOut = untold?.leftOut ?? (listed === undefined ? last : listed);
  if (atMs === undefined) return null;
  const partly = Boolean(snapshot?.refsLeft || last || leftOut);
  return { atMs, partly, ...(leftOut && { leftOut }) };
});

/** Whether files may have changed since the last save, or it could not take everything. */
export const hasChanged = Effect.fn("ComputeController.hasChanged")(function* (
  store: Store,
  { threadId, target }: Pick<ComputeBinding, "threadId" | "target">,
  saved: Effect.Success<ReturnType<typeof lastSave>>,
) {
  return (
    saved?.partly === true ||
    (yield* store.runs.active(threadId)) !== null ||
    (yield* store.lastEnded(target.targetId)) > (saved?.atMs ?? 0)
  );
});

/** Whether everything that a thread has in its sandbox is in its last save. */
export const isSaved = Effect.fn("ComputeController.isSaved")(function* (
  store: Store,
  status: ComputeBindingStatus,
) {
  const { binding } = status;
  if (!binding) return true;
  const last = yield* lastSave(store, status);
  return (
    last !== null &&
    (yield* ownJobs(store, binding)).length === 0 &&
    !(yield* hasChanged(store, binding, last))
  );
});

/** What ran for a thread in a sandbox when that stopped answering. It may run there still. */
const jobsLeft = Effect.fn("ComputeController.jobsLeft")(function* (
  store: Store,
  { threadId, target }: ComputeBinding,
  silentSinceMs: number | undefined,
) {
  const { targetId } = target;
  const jobs = [
    ...(yield* store.jobs.forTarget(targetId)),
    // T3 took them as ended when it gave the sandbox up.
    ...(silentSinceMs === undefined ? [] : yield* store.jobs.closedSince(targetId, silentSinceMs)),
  ];
  return (yield* withoutByUser(store, jobs)).flatMap(
    ({ value: { jobId, kind, threadId: by, target: ranIn } }) =>
      by === threadId && sameTarget(ranIn, target) ? [{ jobId, kind }] : [],
  );
});

/** That the thread went on in a new sandbox is news only until its next run has started. */
const continuedNews = Effect.fn("ComputeController.continuedNews")(function* (
  store: Store,
  { threadId, continued }: ComputeBindingStatus,
) {
  if (!continued) return {};
  const lastRun = (yield* store.runs.latest(threadId))?.value;
  return (lastRun?.startedAtMs ?? 0) < continued.atMs ? { continued } : {};
});

/** What the project tells or sets for its agents in `.claude` or `.codex`, which stays behind. */
const agentFilesNews = Effect.fn("ComputeController.agentFilesNews")(function* (
  store: Store,
  { threadId, binding }: ComputeBindingStatus,
) {
  const files = Effect.fnUntraced(function* (digest: string | null | undefined) {
    const snapshot = digest ? (yield* store.snapshots.get(digest))?.value : undefined;
    return (snapshot?.withheld ?? []).flatMap(({ path }) =>
      /(?:^|\/)\.(?:claude|codex)\//.test(path) ? [path] : [],
    );
  });
  const now = yield* files(binding?.snapshotDigest);
  if (!now.length) return [];
  const known = yield* files((yield* store.runs.latest(threadId))?.value.snapshotDigest);
  return now.filter((path) => !known.includes(path));
});

const switchNews = Effect.fn("ComputeController.switchNews")(function* (
  store: Store,
  { threadId, cameBack, switching, takenBack }: ComputeBindingStatus,
) {
  const problem = switching?.problem;
  if (!cameBack && !problem && !takenBack) return {};
  const lastMs = (yield* store.runs.latest(threadId))?.value.startedAtMs ?? 0;
  return {
    ...(cameBack && lastMs < cameBack.atMs && { cameBack }),
    ...(problem && lastMs < problem.atMs && { switchProblem: problem }),
    ...(takenBack && lastMs < takenBack.atMs && { takenBack }),
  };
});

/** What the thread's agent has to do something about, or its next work may be lost. */
const saveNews = Effect.fn("ComputeController.saveNews")(function* (
  store: Store,
  status: ComputeBindingStatus,
) {
  const { threadId, binding, saveProblem } = status;
  const saved = yield* lastSave(store, status);
  const lastRun = (yield* store.runs.latest(threadId))?.value;
  const before =
    lastRun?.snapshotDigest && (yield* store.snapshots.get(lastRun.snapshotDigest))?.value;
  const known =
    before && before.workspaceId === binding?.workspaceId ? allLeftOut(before) : undefined;
  const { count = 0, files = [] } = saved?.leftOut ?? {};
  const added = files.filter(
    ({ root, path }) => !known?.files.some((file) => file.root === root && file.path === path),
  );
  const isNew = saveProblem && saveProblem.sinceMs > (lastRun?.startedAtMs ?? 0);
  return {
    ...(saved && { savedAtMs: saved.atMs }),
    ...(added.length && {
      leftOut: { count: Math.max(added.length, count - (known?.count ?? 0)), files: added },
    }),
    ...(isNew && saveProblem.reason !== "other" && { saveProblem }),
  };
});

/**
 * Ends a bind or move that was never published. A move goes back to the binding it started from,
 * at the same revision, so the jobs, terminals and previews there still belong to it. Answers
 * whether it did.
 */
export const abandon = Effect.fn("ComputeController.abandon")(function* (
  store: Store,
  id: ComputeOperationId,
  error: ComputeFailure,
) {
  const receipt = (yield* required(yield* store.operations.get(id), "idempotency")).value;
  if (receipt.state !== "reserved" || !receipt.binding || !receipt.threadId) return false;
  const { row, status } = yield* readBinding(store, receipt.threadId);
  const { binding } = status;
  if (row && binding && status.revision === receipt.binding.revision) {
    if (binding.state === "replacing")
      yield* written(
        yield* store.bindings.replace({ ...status, binding: receipt.binding.binding }, row.version),
      );
    if (binding.state === "preparing")
      yield* written(
        yield* store.bindings.replace(
          {
            ...status,
            binding: receipt.ownMove ? null : { ...binding, state: "blocked", failure: error },
          },
          row.version,
        ),
      );
  }
  yield* updateReceipt(store, id, { state: "failed", failure: error });
  return true;
});

export function bindings(
  ports: ControllerPorts,
  notRunning: ReturnType<typeof jobs>["notRunning"],
  files: ReturnType<typeof jobFiles>,
  emptyLater: (left: ComputeBinding, unused?: true) => Effect.Effect<void>,
  refusals: Refusals = new Map(),
) {
  const { store, policy } = ports;
  const listeners = new Set<(threadId: ThreadId) => Effect.Effect<void>>();
  const onBindingChange = (listener: (threadId: ThreadId) => Effect.Effect<void>) =>
    Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    ).pipe(Effect.asVoid);
  // Also after a failed change: listeners read the state themselves, and missing one would leave
  // a bound thread with pages of this host.
  const announce = (threadId: ThreadId) =>
    Effect.ensuring(
      Effect.suspend(() =>
        Effect.forEach([...listeners], (listener) => listener(threadId), { discard: true }),
      ),
    );
  const bound = Effect.fn("ComputeService.bound")(function* (threadId: ThreadId) {
    return (yield* readBinding(store, threadId)).status.binding !== null;
  }, publicResult);
  const hasDocker = Effect.fn("ComputeService.hasDocker")(function* (threadId: ThreadId) {
    const { binding } = (yield* readBinding(store, threadId)).status;
    const target = binding && (yield* store.targets.get(binding.target.targetId));
    return target?.value.docker === true;
  }, publicResult);
  const working = Effect.fn("ComputeService.working")(function* (threadId: ThreadId) {
    if (!(yield* bound(threadId))) return false;
    const jobs = yield* withoutByUser(store, yield* store.jobs.forThread(threadId));
    return jobs.length > 0 || (yield* store.runs.active(threadId)) !== null;
  }, publicResult);
  const binding = Effect.fn("ComputeService.binding")(function* (
    actor: ComputeActor,
    { threadId }: ComputeThreadInput,
  ) {
    const { status } = yield* readBinding(store, threadId);
    const holds = (yield* store.holds.forThread(threadId)).map((row) => row.value);
    // Clients and schedules ask this for every thread, also for one that isn't sent yet or whose
    // parent is gone. The answer must not depend on compute rights the thread never had.
    // Only a thread that is in a sandbox or left one can want to know.
    const oneWay =
      (status.binding || status.onMachine) && !(yield* goesOn(ports, threadId))
        ? { oneWay: true as const }
        : {};
    if (!status.binding && !holds.length) {
      if (actor.kind === "client") yield* ports.verifyClient(actor);
      return publicStatus({ ...status, ...oneWay });
    }
    yield* policy.resolve(actor, threadId);
    const place = status.binding?.target;
    const target = place && (yield* store.targets.get(place.targetId))?.value;
    const now = yield* Clock.currentTimeMillis;
    const connection = place && connectionOf(target, place, now);
    const ended =
      place && connection === "stopped"
        ? yield* readEnded(ports, status, place, target, status.switching?.to === "sandbox")
        : null;
    const ifSilent =
      status.binding?.state === "bound" &&
      (connection === "connecting" || connection === "unreachable")
        ? yield* readEnded(ports, status, status.binding.target, target, false)
        : null;
    // The last save can still have such a file, so it isn't lost with the sandbox.
    const saved = yield* lastSave(store, connection === "stopped" ? publicStatus(status) : status);
    // T3 stops a sandbox only once everything in it is saved, but for files it said it can't save.
    const complete = ended?.ended.reason === "idle" || ended?.ended.reason === "settled";
    const changedSinceSave =
      place !== undefined &&
      (saved?.partly ||
        (!complete && (yield* hasChanged(store, { threadId, target: place }, saved))));
    const sharedWith = (place ? yield* store.bindings.forTarget(place.targetId) : []).flatMap(
      ({ value }) =>
        value.threadId !== threadId && value.binding?.state === "bound" ? [value.threadId] : [],
    );
    const adapter = target && (yield* store.adapters.get(target.adapterId))?.value;
    const workspace =
      status.binding && (yield* store.workspaces.get(status.binding.workspaceId))?.value;
    const cannotExtend =
      target && connection !== "stopped" ? refusals.get(refusalKey(target)) : undefined;
    const { continued: _, saveProblem, ...current } = publicStatus(status);
    const hide = yield* hidesFrom(ports, actor, threadId);
    const news = yield* continuedNews(store, status);
    const lasts =
      saveProblem &&
      (saveProblem.reason !== "other" ||
        (connection !== "stopped" && now - saveProblem.sinceMs >= lastingProblem));
    return {
      ...current,
      ...oneWay,
      ...(lasts && { saveProblem }),
      ...(news.continued && { continued: hide.leftOut(news.continued) }),
      ...(connection && { connection }),
      ...ended,
      ...(ifSilent && "continues" in ifSilent && { continuesIfSilent: true }),
      ...(ifSilent && "cannotContinue" in ifSilent && { continuesIfSilent: false }),
      ...(ifSilent &&
        isLostAgain(status.continued, target, now) && { againIfSilent: true as const }),
      ...(saved && { savedAtMs: saved.atMs }),
      ...(saved?.leftOut && hide.leftOut({ leftOut: saved.leftOut })),
      ...(workspace?.stayed && { stayed: hide.leftOut({ leftOut: workspace.stayed }).leftOut }),
      ...(changedSinceSave && { changedSinceSave }),
      ...(sharedWith.length && { sharedWith }),
      ...(target && { targetName: target.name }),
      ...(target &&
        target.cost.kind !== "unknown" && {
          hourlyMicros: target.cost.kind === "metered" ? target.cost.hourlyMicros : 0,
        }),
      ...(target?.cost.kind === "metered" && target.cost.paidBy && { paidBy: target.cost.paidBy }),
      ...(adapter && { adapterName: target?.via?.name ?? adapter.name }),
      ...(target?.expiresAtMs && { expiresAtMs: target.expiresAtMs - STOP_AHEAD_MS }),
      ...(cannotExtend && { cannotExtend }),
      ...(holds.length && { holds }),
    };
  }, publicResult);

  const authority = (actor: ComputeActor, { threadId }: ComputeThreadInput) =>
    policy.resolve(actor, threadId);
  const authorized = Effect.fn("ComputeService.authorized")(function* (
    actor: ComputeActor,
    input: ComputeThreadInput,
  ) {
    const { grants } = yield* authority(actor, input);
    const { binding } = (yield* readBinding(store, input.threadId)).status;
    return ownGrants(grants, binding?.target).map((g) => g.scope);
  }, publicResult);

  const usableValues = Effect.fnUntraced(function* ({
    threadId,
    foreign,
    narrowed,
  }: ComputeAuthority) {
    if (foreign || narrowed) return [];
    const values = yield* ports.workspaces.savedValues(threadId);
    return values.flatMap(({ name, enabled }) => (enabled ? [name] : []));
  });
  const savedValues = Effect.fn("ComputeService.savedValues")(function* (
    actor: ComputeActor,
    input: ComputeThreadInput,
  ) {
    return yield* usableValues(yield* authority(actor, input));
  }, publicResult);

  const hideFound: ComputeService["Service"]["hideSavedValues"] = (threadId, found) =>
    Effect.map(hidesFrom(ports, { kind: "thread", threadId }, threadId), ({ texts }) =>
      texts(found),
    );

  const session = Effect.fn("ComputeService.session")(function* (
    actor: ComputeActor,
    { threadId, userInstructions }: Parameters<ComputeService["Service"]["session"]>[1],
  ) {
    const { status } = yield* readBinding(store, threadId);
    if (!status.binding) return null;
    const authority = yield* policy.resolve(actor, threadId);
    yield* openThread(store, threadId);
    const current = yield* checkBound(ports, authority, status.revision);
    yield* refresh(ports, authority, current.target);
    yield* awaitConnection(ports, authority, current.target);
    yield* verifyAccess(ports, authority, current.target);
    const access = workspaceAccess(ports, actor, authority, current, "bind");
    const context = yield* ports.workspaces.context(access, current, userInstructions);
    const live = yield* policy.resolve(actor, threadId);
    yield* checkBound(ports, live, status.revision);
    if (context.skillDigest !== current.skillDigest)
      return yield* failure("stale_binding", "policy");
    // After a restart, nothing has asked yet whether the thread's jobs still run.
    yield* notRunning(yield* store.jobs.forThread(threadId));
    // Those that may still run in a sandbox the thread left are told of there.
    const left = status.continued?.silent?.jobs.map(({ jobId }) => jobId) ?? [];
    const endedJobs = (yield* store.jobs.cutOff(threadId)).flatMap(({ value }) =>
      value.exit && !left.includes(value.jobId)
        ? [{ jobId: value.jobId, kind: value.kind, endedAtMs: value.exit.confirmedAtMs }]
        : [],
    );
    const workspace = (yield* store.workspaces.get(current.workspaceId))?.value;
    const inherited =
      workspace?.parentSnapshot && (yield* store.snapshots.get(workspace.parentSnapshot))?.value;
    const { mayAsk, maySwitch, mayAskToDeploy, machines } = yield* policy.machines(live);
    const names = yield* usableValues(live);
    const hide = hideSavedValues(yield* ports.workspaces.savedValues(threadId));
    const news = yield* continuedNews(store, status);
    const agentFiles = yield* agentFilesNews(store, status);
    const sandbox = (yield* store.targets.get(current.target.targetId))?.value;
    const host = machines.find(({ environmentId }) => environmentId === current.environmentId);
    const keep = current.roots[0] && keepFolder(current.roots[0]);
    return {
      ...(sandbox && { sandboxName: sandbox.name }),
      ...(sandbox?.docker && { docker: true as const }),
      ...(sandbox?.unshared && { unshared: true as const }),
      ...(host && { hostName: host.name }),
      ...(names.length && { savedValues: names }),
      machines: mayAskToDeploy ? machines : machines.filter(({ access }) => access),
      ...(maySwitch && { maySwitch: true as const }),
      ...(mayAskToDeploy && !mayAsk && { machinesForDeploy: true }),
      ...(sandbox?.sample?.node &&
        context.projects?.length && {
          tools: { node: sandbox.sample.node, projects: context.projects },
        }),
      ...(inherited &&
        inherited.entries.length &&
        !workspace.changesOwn && {
          startChanges: (yield* taskParent(store, threadId))
            ? ("parent" as const)
            : (workspace.changesFrom ?? ("run" as const)),
        }),
      ...(workspace?.stayed && { stayed: hide.leftOut({ leftOut: workspace.stayed }).leftOut }),
      ...(endedJobs.length && { endedJobs }),
      ...(news.continued && { continued: hide.leftOut(news.continued) }),
      ...(yield* switchNews(store, status)),
      ...hide.leftOut(yield* saveNews(store, status)),
      ...(agentFiles.length && { agentFilesLeft: agentFiles.map((path) => hide.text(path)) }),
      binding: { ...current, policyRevision: live.policyRevision },
      ...(keep && { keepFolder: keep }),
      grants: ownGrants(live.grants, current.target).map(({ grantId, revision, scope }) => ({
        grantId,
        revision,
        scope,
      })),
      instructions: context.instructions,
      skillIndex: context.skillIndex,
    };
  }, publicResult);

  const returned = Effect.fn("ComputeService.returned")(function* (threadId: ThreadId) {
    const { work, cameAlong, onMachine, switching, takenBack } = (yield* readBinding(
      store,
      threadId,
    )).status;
    const id = onMachine?.workspaceId;
    const hide = hideSavedValues(yield* ports.workspaces.savedValues(threadId));
    const lost = onMachine?.lost && hide.leftOut(onMachine.lost);
    const oneWay = onMachine ? yield* noWayBack(ports, threadId) : null;
    const { startCommit: commit, startBranch: from } =
      (id && (yield* store.workspaces.get(id))?.value) || {};
    return {
      machine: yield* policy.thisMachine,
      ...(cameAlong && { cameAlong }),
      ...(onMachine && { switched: { ...onMachine, ...(lost && { lost }) } }),
      ...(oneWay && { oneWay }),
      // A sandbox that ended unsaved is followed by one that starts from the thread's own branch.
      ...(commit && { start: { commit, ...(from && from !== work?.branch && { branch: from }) } }),
      ...(takenBack && { takenBack }),
      ...(switching?.to === "sandbox" && switching.problem && { problem: switching.problem }),
      ...(work && work.branchState !== "none" && { branch: work.branch }),
    };
  }, publicResult);

  const attach = Effect.fn("ComputeService.attach")(function* (
    actor: ComputeActor,
    { threadId, attachment }: ComputeThreadInput & { readonly attachment: ChatAttachment },
  ) {
    const { status } = yield* readBinding(store, threadId);
    const authority = yield* policy.resolve(actor, threadId);
    const current = yield* checkBound(ports, authority, status.revision);
    const access = workspaceAccess(ports, actor, authority, current, "bind");
    yield* ports.workspaces.attach(access, attachment);
  }, publicResult);

  const prepare = Effect.fn("ComputeController.prepare")(function* (
    actor: ComputeActor,
    input: AnyBind,
    receipt: ComputeReceipt,
  ) {
    const { threadId, target } = input;
    const authority = yield* policy.resolve(actor, threadId);
    const scope = sandboxScope(authority, target, "bind");
    if (!scope) return yield* failure("denied", "grant");
    const previous = yield* replay(store, receipt);
    if (previous?.binding) return { replayed: previous.binding } as const;
    yield* openThread(store, threadId);
    const replace = "snapshotDigest" in input;
    const { status, row } = yield* readBinding(
      store,
      threadId,
      replace ? input.bindingRevision : input.expectedRevision,
    );
    const prior = status.binding;
    const over = prior !== null && (yield* isGone(store, prior));
    const old = prior ? (yield* store.targets.get(prior.target.targetId))?.value : undefined;
    const now = yield* Clock.currentTimeMillis;
    const silent =
      prior !== null &&
      old !== undefined &&
      !("quietSinceMs" in input) &&
      (over ? isGivenUp(old, now) : connectionOf(old, prior.target, now) !== "ready");
    let snapshot: ComputeSnapshotManifest | null = null;
    const digest = replace
      ? input.snapshotDigest
      : "parentSnapshot" in input
        ? input.parentSnapshot
        : null;
    if (digest) {
      snapshot = (yield* required(yield* store.snapshots.get(digest), "digest")).value;
      // The folder can have another path there. Entries name it by its place in the list.
      if (snapshot.bases.length !== scope.roots.length)
        return yield* failure("snapshot_mismatch", "roots");
    }
    if (replace) {
      if (
        !prior ||
        (prior.state !== "bound" && prior.state !== "blocked") ||
        sameTarget(prior.target, target)
      )
        return yield* failure("stale_binding", "workspace");
      // The right to the old sandbox ended with it.
      if (!over && !sandboxScope(authority, prior.target, "replace"))
        return yield* failure("denied", "grant");
      // Not the workspace's latest: a subagent in the same workspace saves its own snapshots.
      if (prior.snapshotDigest !== input.snapshotDigest)
        return yield* "quietSinceMs" in input
          ? failure("busy", "workspace")
          : failure("snapshot_mismatch", "digest");
      if ("quietSinceMs" in input) {
        // Taken back, or ended, which leaves nothing to plan.
        if (over || !status.move || status.move.problem)
          return yield* failure("stale_binding", "workspace");
        if (!(yield* isQuiet(ports, prior, input.quietSinceMs)))
          return yield* failure("busy", "workspace");
      } else if (!over) {
        if (!input.acceptRecoveryGap || actor.kind !== "client")
          return yield* failure("approval_required", "recovery_gap");
        if (status.move && !status.move.problem) return yield* failure("busy", "workspace");
      }
    } else if (
      prior &&
      (prior.snapshotDigest ||
        (!over && (prior.state !== "blocked" || !sameTarget(prior.target, target))))
    ) {
      return yield* failure("busy", "workspace");
    }
    // Binding to the files that are there replaces none of them.
    const fills = !("source" in input && input.source.kind === "worker");
    if (fills && (yield* isTaken(store, threadId, target, scope.roots)))
      return yield* failure("busy", "roots");
    const checked = yield* verifyAccess(
      ports,
      authority,
      target,
      "holdId" in input ? input.holdId : undefined,
    );
    const revision = status.revision + 1;
    const next: ComputeBinding = {
      threadId,
      revision,
      state: "preparing",
      target,
      provider: checked.target.provider,
      environmentId: checked.target.environmentId,
      workspaceId: workspaceId(),
      roots: scope.roots,
      policyRevision: authority.policyRevision,
      snapshotDigest: snapshot?.digest ?? null,
      skillDigest: null,
    };
    const pending: ComputeBindingStatus =
      prior && (replace || over)
        ? { ...status, binding: { ...prior, state: "replacing" } }
        : {
            ...carried(status),
            ...kept(status),
            ...(status.pickedAdapterId && { pickedAdapterId: status.pickedAdapterId }),
            ...(status.ownSandbox && { ownSandbox: true }),
            threadId,
            revision,
            binding: next,
          };
    yield* written(
      row
        ? yield* store.bindings.replace(pending, row.version)
        : yield* store.bindings.insert(pending),
    );
    yield* written(
      yield* store.operations.insert({
        ...receipt,
        target,
        binding: replace || over ? publicStatus(status) : pending,
        ...(actor.kind === "thread" && prior === null ? { ownMove: true } : {}),
      }),
    );
    return {
      preparing: {
        next,
        revision: pending.revision,
        authority,
        receipt,
        snapshot,
        after:
          prior && (over || silent) && (yield* store.workspaces.get(prior.workspaceId)) !== null
            ? status
            : null,
        over,
        silent:
          prior && silent ? { jobs: yield* jobsLeft(store, prior, old?.silentSinceMs) } : null,
        planned: "quietSinceMs" in input,
        fills,
        named: "source" in input,
        ...(status.keptIn && { keptIn: status.keptIn }),
      },
    } satisfies { preparing: Preparing };
  });

  /**
   * One the thread made for itself counts as asking for a sandbox of its own, and joining a shared
   * one ends that. T3 never picks a shared one for a thread that asked.
   */
  const wantsOwn = Effect.fnUntraced(function* (
    { next: { threadId, target }, named }: Preparing,
    before: boolean,
  ) {
    const row = (yield* store.targets.get(target.targetId))?.value;
    if (!row?.unshared && !row?.docker) return before && !named;
    if (before || !row.unshared) return before;
    return (yield* store.operations.ofTarget(target.targetId)).some(
      ({ value }) => value.verb === "create" && value.threadId === threadId && madeByThread(value),
    );
  });

  const publish = Effect.fn("ComputeController.publish")(function* (
    actor: ComputeActor,
    state: Preparing,
    workspace: ComputeWorkspace,
    skillDigest: string | null,
    withUncommitted: boolean,
  ) {
    const { next, revision, receipt, snapshot, after, over, planned, silent } = state;
    const live = yield* policy.resolve(actor, next.threadId);
    yield* openThread(store, next.threadId);
    const { row, status } = yield* readBinding(store, next.threadId, revision);
    if (
      !row ||
      !status.binding ||
      (status.binding.state !== "preparing" && status.binding.state !== "replacing")
    )
      return yield* failure("stale_binding", "workspace");
    if (!sandboxScope(live, next.target, "bind")) return yield* failure("denied", "grant");
    yield* verifyAccess(ports, live, next.target);
    const before = planned ? status : after;
    const saved = snapshot && before ? yield* lastSave(store, before) : null;
    const from = saved ? { savedAtMs: saved.atMs } : {};
    const left = before?.binding && (yield* store.targets.get(before.binding.target.targetId));
    const refsLeft = (snapshot?.refsLeft ?? 0) + (workspace.refsLost ?? 0);
    const leftBehind = snapshot && allLeftOut(snapshot);
    // One that was emptied did not end.
    const lost =
      over &&
      after?.binding &&
      after.binding.emptiedAtMs === undefined &&
      (yield* isLost(store, after.binding));
    const continued = before && {
      ...from,
      ...(lost && { lost }),
      ...(planned && { planned: true as const }),
      ...(silent && { silent }),
      ...(before.binding?.emptiedAtMs !== undefined && { cleared: true as const }),
      atMs: yield* Clock.currentTimeMillis,
      ...(snapshot?.withheldCount && { withheldCount: snapshot.withheldCount }),
      ...(refsLeft && { refsLeft }),
      ...(left?.value.docker && { docker: left.value.docker }),
      ...(leftBehind && { leftOut: leftBehind }),
    };
    const machine = status.onMachine;
    const restored = machine !== undefined && machine.snapshotDigest === snapshot?.digest;
    const { startCommit: commit, startBranch: branch } = workspace;
    const first = !machine && !before && status.switching?.to === "sandbox" && commit;
    const wasOn = status.switching?.wasOn;
    const result: ComputeBindingStatus = {
      ...(snapshot && status.work ? { work: status.work } : carried(status)),
      ...(machine && {
        cameBack: {
          atMs: yield* Clock.currentTimeMillis,
          machine: machine.name,
          branches: [],
          // Until they are here. A restart can come before that.
          commitsLeft: true as const,
          ...(restored && { restored: true as const }),
          ...(restored && refsLeft && { refsLeft }),
        },
      }),
      ...(first && {
        cameBack: {
          atMs: yield* Clock.currentTimeMillis,
          machine: yield* policy.thisMachine,
          branches: [],
          started: {
            commit,
            ...(branch && { branch }),
            ...(wasOn && wasOn !== branch && { wasOn }),
            ...(!withUncommitted
              ? { uncommitted: "stayed" as const }
              : workspace.changesFrom && {
                  uncommitted: workspace.changesOwn ? ("own" as const) : ("shared" as const),
                }),
          },
        },
      }),
      ...(machine?.snapshotDigest && !restored && { onMachine: machine }),
      ...(status.keptIn && { keptIn: status.keptIn }),
      ...from,
      ...(continued && { continued }),
      ...(status.pickedAdapterId && { pickedAdapterId: status.pickedAdapterId }),
      ...((yield* wantsOwn(state, status.ownSandbox === true)) && { ownSandbox: true }),
      threadId: next.threadId,
      revision: next.revision,
      binding: { ...next, state: "bound", skillDigest, snapshotDigest: workspace.snapshotDigest },
    };
    yield* written(yield* store.workspaces.insert(workspace));
    yield* written(yield* store.bindings.replace(result, row.version));
    yield* updateReceipt(store, receipt.operationId, { state: "succeeded", binding: result });
    return result;
  });

  const bindOrReplace = Effect.fn("ComputeController.bindOrReplace")(function* (
    actor: ComputeActor,
    input: AnyBind,
  ) {
    const initial = yield* policy.resolve(actor, input.threadId);
    const receipt = yield* newReceipt(
      initial.namespace,
      "snapshotDigest" in input ? "replace" : "bind",
      input,
    );
    if (!(yield* replay(store, receipt))) yield* refresh(ports, initial);
    return yield* Effect.acquireUseRelease(
      store.transaction(prepare(actor, input, receipt)).pipe(announce(input.threadId)),
      Effect.fnUntraced(function* (result) {
        if ("replayed" in result) return result.replayed;
        const state = result.preparing;
        const { authority, next, revision, snapshot } = state;
        // The worker hears of the new revision only once it is published. It refuses older ones
        // from then on, and after a failed move the thread is still at the old one.
        const access = workspaceAccess(ports, actor, authority, { ...next, revision }, "bind");
        // Binding to the files that are there replaces none of them. A job sent later is refused
        // while the thread moves.
        if (!("source" in input && input.source.kind === "worker"))
          yield* files
            .keep(actor, authority, { ...next, revision }, "bind")
            .pipe(files.alone(next));
        const workspace =
          "source" in input
            ? yield* ports.workspaces.prepare(
                access,
                input.source,
                "uncommitted" in input ? input.uncommitted : undefined,
                state.keptIn,
              )
            : snapshot
              ? yield* ports.workspaces.restore(access, snapshot, state.keptIn)
              : yield* failure("snapshot_mismatch", "digest");
        if (
          !matchesWorkspace(next, workspace) ||
          (snapshot && snapshot.digest !== workspace.snapshotDigest) ||
          // The sandbox it would leave still has them.
          (state.planned && workspace.refsLost)
        )
          return yield* failure("snapshot_mismatch", "workspace");
        const context = yield* ports.workspaces.context(access, next);
        const { changesFrom: _, changesOwn: __, ...rest } = workspace;
        const parentSnapshot =
          "parentSnapshot" in input && !input.own ? input.parentSnapshot : undefined;
        // What was another thread's own work there is not this one's.
        const filled = parentSnapshot ? { ...rest, parentSnapshot } : workspace;
        return yield* store.transaction(
          publish(
            actor,
            state,
            filled,
            context.skillDigest,
            "uncommitted" in input && input.uncommitted !== undefined,
          ),
        );
      }, publicResult),
      (result, exit) => {
        if ("replayed" in result || Exit.isSuccess(exit)) return Effect.void;
        const error = Option.getOrElse(Exit.findErrorOption(exit), () =>
          failure("unavailable", "workspace"),
        );
        const { next, fills } = result.preparing;
        return store
          .transaction(abandon(store, receipt.operationId, error))
          .pipe(Effect.flatMap((over) => (over && fills ? emptyLater(next, true) : Effect.void)));
      },
      // Again once it is over, since a failed bind leaves the thread unbound.
    ).pipe(announce(input.threadId));
  }, publicResult);

  /** Fails while work is known to run, which a person stops first. */
  const checkIdle = Effect.fnUntraced(function* (
    threadId: ThreadId,
    over: Effect.Success<ReturnType<typeof notRunning>>,
  ) {
    const running = yield* withoutByUser(store, yield* store.jobs.forThread(threadId));
    if (running.some(({ value }) => !over.has(value.jobId)) || (yield* isSending(store, threadId)))
      return yield* failure("busy", "job");
  });
  /** A child at work there too would go on in files the thread no longer has. */
  const anyoneAtWork = Effect.fnUntraced(function* (threadId: ThreadId) {
    return (yield* policy.inTurn(threadId)) || (yield* policy.childrenAtWork(threadId)).length > 0;
  });
  const mayLeave = Effect.fn("ComputeController.mayLeave")(function* (threadId: ThreadId) {
    if (yield* anyoneAtWork(threadId)) return yield* failure("busy", "job");
    yield* checkIdle(threadId, yield* notRunning(yield* store.jobs.forThread(threadId)));
  });

  const leave = Effect.fn("ComputeController.leave")(function* (
    actor: ComputeActor,
    input: ComputeUnbindInput,
    {
      switched,
      cameAlong,
      arrived,
    }: {
      /** For a switch, unless that was taken back meanwhile. */
      readonly switched?: {
        readonly id: string;
        readonly record: Omit<ComputeOnMachine, "snapshotDigest" | "workspaceId" | "savedAtMs">;
      };
      readonly cameAlong?: ComputeBindingStatus["cameAlong"];
      /** Fails if the thread has worked on since that save and that run. */
      readonly arrived?: {
        readonly digest: ComputeDigest;
        readonly attemptId: RunAttemptId | undefined;
      };
    } = {},
  ) {
    const { threadId, bindingRevision } = input;
    const authority = yield* policy.resolve(actor, threadId);
    const receipt = yield* newReceipt(authority.namespace, "unbind", input);
    const over = yield* notRunning(yield* store.jobs.forThread(threadId));
    const { result, unneeded } = yield* store
      .transaction(
        Effect.gen(function* () {
          const old = yield* replay(store, receipt);
          if (old?.binding) return { result: old.binding, unneeded: null };
          const { row, status } = yield* readBinding(store, threadId, bindingRevision);
          if (!row || !status.binding) return yield* failure("stale_binding", "workspace");
          if (switched && status.switching?.clientRequestId !== switched.id)
            return yield* failure("stale_binding", "workspace");
          if (arrived) {
            if (yield* anyoneAtWork(threadId)) return yield* failure("busy", "job");
            const last = (yield* store.runs.latest(threadId))?.value.attemptId;
            if (status.binding.snapshotDigest !== arrived.digest || last !== arrived.attemptId)
              return yield* failure("busy", "workspace");
          }
          yield* checkIdle(threadId, over);
          yield* releaseThread(store, threadId);
          const { snapshotDigest, workspaceId } = status.binding;
          const savedAtMs = (yield* lastSave(store, status))?.atMs;
          const last = snapshotDigest && (yield* store.snapshots.get(snapshotDigest))?.value;
          const keptIn = last && last.kept?.threadId === threadId ? last.digest : status.keptIn;
          const result: ComputeBindingStatus = {
            ...carried(status),
            ...(cameAlong && { cameAlong }),
            ...(keptIn && { keptIn }),
            // A sandbox that never got those files leaves them for the next one.
            ...(!switched && status.onMachine && { onMachine: status.onMachine }),
            // The next sandbox is still the thread's own choice.
            ...((switched || status.onMachine) &&
              status.pickedAdapterId && { pickedAdapterId: status.pickedAdapterId }),
            ...(status.ownSandbox && { ownSandbox: true }),
            ...(switched && {
              onMachine: {
                ...switched.record,
                workspaceId,
                ...(snapshotDigest && { snapshotDigest }),
                ...(savedAtMs !== undefined && { savedAtMs }),
              },
            }),
            threadId,
            revision: bindingRevision + 1,
            binding: null,
          };
          yield* written(yield* store.bindings.replace(result, row.version));
          yield* written(
            yield* store.operations.insert({ ...receipt, state: "succeeded", binding: result }),
          );
          const others = (yield* store.bindings.forTarget(status.binding.target.targetId)).some(
            ({ value }) => value.binding?.workspaceId !== workspaceId,
          );
          // After a switch the thread keeps its save, so the threads that go on there get the room.
          // After a return the folder may hold the only copy of what didn't come along.
          return { result, unneeded: others && switched ? status.binding : null };
        }),
      )
      .pipe(announce(threadId));
    if (unneeded) yield* emptyLater(unneeded);
    return result;
  }, publicResult);

  /** What an earlier `leave` with the same request answered. */
  const left = Effect.fn("ComputeController.left")(function* (
    actor: ComputeActor,
    input: ComputeUnbindInput,
  ) {
    const { namespace } = yield* policy.resolve(actor, input.threadId);
    const receipt = yield* newReceipt(namespace, "unbind", input);
    return (yield* replay(store, receipt))?.binding ?? null;
  });

  const unbind = (actor: ComputeActor, input: ComputeUnbindInput) =>
    actor.kind === "client" ? leave(actor, input) : Effect.fail(failure("denied", "permission"));

  return {
    bound,
    hasDocker,
    working,
    onBindingChange,
    binding,
    authority,
    authorized,
    savedValues,
    hideSavedValues: hideFound,
    session,
    returned,
    attach,
    bind: bindOrReplace,
    startFromParent: bindOrReplace,
    replace: bindOrReplace,
    moveTo: bindOrReplace,
    leave,
    left,
    mayLeave,
    unbind,
  };
}
