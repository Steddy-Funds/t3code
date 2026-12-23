import type {
  ComputeDigest,
  ComputeRun,
  ComputeRunAttempt,
  ComputeRunInput,
  ComputeRunKept,
  ComputeRunRecord,
  ComputeSnapshotManifest,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import { failure, lineage, publicResult, readBinding, required, sameTarget } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { checkBound, isAmongOthers, workspaceAccess } from "./WorkspaceAccess.ts";

/** How many runs an agent's list holds at a time. */
export const RUNS_AT_A_TIME = 50;

export interface ComputeRunsInput {
  readonly threadId: ThreadId;
  /** Only runs that started before this. */
  readonly beforeMs?: number;
}

export interface ComputeRunFileInput {
  readonly threadId: ThreadId;
  readonly attemptId: RunAttemptId;
  readonly file: "log" | "instructions";
}

export type ComputeRunSource =
  | { readonly commit: string }
  | { readonly snapshotDigest: ComputeDigest }
  /** The files are no longer kept. They were changes on this commit. */
  | { readonly removedFrom: string };

export interface ComputeRunOpenInput extends ComputeRunFileInput {
  readonly runId: RunId;
}

/** Where the agent that asked can read the file, or why it can't. */
export type ComputeRunOpened =
  | { readonly path: string }
  | { readonly problem: "rights" | "running" | "removed" | "shared" };

/** A sandbox's first snapshot is made from the project's commit. Later ones count up from it. */
const importedCommit = ({ revision, bases }: ComputeSnapshotManifest) =>
  revision === 1 ? bases[0]?.commit : null;

const reachedAgent = ({ outcome }: ComputeRunRecord) =>
  outcome !== "admitted" && outcome !== "denied";

/** A child, a guest's thread, a linked server's or one with fewer rights is none. */
const isOwnFull = (actor: ComputeActor, authority: ComputeAuthority) =>
  actor.kind === "thread" &&
  authority.own === true &&
  authority.runtimeMode === "full-access" &&
  authority.interactionMode === "default";

/** What ran in sandboxes, for the people who operate the thread and for its own agents. */
export function runs(ports: ControllerPorts) {
  const { environmentId, store, policy, workspaces } = ports;
  /**
   * An agent reads the runs of its thread and of the threads that do a task for it. One of the
   * user's own threads with full access reads those of every thread here.
   */
  const mayRead = Effect.fnUntraced(function* (actor: ComputeActor, threadId: ThreadId) {
    if (actor.kind === "client") {
      if (!actor.scopes.includes("orchestration:operate"))
        return yield* failure("denied", "permission");
      return yield* policy.resolve(actor, threadId);
    }
    const authority = yield* policy.resolve(actor, actor.threadId);
    if (
      !isOwnFull(actor, authority) &&
      !(yield* lineage(store, threadId, "fork")).has(actor.threadId)
    )
      return yield* failure("denied", "permission");
    return authority;
  });

  const kept = (file: { readonly sizeBytes: number } | null): ComputeRunKept =>
    file ? { sizeBytes: file.sizeBytes } : "removed";

  const snapshotOf = Effect.fnUntraced(function* ({ snapshotDigest }: ComputeRunRecord) {
    return snapshotDigest ? (yield* store.snapshots.get(snapshotDigest))?.value : undefined;
  });

  const filesOf = Effect.fnUntraced(function* (record: ComputeRunRecord) {
    const snapshot = yield* snapshotOf(record);
    if (!snapshot) return null;
    const withheld = {
      ...(snapshot.leftOut && { leftOut: snapshot.leftOut }),
      withheld: snapshot.withheld.slice(0, 100),
      withheldCount: snapshot.withheldCount,
    };
    const commit = importedCommit(snapshot);
    if (commit) return { kind: "commit" as const, commit, ...withheld };
    const sizeBytes = yield* workspaces.keptBytes(snapshot);
    return {
      kind: "saved" as const,
      savedAtMs: snapshot.verifiedAtMs,
      changed: snapshot.entries.length,
      ...withheld,
      contents: kept(sizeBytes === null ? null : { sizeBytes }),
    };
  });

  const attemptOf = Effect.fnUntraced(function* (
    record: ComputeRunRecord,
  ): Effect.fn.Return<ComputeRunAttempt, Effect.Error<ReturnType<typeof filesOf>>> {
    const target = (yield* store.targets.get(record.target.targetId))?.value;
    const grants = yield* Effect.forEach(record.policy.grantRevisions, ({ grantId }) =>
      store.grants.get(grantId),
    );
    const jobs = yield* Effect.forEach(record.jobs, (id) => store.jobs.get(id));
    return {
      ...record,
      ...(target && sameTarget(target, record.target) && { sandboxName: target.name }),
      ...(target?.environmentId === environmentId && { machineName: yield* policy.thisMachine }),
      files: yield* filesOf(record),
      grants: grants.flatMap((grant) => (grant ? [grant.value.scope] : [])),
      jobs: jobs.flatMap((job) => {
        if (!job) return [];
        const { jobId, kind, state, startedAtMs, exit } = job.value;
        return [{ jobId, kind, state, startedAtMs, endedAtMs: exit?.confirmedAtMs ?? null }];
      }),
      ...(record.instructionsDigest && {
        instructions: kept(yield* workspaces.runFile(record, "instructions")),
      }),
      ...(reachedAgent(record) && { log: kept(yield* workspaces.runFile(record, "log")) }),
    };
  });

  return {
    run: Effect.fn("ComputeService.run")(function* (
      actor: ComputeActor,
      { threadId, runId }: ComputeRunInput,
    ): Effect.fn.Return<ComputeRun, Effect.Error<ReturnType<typeof attemptOf>>> {
      yield* mayRead(actor, threadId);
      const records = yield* store.runs.attempts(threadId, runId);
      if (!records.length) return yield* failure("not_found");
      return {
        threadId,
        runId,
        attempts: yield* Effect.forEach(records, ({ value }) => attemptOf(value)),
      };
    }, publicResult),
    /** The newest first, with those of the threads that do a task for this one. */
    runs: Effect.fn("ComputeService.runs")(function* (
      actor: ComputeActor,
      { threadId, beforeMs = Number.MAX_SAFE_INTEGER }: ComputeRunsInput,
    ) {
      yield* mayRead(actor, threadId);
      const rows = yield* store.runs.family(threadId, beforeMs, RUNS_AT_A_TIME);
      return rows.map(({ value }) => value);
    }, publicResult),
    /** What the run was asked, for an agent that reads it or starts from it. */
    runRequest: Effect.fn("ComputeService.runRequest")(function* (
      actor: ComputeActor,
      run: ComputeRunInput,
    ) {
      yield* mayRead(actor, run.threadId);
      if (!(yield* store.runs.attempts(run.threadId, run.runId)).length)
        return yield* failure("not_found");
      return yield* policy.runRequest(run);
    }, publicResult),
    /** What a new sandbox needs to start the way this run last did. */
    runSource: Effect.fn("ComputeService.runSource")(function* ({
      threadId,
      runId,
    }: ComputeRunInput): Effect.fn.Return<
      ComputeRunSource,
      Effect.Error<ReturnType<typeof filesOf>>
    > {
      const [newest] = yield* store.runs.attempts(threadId, runId);
      const { value: record } = yield* required(newest ?? null);
      const snapshot = yield* snapshotOf(record);
      if (snapshot && (yield* workspaces.keptBytes(snapshot)) !== null)
        return { snapshotDigest: snapshot.digest };
      const commit = snapshot && importedCommit(snapshot);
      if (commit) return { commit };
      const removedFrom = snapshot?.bases[0]?.commit;
      return removedFrom ? { removedFrom } : yield* failure("not_found", "digest");
    }, publicResult),
    /** Puts a file where the agent that asks can read it. A log may hold a key a command printed. */
    openRunFile: Effect.fn("ComputeService.openRunFile")(function* (
      actor: ComputeActor,
      { threadId, runId, attemptId, file }: ComputeRunOpenInput,
    ): Effect.fn.Return<ComputeRunOpened, Effect.Error<ReturnType<typeof filesOf>>> {
      const authority = yield* mayRead(actor, threadId);
      if (actor.kind !== "thread" || !isOwnFull(actor, authority)) return { problem: "rights" };
      const { value: record } = yield* required(
        (yield* store.runs.attempts(threadId, runId)).find(
          ({ value }) => value.attemptId === attemptId,
        ) ?? null,
      );
      const found = yield* workspaces.runFile(record, file);
      if (!found) return { problem: "removed" };
      const { status } = yield* readBinding(store, actor.threadId);
      if (!status.binding) return { path: found.path };
      // A name in a sandbox stands for one content, and this one still grows.
      if (file === "log" && record.endedAtMs === null) return { problem: "running" };
      const binding = yield* checkBound(ports, authority, status.revision);
      if (yield* isAmongOthers(store, binding)) return { problem: "shared" };
      const access = workspaceAccess(ports, actor, authority, binding, "bind");
      return { path: yield* workspaces.attachRunFile(access, record, file) };
    }, publicResult),
    /** A file to download. Whoever gets its path may read it. */
    runFile: Effect.fn("ComputeService.runFile")(function* (
      actor: ComputeActor,
      { threadId, attemptId, file }: ComputeRunFileInput,
    ) {
      yield* mayRead(actor, threadId);
      const { value: record } = yield* required(yield* store.runs.get(attemptId));
      if (record.threadId !== threadId) return yield* failure("denied", "permission");
      const found = yield* workspaces.runFile(record, file);
      if (!found) return yield* failure("not_found", "digest");
      const started = DateTime.formatIso(DateTime.makeUnsafe(record.startedAtMs));
      const name = `sandbox-run-${started.slice(0, 19).replaceAll(":", "-")}`;
      return {
        path: found.path,
        fileName: file === "log" ? `${name}.jsonl` : `${name}-instructions.md`,
      };
    }, publicResult),
  };
}
