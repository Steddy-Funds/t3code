import {
  COMPUTE_MACHINE,
  ComputeAdapterId,
  ComputeFailure,
  ComputeGrantId,
  ComputeOperationId,
  isRuntimeModeAbove,
  type ComputeBindingStatus,
  type ComputeDelegation,
  type ComputeFailureCode,
  type ComputeFailureReason,
  type ComputeGrant,
  type ComputeGrantScope,
  type ComputeHold,
  type ComputeOutOfMemory,
  ComputeProviderInstanceId,
  type ComputeSandboxPermission,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ComputeWork,
  type ComputeWorkspaceId,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The controller and the standalone worker share synchronous envelope digests.
import * as NodeCrypto from "node:crypto";

import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeReceipt, ComputeReceiptKey } from "./ComputeReceipt.ts";
import type { ComputeStore, ComputeStoreError, Stored } from "./ComputeStore.ts";

export type Store = ComputeStore["Service"];

/** The thread's branches in the project, the newest first. */
export const ownBranches = (work: ComputeWork): readonly string[] => [
  work.branch,
  ...(work.earlier ?? []).toReversed(),
];

/** How long a listing may still say `running` after a stop, before the stop has failed. */
export const STOP_FAILED_MS = 5 * 60_000;

export const failure = (code: ComputeFailureCode, reason?: ComputeFailureReason) =>
  new ComputeFailure({ code, ...(reason === undefined ? {} : { reason }) });

export const isFailure = Schema.is(ComputeFailure);

export const publicResult = <A, R>(
  effect: Effect.Effect<A, ComputeStoreError | ComputeFailure, R>,
) =>
  effect.pipe(
    Effect.mapError((error) =>
      error._tag === "ComputeFailure" ? error : failure("unavailable", "storage"),
    ),
  );

export const written = (result: boolean) =>
  result ? Effect.void : Effect.fail(failure("busy", "storage"));

/** The same sandbox with another end, and its price held until then. */
export const endingAt = <A extends Pick<ComputeSandboxTarget, "expiresAtMs" | "cost">>(
  sandbox: A,
  expiresAtMs: number,
) => ({
  ...sandbox,
  expiresAtMs,
  cost:
    sandbox.cost.kind === "unknown" ? sandbox.cost : { ...sandbox.cost, validUntilMs: expiresAtMs },
});

export const required = <A>(row: Stored<A> | null, reason?: ComputeFailureReason) =>
  row === null ? Effect.fail(failure("not_found", reason)) : Effect.succeed(row);

export const admin = (actor: ComputeActor) =>
  actor.kind === "client" && actor.scopes.includes("compute:admin")
    ? Effect.succeed(actor)
    : Effect.fail(failure("denied", "permission"));

export const sameTarget = (a: ComputeTargetRef, b: ComputeTargetRef) =>
  a.targetId === b.targetId && a.generation === b.generation;

export const ref = ({ targetId, generation }: ComputeTargetRef): ComputeTargetRef => ({
  targetId,
  generation,
});

export const digest = (data: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export const fingerprint = (value: unknown) =>
  digest(
    JSON.stringify(value, (_key: string, item: unknown): unknown =>
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : item,
    ),
  );

/** How much of each stream an agent gets: of a command that still runs, and at most. */
export const OUTPUT_CHARS = 8_000;
export const MAX_OUTPUT_CHARS = 20_000;

export function outOfMemoryText({ limit, process: picked }: ComputeOutOfMemory) {
  const size = limit && `${(limit.bytes / 2 ** 30).toFixed(1)} GB of memory`;
  const why = {
    job: `it needed more than the ${size} it may use`,
    jobs: `all jobs in this sandbox together needed more than the ${size} they may use`,
    sandbox: `the sandbox used up all its ${size}`,
  };
  return `${limit ? why[limit.of] : "it ran out of memory"}.${picked ? ` The system picked the process "${picked}" and ended the whole job with it.` : ""}`;
}

/** Names a new adapter. Everywhere else its id is opaque. */
export const newAdapterId = (instanceId: ComputeProviderInstanceId, environmentId: EnvironmentId) =>
  ComputeAdapterId.make(`${instanceId}:${environmentId}`);

/** A folder of its own for a person's command, beside the thread's and so in the same home. */
export const commandRoot = (root: string, workspaceId: ComputeWorkspaceId) =>
  `${root}-command-${fingerprint(workspaceId).slice(0, 8)}`;

/** The one adapter that a linked machine knows of all that this one lends. */
export const lentAdapterId = (environmentId: EnvironmentId) =>
  newAdapterId(ComputeProviderInstanceId.make(COMPUTE_MACHINE), environmentId);

/** A link that a person has to confirm before what was added over the earlier one uses it. */
export const isOtherLink = (
  now: string,
  before: string,
  renews: (now: string, before: string) => boolean,
) => now !== before && !renews(now, before);

export const operationId = () => ComputeOperationId.make(NodeCrypto.randomUUID());

export const sandboxScope = (
  authority: Pick<ComputeAuthority, "grants">,
  target: ComputeTargetRef,
  permission: ComputeSandboxPermission,
) =>
  authority.grants
    .map((g) => g.scope)
    .find(
      (scope): scope is Extract<ComputeGrantScope, { kind: "sandbox" }> =>
        scope.kind === "sandbox" &&
        sameTarget(scope.target, target) &&
        scope.operations.includes(permission),
    );

/** Whether an agent may do everything in its own sandbox. Only full access also reaches machines. */
export const mayRunInSandbox = ({
  runtimeMode,
  interactionMode,
}: Pick<ComputeAuthority, "runtimeMode" | "interactionMode">) =>
  interactionMode === "default" && !isRuntimeModeAbove("auto", runtimeMode);

const SHARED = "shared:";
export const sharedGrantId = (createdBy: string) => ComputeGrantId.make(SHARED + createdBy);
/** Whether a right is to a sandbox that the setting made for another thread. It is never stored. */
export const isShared = ({ grantId }: Pick<ComputeGrant, "grantId">) => grantId.startsWith(SHARED);

/** Gives a right by the setting. */
export const SETTING = "setting";
const LINKED = "link:";
/** Gives the same to a thread that came over a link, for as long as that link is allowed. */
export const linkIssuer = (link: string) => LINKED + link;
export const linkOfIssuer = ({ issuer }: Pick<ComputeGrant, "issuer">) =>
  issuer.startsWith(LINKED) ? issuer.slice(LINKED.length) : null;
/** Whether nobody was asked for a right. */
export const isUnasked = (grant: Pick<ComputeGrant, "issuer">) =>
  grant.issuer === SETTING || linkOfIssuer(grant) !== null;

/** The stored right behind one to a shared sandbox: that of the thread it was made for. */
export const storedGrantId = (id: ComputeGrantId) =>
  id.startsWith(SHARED) ? ComputeGrantId.make(id.slice(SHARED.length)) : id;

/** Without the sandboxes a thread could use as well, unless it works in one of them. */
export const ownGrants = (
  grants: readonly ComputeGrant[],
  target: ComputeTargetRef | null | undefined,
) =>
  grants.filter(
    (grant) =>
      !isShared(grant) ||
      (target && grant.scope.kind === "sandbox" && sameTarget(grant.scope.target, target)),
  );

/**
 * Whether a reservation of a whole sandbox lets a thread in: its own, that of a thread above it, or
 * the one that came with a sandbox it shares.
 */
export const admits = (
  { threadId, operationId }: ComputeHold,
  holders: ReadonlySet<ThreadId>,
  grants: readonly ComputeGrant[],
) => holders.has(threadId) || grants.some((g) => g.grantId === sharedGrantId(operationId));

export const readBinding = Effect.fn("ComputeController.readBinding")(function* (
  store: Store,
  threadId: ThreadId,
  revision?: number,
) {
  const row = yield* store.bindings.get(threadId);
  const status: ComputeBindingStatus = row?.value ?? { threadId, revision: 0, binding: null };
  if (revision !== undefined && revision !== status.revision)
    return yield* failure("stale_binding");
  return { status, row };
});

/** What anyone but T3 may see of a binding's record. */
export const publicStatus = ({
  untold: _,
  committedAtMs: __,
  listed: ___,
  keptIn: ____,
  ...status
}: ComputeBindingStatus): ComputeBindingStatus => status;
/**
 * Boat's agent walks and stores every new file on the main disk, for minutes after an install and
 * with gigabytes of memory. It leaves `/var/cache` out, and what is on another disk.
 */
export const OWN_DISK = "/var/cache/t3";
const HOMES = { main: "/home", own: `${OWN_DISK}/home` };

/**
 * Where a thread works in a sandbox that T3 made. The home folder names the account that its
 * commands run as, so no other thread there may have the same.
 */
export const threadRoot = (
  threadId: ThreadId,
  { ownDisk }: Pick<ComputeSandboxTarget, "ownDisk"> = {},
) => `${ownDisk ? HOMES.own : HOMES.main}/t3-${fingerprint(threadId).slice(0, 8)}/project`;

/**
 * The account whose home a path is in. Sandboxes from before threads had one each have `t3-job` for
 * all.
 */
export const homeOf = (path: string) => {
  const [, home, name] =
    /^((?:\/home|\/var\/cache\/t3\/home)\/(t3-(?:job|[0-9a-f]{8})))\/./.exec(path) ?? [];
  return home && name ? { home, name, shared: name === "t3-job" } : null;
};

/**
 * The folder beside a thread's project whose files outlast the sandbox. Only in a home of the
 * thread's own, since no other thread may read it.
 */
export const keepFolder = (root: string) => {
  const [, home] = /^(.*\/t3-[0-9a-f]{8})\/project$/.exec(root) ?? [];
  return home === undefined ? null : `${home}/keep`;
};

/** Begins the request id of every sandbox T3 makes for a thread by itself. */
export const START = "start:";

/** The thread it does a task for. A fork works for the user, as any thread of theirs. */
export const taskParent = Effect.fn("ComputeController.taskParent")(function* (
  store: Store,
  threadId: ThreadId,
) {
  const edge = (yield* store.delegations.get(threadId))?.value;
  return edge && !edge.fork ? edge.parentThreadId : null;
});

/** The thread and every thread above it, or only up to the fork or thread it works for. */
export const lineage = Effect.fn("ComputeController.lineage")(function* (
  store: Store,
  threadId: ThreadId,
  upTo: "root" | "fork" = "root",
) {
  const seen = new Set<ThreadId>();
  let id: ThreadId | undefined = threadId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const edge: ComputeDelegation | undefined = (yield* store.delegations.get(id))?.value;
    id = upTo === "fork" && edge?.fork ? undefined : edge?.parentThreadId;
  }
  return seen;
});

/**
 * The provider a person picked for the thread. It has its own from the start, as its parent's was
 * then, and only a person's press changes it.
 */
export const pickedProvider = Effect.fn("ComputeController.pickedProvider")(function* (
  store: Store,
  threadId: ThreadId,
) {
  return (yield* readBinding(store, threadId)).status.pickedAdapterId ?? null;
});

export const pickProvider = Effect.fn("ComputeController.pickProvider")(function* (
  store: Store,
  threadId: ThreadId,
  pickedAdapterId: ComputeAdapterId,
  revision?: number,
) {
  const { row, status } = yield* readBinding(store, threadId, revision);
  const next: ComputeBindingStatus = { ...status, pickedAdapterId };
  yield* written(
    yield* row ? store.bindings.replace(next, row.version) : store.bindings.insert(next),
  );
  return next;
});

/**
 * Says whether the thread wants its sandbox for itself. One that had a sandbox can have in its files
 * what was to stay apart, so it keeps that wish.
 */
export const wantOwnSandbox = Effect.fn("ComputeController.wantOwnSandbox")(function* (
  store: Store,
  threadId: ThreadId,
  asked: boolean,
) {
  const { row, status } = yield* readBinding(store, threadId);
  const { ownSandbox: before = false, ...rest } = status;
  const own = asked || (before && (status.binding !== null || status.onMachine !== undefined));
  if (own === before) return;
  const next: ComputeBindingStatus = { ...rest, ...(own && { ownSandbox: true }) };
  yield* written(
    yield* row ? store.bindings.replace(next, row.version) : store.bindings.insert(next),
  );
});

/** Whether a linked machine asked for it. A thread that came over a link has its files here. */
export const isLent = ({ link, threadId }: ComputeReceipt) =>
  link !== undefined && threadId === null;

/** Whether T3 or an agent made a sandbox. Then each of its threads goes on in a new one by itself. */
export const madeByThread = ({ namespace, threadId }: ComputeReceipt) =>
  threadId !== null && namespace === fingerprint(["thread", threadId]);

export const openThread = Effect.fn("ComputeController.openThread")(function* (
  store: Store,
  threadId: ThreadId,
) {
  const settlement = yield* store.settlements.get(threadId);
  if (settlement && settlement.value.settledAtMs !== null)
    return yield* failure("denied", "policy");
});

export const newReceipt = Effect.fn("ComputeController.newReceipt")(function* (
  namespace: string,
  verb: ComputeReceiptKey["verb"],
  input: { readonly clientRequestId: string; readonly threadId?: ThreadId },
) {
  const now = yield* Clock.currentTimeMillis;
  const receipt: ComputeReceipt = {
    threadId: input.threadId ?? null,
    namespace,
    verb,
    clientRequestId: input.clientRequestId,
    operationId: operationId(),
    requestDigest: fingerprint(input),
    state: "reserved",
    createdAtMs: now,
    updatedAtMs: now,
  };
  return receipt;
});

export const replay = Effect.fn("ComputeController.replay")(function* (
  store: Store,
  receipt: ComputeReceipt,
) {
  const previous = (yield* store.operations.byRequest(receipt))?.value;
  if (previous === undefined) return null;
  if (previous.requestDigest !== receipt.requestDigest)
    return yield* failure("request_conflict", "idempotency");
  if (previous.state === "succeeded") return previous;
  if (previous.state === "failed" && previous.failure) return yield* previous.failure;
  return yield* new ComputeFailure({
    code: previous.state === "reserved" ? "busy" : "outcome_unknown",
    reason: "idempotency",
    operationId: previous.operationId,
  });
});

export const updateReceipt = Effect.fn("ComputeController.updateReceipt")(function* (
  store: Store,
  id: ComputeOperationId,
  patch: Partial<ComputeReceipt> & Pick<ComputeReceipt, "state">,
) {
  const current = yield* required(yield* store.operations.get(id), "idempotency");
  const next = { ...current.value, ...patch, updatedAtMs: yield* Clock.currentTimeMillis };
  yield* written(yield* store.operations.replace(next, current.version));
  return next;
});

/**
 * The other side answered no and did nothing. A lost answer reads as unavailable, and a used request
 * id says that an earlier copy arrived, so neither is proof.
 */
export const refused = ({ code, reason }: ComputeFailure) =>
  code !== "outcome_unknown" &&
  reason !== "idempotency" &&
  (code !== "unavailable" || reason === "job" || reason === "quota" || reason === "signed_out");

export const unknownOutcome = (store: Store, id: ComputeOperationId) => {
  const error = new ComputeFailure({ code: "outcome_unknown", operationId: id });
  return updateReceipt(store, id, { state: "unknown", failure: error }).pipe(
    Effect.matchEffect({
      onFailure: () => Effect.fail(error),
      onSuccess: () => Effect.fail(error),
    }),
  );
};
