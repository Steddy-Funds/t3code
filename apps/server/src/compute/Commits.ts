import type {
  ComputeCommits,
  ComputeCommitsInput,
  ComputeDigest,
  ComputeWork,
  ComputeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeBringRequest, ComputeCommitsRequest } from "./ComputePorts.ts";
import { failure, fingerprint, publicResult, readBinding, required, written } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { checkBound, hidesFrom, isGone, workspaceAccess } from "./WorkspaceAccess.ts";

type Bound = Pick<ComputeCommitsInput, "threadId" | "bindingRevision">;

/** `own`, or the name beside it that the server chose because `own` was taken. */
const isOwn = (branch: string, own: string) =>
  branch === own || (branch.startsWith(`${own}-`) && /^\d+$/.test(branch.slice(own.length + 1)));

export function commitsOut(
  ports: ControllerPorts,
  lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore,
) {
  const { store, policy, workspaces } = ports;

  /** Until its first commits come out, the name follows the thread's title. */
  const ownBranch = (threadId: ThreadId, work: ComputeWork | undefined, name?: string) =>
    work?.named ? Effect.succeed(work.branch) : workspaces.branchName(threadId, name);

  const read = Effect.fn("ComputeController.readCommits")(function* (
    actor: ComputeActor,
    input: ComputeCommitsRequest,
  ) {
    const { threadId, bindingRevision, branch } = input;
    const authority = yield* policy.resolve(actor, threadId);
    const person = actor.kind === "client";
    if (!person && branch && !branch.startsWith("t3/"))
      return yield* failure("denied", "permission");
    // An agent at work must hear that its newest commits are out of reach.
    const orSaved = person || input.orSaved === true;
    const saved = Effect.fnUntraced(function* (digest: ComputeDigest | null) {
      const { value } = yield* required(
        digest ? yield* store.snapshots.get(digest) : null,
        "digest",
      );
      return yield* workspaces.commits(value, input);
    });
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    if (input.saved) return yield* saved(status.binding?.snapshotDigest ?? null);
    if (orSaved && status.binding && (yield* isGone(store, status.binding)))
      return yield* saved(status.binding.snapshotDigest);
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const access = workspaceAccess(ports, actor, authority, binding, "capture");
    return yield* lockOf(binding.workspaceId)
      .withPermit(workspaces.commits(access, input))
      .pipe(
        Effect.catchIf(
          // The sandbox may have made the commit. A second one from the save would not build on it.
          (error) =>
            orSaved &&
            input.message === undefined &&
            error.code === "unavailable" &&
            error.reason !== "storage",
          () => saved(binding.snapshotDigest),
        ),
      );
  });

  const save = Effect.fn("ComputeController.saveWork")(function* (
    { threadId, bindingRevision }: Bound,
    /** The settled name this one replaces. */
    before: string | undefined,
    branch: string,
    found: Pick<ComputeCommits, "commits" | "problems" | "uncommitted">,
    brought: boolean,
  ) {
    // Refused commits are not always counted, but there are some.
    const refused = found.problems.length && (found.problems[0]?.count ?? 1);
    const seen: ComputeWork = {
      newCommits: found.commits.length || refused,
      uncommitted: found.uncommitted,
      branch,
      ...(yield* workspaces.branch(threadId, branch)),
    };
    yield* store.transaction(
      Effect.gen(function* () {
        const { row, status } = yield* readBinding(store, threadId, bindingRevision);
        const kept = status.work?.named ? status.work.branch : undefined;
        // Commits came out while this ran, and settled another name.
        if (!row || (kept && kept !== branch && kept !== before)) return;
        const work: ComputeWork = { ...seen, ...(brought || kept ? { named: true } : {}) };
        if (status.work && fingerprint(work) === fingerprint(status.work)) return;
        yield* written(yield* store.bindings.replace({ ...status, work }, row.version));
      }),
    );
  });

  const commits = Effect.fn("ComputeService.commits")(function* (
    actor: ComputeActor,
    { branch, ...input }: ComputeCommitsInput,
  ) {
    const { status } = yield* readBinding(store, input.threadId, input.bindingRevision);
    const own = yield* ownBranch(input.threadId, status.work);
    const typed = branch === undefined || branch === own ? {} : { branch };
    const replacesWith = status.binding?.snapshotDigest;
    const asked = { ...input, ...typed, own, ...(replacesWith && { replacesWith }) };
    const found = yield* read(actor, { ...asked, apply: false });
    const shown = (yield* hidesFrom(ports, actor, input.threadId)).commits(found);
    if (!found.applied) return shown;
    const { branchState } = yield* workspaces.branch(input.threadId, found.branch);
    return { ...shown, pushed: branchState === "pushed" };
  }, publicResult);

  const bringCommits = Effect.fn("ComputeService.bringCommits")(function* (
    actor: ComputeActor,
    {
      threadId,
      bindingRevision,
      expectedHead,
      orSaved,
      saved,
      uncommitted,
      branch,
      name,
      push,
      message,
    }: ComputeBringRequest,
  ) {
    const bound = { threadId, bindingRevision };
    // It would take what an agent there has half done, and move `HEAD` under it.
    if (
      message !== undefined &&
      ((yield* policy.inTurn(threadId)) || (yield* policy.childrenAtWork(threadId)).length)
    )
      return yield* failure("busy", "job");
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    const own = yield* ownBranch(threadId, status.work, name);
    const typed = branch === undefined || branch === own ? undefined : branch;
    // A branch that was there before, or a second one a person names, stays theirs.
    const mine =
      typed === undefined ||
      isOwn(typed, own) ||
      (!status.work?.named && (yield* workspaces.branch(threadId, typed)).branchState === "none");
    const found = yield* read(actor, {
      ...bound,
      own,
      apply: true,
      ...(typed === undefined ? {} : { branch: typed }),
      ...(expectedHead === undefined ? {} : { expectedHead }),
      ...(orSaved === undefined ? {} : { orSaved }),
      ...(saved === undefined ? {} : { saved }),
      ...(uncommitted === undefined ? {} : { uncommitted }),
      ...(message === undefined ? {} : { message }),
    });
    const hide = yield* hidesFrom(ports, actor, threadId);
    if (!found.applied) return hide.commits(found);
    const note = (before: string | undefined) =>
      mine ? save(bound, before, found.branch, { ...found, commits: [] }, true) : Effect.void;
    // The name is settled before a push that can take minutes.
    yield* note(status.work?.named && own);
    if (!push) return hide.commits(found);
    const pushed = yield* workspaces.push(threadId, found);
    yield* note(found.branch);
    return hide.commits({ ...found, ...pushed });
  }, publicResult);

  /** Keeps what the binding says of the thread's commits current. */
  const noteWork = Effect.fn("ComputeController.noteWork")(function* (
    actor: ComputeActor,
    { threadId, bindingRevision }: Bound,
  ) {
    const bound = { threadId, bindingRevision };
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    const own = yield* ownBranch(threadId, status.work);
    const found = yield* read(actor, { ...bound, own, apply: false });
    yield* save(bound, undefined, own, found, false);
  }, publicResult);

  return { commits, bringCommits, noteWork, readCommits: read };
}
