import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import { arrayElementsEqual } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { withAgentFields } from "./shellReducer.ts";

const EMPTY_FAMILY: OrchestrationV2ThreadFamily = { snapshotSequence: 0, threads: [] };
/** A family whose read for this generation has not landed, unlike a page that is empty. */
const AWAITED_READS: ReadonlyArray<OrchestrationV2ThreadFamily> = [];

/** Marks rows held from before the latest authoritative snapshot; removals are already applied. */
const HELD_SEQUENCE = Number.POSITIVE_INFINITY;

const FAMILY_MOUNT = "family:";

interface MountedRows {
  readonly rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily>>;
  readonly count: number;
}
const EMPTY_MOUNTS: ReadonlyMap<string, MountedRows> = new Map();
// Generation 0 is the cached shell from before this session's first authoritative snapshot. A read
// for it would be thrown away once that snapshot lands, so it waits instead.
const AWAITING_AUTHORITATIVE_SHELL = AsyncResult.initial<never, never>(true);

/** Whether a family read can decide anything yet. Only a settled read can prove a thread is gone. */
export type ThreadFamilyRead = "pending" | "failed" | "settled";

export function threadFamilyRead(
  result: AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>,
): ThreadFamilyRead {
  // A failure whose retry is in flight is pending, so callers do not restart that retry.
  if (result.waiting) return "pending";
  if (AsyncResult.isFailure(result)) return "failed";
  return AsyncResult.isSuccess(result) ? "settled" : "pending";
}

/**
 * Family rows the shell does not have. A shell row is at least as new as any family copy, since
 * shell deltas carry every change; a family copy read before the shell removed that thread is
 * stale.
 */
function threadFamilyRowsMissingFromShell(input: {
  readonly shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
  readonly agentCounts: EnvironmentShellState["agentCounts"];
}): ReadonlyArray<OrchestrationV2ThreadShell> {
  const present = new Set<ThreadId>(input.shellThreads.map((thread) => thread.id));
  const missing: OrchestrationV2ThreadShell[] = [];
  for (const family of input.families) {
    for (const thread of family.threads) {
      if (present.has(thread.id)) continue;
      if ((input.removedAt.get(thread.id) ?? -1) > family.snapshotSequence) continue;
      present.add(thread.id);
      const count = input.agentCounts.get(thread.id);
      // Held rows are from before every count received since the snapshot.
      const newer =
        count !== undefined &&
        (family.snapshotSequence === HELD_SEQUENCE || count.sequence > family.snapshotSequence);
      missing.push(newer ? withAgentFields(thread, count) : thread);
    }
  }
  return missing;
}

/**
 * A row held over an authoritative snapshot that leaves it out. A shell never leaves out a thread
 * at work, so this one is at rest, whatever it did when last seen.
 */
function heldRow(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell {
  if (thread.activityRunStatus === null && (thread.pendingBackgroundTasks ?? []).length === 0) {
    return thread;
  }
  const { runningSubagentCount: _count, startingSubagentCount: _starting, ...rest } = thread;
  return {
    ...rest,
    status: "idle",
    activeRunId: null,
    activityRunStatus: null,
    pendingBackgroundTasks: [],
    pendingRuntimeRequest: null,
  };
}

const isAgent = ({ lineage }: OrchestrationV2ThreadShell) =>
  lineage.relationshipToParent === "subagent" && lineage.sideChat !== true;

/**
 * Held rows that a new authoritative snapshot shows to be gone. It always lists side chats, and
 * once the agents it lists below a thread make up that thread's count, no other is left there.
 */
function goneHeldRows(
  held: ReadonlyArray<OrchestrationV2ThreadShell>,
  listed: ReadonlyArray<OrchestrationV2ThreadShell>,
  sendsCounts: boolean,
): ReadonlySet<ThreadId> {
  const rows = new Map([...held, ...listed].map((thread) => [thread.id, thread]));
  const above = (thread: OrchestrationV2ThreadShell) => {
    const ids = new Set<ThreadId>();
    let current: OrchestrationV2ThreadShell | undefined = thread;
    while (current !== undefined && isAgent(current)) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || ids.has(parentId)) break;
      ids.add(parentId);
      current = rows.get(parentId);
    }
    return ids;
  };
  const unlisted = new Map(
    sendsCounts ? listed.map((thread) => [thread.id, thread.agentCount ?? 0]) : [],
  );
  for (const thread of listed) {
    for (const id of above(thread)) {
      const count = unlisted.get(id);
      if (count !== undefined) unlisted.set(id, count - 1);
    }
  }
  const listedIds = new Set(listed.map((thread) => thread.id));
  return new Set(
    held.flatMap((thread) =>
      !listedIds.has(thread.id) &&
      (thread.lineage.sideChat === true ||
        [...above(thread)].some((id) => (unlisted.get(id) ?? 1) <= 0))
        ? [thread.id]
        : [],
    ),
  );
}

/**
 * Shells with `omitIdleSubagents` or `omitOlderSettled` leave rows to on-demand reads: a family is
 * every active thread sharing a `lineage.rootThreadId`, read once per shell generation; shelf pages
 * and search rows mount through `mountRows`. All merge behind shell rows, which win (deltas carry
 * every change), and are never persisted.
 */
export function createThreadFamilyAtoms<R, ER, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
) {
  const shellStateValue = (state: AsyncResult.AsyncResult<EnvironmentShellState, E>) =>
    AsyncResult.getOrElse(state, () => null);
  const generationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => shellStateValue(get(shellStateAtom(environmentId)))?.generation ?? 0).pipe(
      Atom.withLabel(`environment-shell-generation:${environmentId}`),
    ),
  );

  // The generation is part of the key, so a read from before the latest authoritative snapshot
  // decides nothing any more. `snapshotAtom` holds its rows on screen until the new one lands.
  const familyQueryAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    execute: Effect.fn("ThreadFamilies.read")(function* (input: {
      readonly threadId: ThreadId;
      readonly generation: number;
    }) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          ...translatableMessage(msg("The environment has no session.")),
        });
      }
      // A config failure fails the read: an empty family would read as "the thread is gone".
      const config = yield* session.value.initialConfig;
      // Servers without families send every child in the shell, so absent means gone.
      if (config.shellThreadFamilies !== true) return EMPTY_FAMILY;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: input.threadId,
        compactShell: true,
        compactIds: true,
      });
    }),
  });
  const queryFor = (environmentId: EnvironmentId, threadId: ThreadId, generation: number) =>
    familyQueryAtom({ environmentId, input: { threadId, generation } });

  const familyAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get) => {
      const generation = get(generationAtom(environmentId));
      return generation === 0
        ? AWAITING_AUTHORITATIVE_SHELL
        : get(queryFor(environmentId, threadId, generation));
    }).pipe(Atom.withLabel(`environment-thread-family:${key}`));
  });
  const familyKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    JSON.stringify([environmentId, threadId]);

  /** Reads the current generation's family again, so a failed read does not last the session. */
  const refresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => {
    const generation = registry.get(generationAtom(environmentId));
    if (generation !== 0) registry.refresh(queryFor(environmentId, threadId, generation));
  };

  // Mounts can precede the first list subscriber. A debug label on this long-lived
  // atom can retain the last merged snapshot through its captured stack.
  const mountsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(EMPTY_MOUNTS).pipe(Atom.keepAlive),
  );

  // Rows from before a reconnect are held until its read lands. What they showed to be gone then
  // stays gone too, or a deleted agent would come back for as long as that takes.
  const completeAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get): boolean => {
      if (!get(mountsAtom(environmentId)).has(`${FAMILY_MOUNT}${key}`)) return false;
      const settled = threadFamilyRead(get(familyAtom(key))) === "settled";
      return settled || Option.getOrElse(get.self<boolean>(), () => false);
    }).pipe(Atom.withLabel(`environment-thread-family-complete:${key}`));
  });

  const familyRowsAtom = Atom.family((key: string) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadFamily> => {
      const family = selectEnvironmentQueryData(get(familyAtom(key)));
      return family === null ? AWAITED_READS : [family];
    }).pipe(Atom.withLabel(`environment-thread-family-rows:${key}`)),
  );

  /**
   * Merges `rows` behind the shell rows until the returned release runs. Reads read under `key`
   * share one entry; each read's `snapshotSequence` decides which removals drop its rows.
   */
  const mountRows = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    key: string,
    rows: Atom.Atom<ReadonlyArray<OrchestrationV2ThreadFamily>>,
  ): (() => void) => {
    const atom = mountsAtom(environmentId);
    const mounts = registry.get(atom);
    const entry = mounts.get(key);
    registry.set(
      atom,
      new Map(mounts).set(key, { rows: entry?.rows ?? rows, count: (entry?.count ?? 0) + 1 }),
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!registry.getNodes().has(atom)) return;
      const next = new Map(registry.get(atom));
      const entry = next.get(key);
      if (entry !== undefined && entry.count > 1)
        next.set(key, { ...entry, count: entry.count - 1 });
      else next.delete(key);
      registry.set(atom, next);
    };
  };

  /** Keeps a thread's family in the merged rows until the returned release runs. */
  const mount = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): (() => void) => {
    const key = familyKey(environmentId, threadId);
    const release = mountRows(
      registry,
      environmentId,
      `${FAMILY_MOUNT}${key}`,
      familyRowsAtom(key),
    );
    // Mounting again after a failure retries instead of keeping the failure until reconnect.
    if (threadFamilyRead(registry.get(familyAtom(key))) === "failed") {
      refresh(registry, environmentId, threadId);
    }
    return release;
  };

  /**
   * `read()` once the thread's family is merged in, or once its read fails or `timeoutMs` passes,
   * for a handler that needs a row the shell left out (a finished subagent) once.
   */
  const readWithFamily = <A>(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    read: () => A,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<A> => {
    if (signal?.aborted) {
      return Promise.resolve().then(read);
    }
    const release = mount(registry, environmentId, threadId);
    return new Promise<A>((resolve, reject) => {
      let done = false;
      let unsubscribe: (() => void) | undefined;
      let timeoutFiber: Fiber.Fiber<void> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", finish);
        if (timeoutFiber !== undefined) {
          Effect.runFork(Fiber.interrupt(timeoutFiber));
        }
        unsubscribe?.();
        try {
          resolve(read());
        } catch (error) {
          reject(error);
        } finally {
          release();
        }
      };
      signal?.addEventListener("abort", finish, { once: true });
      timeoutFiber = Effect.runFork(
        Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.sync(finish))),
      );
      unsubscribe = registry.subscribe(
        familyAtom(familyKey(environmentId, threadId)),
        (result) => {
          if (threadFamilyRead(result) !== "pending") finish();
        },
        { immediate: true },
      );
      if (done) unsubscribe();
    });
  };

  const mountAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId, string];
    return Atom.make((get) => {
      const release = mount(get.registry, environmentId, threadId);
      get.addFinalizer(release);
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-family-mount:${key}`));
  });

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    interface FamilySnapshot {
      /** The shell generation the held rows were last checked against. */
      readonly heldGeneration: number;
      /** A count is omitted at 0 and by older servers, so one seen tells the two apart. */
      readonly sendsCounts: boolean;
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly removedAt: ReadonlyMap<ThreadId, number>;
      readonly agentCounts: EnvironmentShellState["agentCounts"];
      readonly families: ReadonlyArray<OrchestrationV2ThreadFamily>;
      /** The root thread of each mounted family that was read. */
      readonly familyRoots: ReadonlyMap<string, ThreadId>;
      readonly merged: OrchestrationV2ShellSnapshot;
    }
    const view = Atom.make((get): FamilySnapshot | null => {
      const state = shellStateValue(get(shellStateAtom(environmentId)));
      const snapshot = state === null ? null : Option.getOrNull(state.snapshot);
      const mounts = get(mountsAtom(environmentId));
      if (snapshot === null || state === null) return null;
      const previous = Option.getOrNull(get.self<FamilySnapshot | null>());
      let heldGeneration = previous?.heldGeneration ?? 0;
      const sendsCounts =
        previous?.sendsCounts === true ||
        snapshot.threads.some((thread) => thread.agentCount !== undefined);
      // A read from before the latest authoritative snapshot can hold threads removed before it,
      // and that snapshot cleared those removals; such reads (a cached search) wait for new ones.
      const cut = snapshot.olderSettled?.asOfSequence ?? 0;
      const families: OrchestrationV2ThreadFamily[] = [];
      const familyRoots = new Map<string, ThreadId>();
      const heldRoots = new Set<ThreadId>();
      for (const [key, { rows }] of mounts) {
        const reads = get(rows);
        const awaited = reads === AWAITED_READS;
        const root = awaited
          ? previous?.familyRoots.get(key)
          : key.startsWith(FAMILY_MOUNT)
            ? reads[0]?.threads[0]?.lineage.rootThreadId
            : undefined;
        if (root !== undefined) {
          familyRoots.set(key, root);
          if (awaited) heldRoots.add(root);
        }
        families.push(...reads.filter((read) => read.snapshotSequence >= cut));
      }
      if (previous !== null && heldRoots.size > 0) {
        let threads = previous.merged.threads.flatMap((thread) =>
          heldRoots.has(thread.lineage.rootThreadId) && !state.removedAt.has(thread.id)
            ? [heldRow(thread)]
            : [],
        );
        // Later counts can arrive ahead of the rows they count, so only the snapshot decides.
        if (heldGeneration !== state.generation) {
          heldGeneration = state.generation;
          const gone = goneHeldRows(threads, snapshot.threads, sendsCounts);
          if (gone.size > 0) threads = threads.filter((thread) => !gone.has(thread.id));
        }
        const held = previous.families.find((read) => read.snapshotSequence === HELD_SEQUENCE);
        families.push(
          held !== undefined && arrayElementsEqual(held.threads, threads)
            ? held
            : { snapshotSequence: HELD_SEQUENCE, threads },
        );
      }
      // Most shell updates move only the cursor. With the same rows, removals and families, keep
      // the merged rows so thread lists skip their rebuild.
      let merged = snapshot;
      if (
        previous !== null &&
        previous.snapshot.threads === snapshot.threads &&
        previous.removedAt === state.removedAt &&
        previous.agentCounts === state.agentCounts &&
        arrayElementsEqual(previous.families, families)
      ) {
        if (previous.snapshot === snapshot) return previous;
        if (previous.merged !== previous.snapshot) {
          merged = { ...snapshot, threads: previous.merged.threads };
        }
      } else if (families.length > 0) {
        const extras = threadFamilyRowsMissingFromShell({
          shellThreads: snapshot.threads,
          removedAt: state.removedAt,
          agentCounts: state.agentCounts,
          families,
        });
        if (extras.length > 0) merged = { ...snapshot, threads: [...snapshot.threads, ...extras] };
      }
      const { removedAt, agentCounts } = state;
      return {
        heldGeneration,
        sendsCounts,
        snapshot,
        removedAt,
        agentCounts,
        families,
        familyRoots,
        merged,
      };
    });
    return view.pipe(
      Atom.map((value) => value?.merged ?? null),
      Atom.withLabel(`environment-snapshot-with-families:${environmentId}`),
    );
  });

  return {
    /** The shell snapshot plus the rows of every mounted family. */
    snapshotAtom,
    /** The current generation's family read, for decisions that need a settled answer. */
    familyAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      familyAtom(familyKey(environmentId, threadId)),
    /** Whether the merged rows say which threads of a mounted family are gone. */
    completeAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      completeAtom(familyKey(environmentId, threadId)),
    /** Atom that mounts a thread's family for as long as it has a subscriber (for `useAtomMount`). */
    mountAtom: (environmentId: EnvironmentId, threadId: ThreadId, scope = "default") =>
      mountAtom(JSON.stringify([environmentId, threadId, scope])),
    mount,
    mountRows,
    readWithFamily,
    refresh,
  };
}
