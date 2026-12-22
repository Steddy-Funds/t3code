// Which sandboxes are on the user's tailnet, and at which level. An administrator chooses for a
// thread. What its sandbox gets is that, or less where the mode of any thread working there is less.
import type {
  ComputeBinding,
  ComputeSetTailnetClientInput,
  ComputeSetTailnetInput,
  ComputeTailnet,
  ComputeTailnetChoice,
  ComputeTargetRef,
  ComputeThreadTailnet,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import {
  admin,
  fingerprint,
  lineage,
  operationId,
  publicResult,
  readBinding,
  ref,
  sameTarget,
  sandboxScope,
  type Store,
  taskParent,
  written,
} from "./Core.ts";
import { getAdapter, route, transport, type ControllerPorts } from "./Routing.ts";
import type { Arrivals } from "./Sharing.ts";

const RANK: Record<ComputeTailnetChoice, number> = { off: 0, limited: 1, full: 2 };
const lower = (a: ComputeTailnetChoice, b: ComputeTailnetChoice) => (RANK[a] < RANK[b] ? a : b);

/** A failed join is tried again by itself after this. */
const RETRY_MS = 5 * 60_000;

const allowedBy = ({
  runtimeMode,
  interactionMode,
}: Pick<ComputeAuthority, "runtimeMode" | "interactionMode">): ComputeTailnetChoice =>
  interactionMode !== "default"
    ? "off"
    : runtimeMode === "full-access"
      ? "full"
      : runtimeMode === "auto"
        ? "limited"
        : "off";

/** What was chosen for the thread, or else for the one it does a task for. */
export const tailnetChoice = Effect.fn("ComputeTailnet.choice")(function* (
  store: Store,
  threadId: ThreadId,
) {
  const seen = new Set<ThreadId>();
  let id: ThreadId | null = threadId;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const own: ComputeTailnetChoice | undefined = (yield* store.bindings.get(id))?.value.tailnet
      ?.choice;
    if (own) return own;
    id = yield* taskParent(store, id);
  }
  return "off";
});

/** From now on no unrelated thread may work there, see `ComputeSandboxTarget.unshared`. */
export const keepUnshared = Effect.fn("ComputeTailnet.keepUnshared")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const row = yield* store.targets.get(target.targetId);
  if (row && sameTarget(row.value, target) && !row.value.unshared)
    yield* written(yield* store.targets.replace({ ...row.value, unshared: true }, row.version));
});

/** What T3 calls the sandbox where it named it, so that a person finds it by that. */
const machineName = (name: string, target: ComputeTargetRef) =>
  /^t3-[0-9a-f]{8}/.exec(name)?.[0] ?? `t3-${fingerprint(ref(target)).slice(0, 8)}`;

export function tailnets(ports: ControllerPorts, arrivals: Arrivals) {
  const { store, policy } = ports;
  type Problem = NonNullable<ComputeThreadTailnet["problem"]>;
  const problems = new Map<string, { readonly problem: Problem; readonly atMs: number }>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (id: string) => {
    const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
    locks.set(id, lock);
    return lock;
  };

  const isUnrelated = Effect.fnUntraced(function* (threadId: ThreadId, owner: ThreadId) {
    return !(yield* lineage(store, threadId)).has(owner);
  });

  const wanted = Effect.fn("ComputeTailnet.wanted")(function* (target: ComputeTargetRef) {
    const off = { level: "off" as const };
    const shared = { ...off, problem: "shared" as const };
    const owner = (yield* store.operations.ofTarget(target.targetId)).find(
      ({ value }) => value.verb === "create" && value.threadId !== null,
    )?.value.threadId;
    const here = (yield* store.bindings.forTarget(target.targetId)).flatMap(({ value }) =>
      value.binding && value.binding.state !== "blocked" && sameTarget(value.binding.target, target)
        ? [value]
        : [],
    );
    let level = owner ? yield* tailnetChoice(store, owner) : "off";
    if (!owner || level === "off" || !here.some(({ threadId }) => threadId === owner))
      return here.some(({ tailnet }) => tailnet && tailnet.choice !== "off") ? shared : off;
    for (const { threadId, tailnet } of here) {
      if (yield* isUnrelated(threadId, owner)) return shared;
      const authority = yield* policy.resolve({ kind: "thread", threadId }, threadId).pipe(
        Effect.catchIf(
          ({ code }) => code === "not_found",
          () => Effect.succeed(null),
        ),
      );
      if (!authority && threadId === owner) return off;
      if (authority && (threadId === owner || sandboxScope(authority, target, "exec")))
        level = lower(lower(level, allowedBy(authority)), tailnet?.choice ?? level);
    }
    if (level === "off") return { ...off, problem: "mode" as const };
    const closed = (yield* store.targets.get(target.targetId))?.value.unshared;
    for (const [threadId, to] of closed ? [] : arrivals)
      if (sameTarget(to, target) && (yield* isUnrelated(threadId, owner)))
        return shared;
    return { level };
  });

  const record = Effect.fn("ComputeTailnet.record")(function* (
    target: ComputeTargetRef,
    current: ComputeTailnet | null,
  ) {
    const row = yield* store.targets.get(target.targetId);
    if (!row || !sameTarget(row.value, target)) return;
    const { tailnet: _, ...rest } = row.value;
    yield* written(
      yield* store.targets.replace({ ...rest, ...(current && { tailnet: current }) }, row.version),
    );
  });

  /**
   * Puts a sandbox at the level it may have now. It is off a higher one before anything else, and
   * fails if it can't be. A join that fails is a `problem`, and nothing waits for the next try.
   */
  const settle = Effect.fn("ComputeTailnet.settle")(function* (
    target: ComputeTargetRef,
    again = false,
  ) {
    const failed = (problem: Problem) =>
      Effect.map(Clock.currentTimeMillis, (atMs) => {
        problems.set(target.targetId, { problem, atMs });
      });
    while (true) {
      const value = (yield* store.targets.get(target.targetId))?.value;
      if (!value || !sameTarget(value, target) || value.status !== "running") return;
      const { tailnet: current } = value;
      const next = yield* store.transaction(
        Effect.gen(function* () {
          const next = yield* wanted(target);
          if (next.level !== "off") yield* keepUnshared(store, target);
          return next;
        }),
      );
      const { level } = next;
      if (level === "off" && !current) {
        if ("problem" in next) yield* failed(next.problem);
        else problems.delete(target.targetId);
        return;
      }
      const adapter = yield* getAdapter(store, value.adapterId, "inventory");
      // The controller acts for itself here, as when it stops a sandbox.
      const to = route(
        adapter,
        {
          namespace: fingerprint(["compute-tailnet", ports.environmentId]),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
        operationId(),
      );
      const driver = transport(ports, adapter.environmentId);
      if (current && RANK[current.level] > RANK[level]) {
        yield* driver.leave(to, ref(target));
        yield* store.transaction(record(target, null));
        continue;
      }
      if (level === "off") return;
      if (current?.level === level && current.state === "joined") {
        problems.delete(target.targetId);
        return;
      }
      const last = problems.get(target.targetId);
      if (
        !again &&
        (last?.problem === "refused" || last?.problem === "unreachable") &&
        (yield* Clock.currentTimeMillis) - last.atMs < RETRY_MS
      )
        return;
      const name = machineName(value.name, target);
      const problem = yield* ports.tailnet.makeKey(level).pipe(
        // Kept until the answer is known, so that lowering also ends a join whose answer was lost.
        Effect.tap(() => store.transaction(record(target, { level, name, state: "joining" }))),
        Effect.flatMap((key) => driver.join(to, { target: ref(target), level, name, key })),
        Effect.timeout("90 seconds"),
        Effect.as(null),
        Effect.catch((error) =>
          Effect.succeed(
            error._tag !== "ComputeFailure"
              ? ("unreachable" as const)
              : error.code === "not_found"
                ? ("not_set_up" as const)
                : error.code === "denied"
                  ? ("refused" as const)
                  : ("unreachable" as const),
          ),
        ),
      );
      if (problem) {
        yield* driver.leave(to, ref(target)).pipe(
          Effect.andThen(store.transaction(record(target, null))),
          Effect.ignore,
        );
        return yield* failed(problem);
      }
      yield* store.transaction(record(target, { level, name, state: "joined" }));
    }
  });

  const sync = (target: ComputeTargetRef, again?: boolean) =>
    publicResult(lockOf(target.targetId).withPermit(settle(target, again)));

  const read = Effect.fn("ComputeTailnet.read")(function* (
    threadId: ThreadId,
    binding: ComputeBinding | null,
  ) {
    const choice = yield* tailnetChoice(store, threadId);
    const row = binding && (yield* store.targets.get(binding.target.targetId))?.value;
    const here = row && sameTarget(row, binding.target) && row.status === "running" ? row : null;
    if (choice === "off" && !here?.tailnet) return {};
    const problem = here && here.tailnet?.state !== "joined" && problems.get(here.targetId)?.problem;
    const tailnet: ComputeThreadTailnet = {
      choice,
      ...(here?.tailnet && { current: here.tailnet }),
      ...(problem && choice !== "off" && { problem }),
    };
    return { tailnet };
  });

  /** Modes change and joins fail without anyone asking, so this looks again. */
  const keep = Effect.gen(function* () {
    const rows = yield* store.targets.all();
    yield* Effect.forEach(
      rows.filter(({ value }) => value.status === "running" && (value.tailnet || value.unshared)),
      ({ value }) =>
        sync(ref(value)).pipe(
          Effect.catch(({ code }) =>
            Effect.logWarning("A sandbox could not be put at its level on the tailnet", {
              targetId: value.targetId,
              code,
            }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  }).pipe(publicResult);

  const administrator = Effect.fnUntraced(function* (actor: ComputeActor) {
    yield* ports.verifyClient(yield* admin(actor));
  });

  const choose = Effect.fn("ComputeService.setTailnet")(function* (
    actor: ComputeActor,
    { threadId, choice }: ComputeSetTailnetInput,
  ) {
    yield* administrator(actor);
    yield* policy.resolve(actor, threadId);
    const binding = yield* store.transaction(
      Effect.gen(function* () {
        const { row, status } = yield* readBinding(store, threadId);
        const next = { ...status, tailnet: { choice } };
        yield* written(
          row
            ? yield* store.bindings.replace(next, row.version)
            : yield* store.bindings.insert(next),
        );
        return status.binding;
      }),
    );
    if (binding) yield* sync(binding.target, true);
  }, publicResult);

  const tailnetClient = Effect.fn("ComputeService.tailnetClient")(function* (actor: ComputeActor) {
    yield* administrator(actor);
    return { saved: yield* ports.tailnet.saved };
  }, publicResult);

  const setTailnetClient = Effect.fn("ComputeService.setTailnetClient")(function* (
    actor: ComputeActor,
    { client }: ComputeSetTailnetClientInput,
  ) {
    yield* administrator(actor);
    yield* ports.tailnet.save(client);
    return { saved: client !== null };
  }, publicResult);

  return { sync, read, keep, choose, tailnetClient, setTailnetClient };
}
export type Tailnets = ReturnType<typeof tailnets>;
