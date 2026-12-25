import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createAgentTreeFamilyAtoms } from "./agentTreeFamilies.ts";
import { threadKey } from "./entities.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import { createThreadFamilyAtoms, threadFamilyRead } from "./threadFamilies.ts";
import type { AgentTree } from "./threadRelationships.ts";
import type { AgentLineageNode } from "./threadShell.ts";

const row = (id: string, title = id) =>
  ({
    id: ThreadId.make(id),
    title,
    lineage: { rootThreadId: ThreadId.make("parent") },
    status: "idle",
    activityRunStatus: null,
    pendingBackgroundTasks: [],
  }) as unknown as OrchestrationV2ThreadShell;

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-family"),
  label: "Family environment",
  httpBaseUrl: "https://family.example.test",
  wsBaseUrl: "wss://family.example.test",
});

describe("createThreadFamilyAtoms", () => {
  it("merges mounted rows behind shell rows, with newer agent counts, until released", () => {
    const runtime = Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    );
    const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: 1,
        snapshot: Option.some({
          schemaVersion: 1,
          snapshotSequence: 9,
          projects: [],
          threads: [row("kept")],
          archivedThreads: [],
          olderSettled: { before: "2026-10-01T00:00:00.000Z", asOfSequence: 4, counts: [] },
        } as OrchestrationV2ShellSnapshot),
        removedAt: new Map([[ThreadId.make("removed"), 9]]),
        agentCounts: new Map([
          [ThreadId.make("old"), { sequence: 7, agentCount: 2 }],
          [ThreadId.make("counted"), { sequence: 5, agentCount: 1 }],
        ]),
      }),
    );
    const families = createThreadFamilyAtoms(runtime, () => shellState);
    const registry = AtomRegistry.make();
    const merged = () => registry.get(families.snapshotAtom(TARGET.environmentId))?.threads;
    registry.mount(families.snapshotAtom(TARGET.environmentId));
    // A settled shelf page read at sequence 5: the shell's copy wins, a later removal drops a row.
    const page = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
      {
        snapshotSequence: 5,
        threads: [
          row("kept", "page copy"),
          row("old"),
          { ...row("counted"), agentCount: 3 },
          row("removed"),
        ],
      },
      // Read before the latest authoritative snapshot (sequence 4), whose removals it cleared.
      { snapshotSequence: 3, threads: [row("stale-search-row")] },
    ]);
    const release = families.mountRows(registry, TARGET.environmentId, "older-settled:page", page);
    expect(merged()?.map(({ id, title, agentCount }) => [id, title, agentCount])).toEqual([
      ["kept", "kept", undefined],
      ["old", "old", 2],
      ["counted", "counted", 3],
    ]);
    release();
    expect(merged()?.map(({ id }) => id)).toEqual(["kept"]);
    registry.dispose();
  });

  it.effect("reads a family per shell generation and retries a failed read", () =>
    Effect.gen(function* () {
      const replies =
        yield* Queue.unbounded<
          Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>
        >();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: () => Effect.flatten(Queue.take(replies)),
      } as unknown as WsRpcProtocolClient;
      const session = {
        client,
        initialConfig: Effect.succeed({ shellThreadFamilies: true } as never),
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      } as unknown as RpcSession.RpcSession;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runtime = Atom.runtime(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
      );
      const agentRow = (id: string, parentId: string, agentCount?: number) => {
        const thread = row(id);
        const lineage = {
          ...thread.lineage,
          parentThreadId: ThreadId.make(parentId),
          relationshipToParent: "subagent" as const,
        };
        return { ...thread, lineage, ...(agentCount === undefined ? {} : { agentCount }) };
      };
      const parent = { ...row("parent"), agentCount: 5 };
      const child = agentRow("idle-child", "parent");
      const deleted = agentRow("deleted-grandchild", "listed-child");
      const busy = {
        ...agentRow("busy-child", "parent"),
        status: "running",
        activityRunStatus: "running",
      };
      const removed = agentRow("removed-child", "parent");
      const shellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: 3,
        projects: [],
        threads: [parent, agentRow("listed-child", "parent", 1)],
        archivedThreads: [],
      } as unknown as OrchestrationV2ShellSnapshot;
      const shellAt = (
        generation: number,
        removedAt: EnvironmentShellState["removedAt"] = new Map(),
      ): EnvironmentShellState => ({
        ...EMPTY_SHELL_STATE,
        status: "live",
        snapshot: Option.some(
          generation < 2
            ? shellSnapshot
            : {
                ...shellSnapshot,
                threads: [{ ...parent, agentCount: 3 }, agentRow("listed-child", "parent")],
              },
        ),
        generation,
        removedAt,
      });
      const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
        AsyncResult.success(shellAt(0)),
      );
      const families = createThreadFamilyAtoms(runtime, () => shellState);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const family = families.familyAtom(TARGET.environmentId, parent.id);
      const mergedIds = () =>
        registry
          .get(families.snapshotAtom(TARGET.environmentId))
          ?.threads.map(({ id, status }) => (status === "idle" ? id : `${id} ${status}`));
      // Waits for the read to finish either way; the assertions read its outcome.
      const settle = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true }).pipe(
        Effect.ignore,
        Effect.tap(() => Effect.yieldNow),
      );
      const complete = families.completeAtom(TARGET.environmentId, parent.id);
      registry.mount(families.snapshotAtom(TARGET.environmentId));
      registry.mount(complete);
      const release = families.mount(registry, TARGET.environmentId, parent.id);

      // A cached shell from before this session's first snapshot reads nothing.
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(registry.get(complete)).toBe(false);
      expect(yield* Queue.size(replies)).toBe(0);

      registry.set(shellState, AsyncResult.success(shellAt(1)));
      yield* Queue.offer(
        replies,
        Effect.succeed({
          snapshotSequence: 3,
          threads: [child, busy as OrchestrationV2ThreadShell, removed, deleted],
        }),
      );
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual([
        "parent",
        "listed-child",
        "idle-child",
        "busy-child running",
        "removed-child",
        "deleted-grandchild",
      ]);

      // A new authoritative snapshot decides nothing from the old read, but its rows stay on
      // screen while the next one waits or fails. A shell keeps every live child, so the busy one
      // it left out is at rest. One it counts no more is gone.
      registry.set(shellState, AsyncResult.success(shellAt(2, new Map([[removed.id, 4]]))));
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(registry.get(complete)).toBe(true);
      expect(mergedIds()).toEqual(["parent", "listed-child", "idle-child", "busy-child"]);
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("failed");
      expect(mergedIds()).toEqual(["parent", "listed-child", "idle-child", "busy-child"]);

      families.refresh(registry, TARGET.environmentId, parent.id);
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 5, threads: [child] }));
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual(["parent", "listed-child", "idle-child"]);

      // Without its rows, a missing one says nothing.
      expect(registry.get(complete)).toBe(true);
      release();
      expect(mergedIds()).toEqual(["parent", "listed-child"]);
      expect(registry.get(complete)).toBe(false);
    }),
  );

  it("mounts the family of every reachable machine below a thread and retries only failed reads", () => {
    const [local, second, third, offline] = ["local", "second", "third", "offline"].map((id) => ({
      environmentId: EnvironmentId.make(id),
      threadId: ThreadId.make(`${id}-thread`),
    })) as [ScopedThreadRef, ScopedThreadRef, ScopedThreadRef, ScopedThreadRef];
    const mounted = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
    const failed = Atom.make(true);
    const refreshed: string[] = [];
    const released: string[] = [];
    const node = (
      ref: ScopedThreadRef,
      children: ReadonlyArray<AgentTree<AgentLineageNode>>,
      unreachable = false,
    ) =>
      ({
        node: { key: threadKey(ref), environmentId: ref.environmentId, unreachable },
        children,
      }) as unknown as AgentTree<AgentLineageNode>;
    const trees = createAgentTreeFamilyAtoms({
      families: {
        familyAtom: (environmentId) =>
          Atom.make((get): AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown> =>
            environmentId === third.environmentId && get(failed)
              ? AsyncResult.failure(Cause.fail("read failed"))
              : AsyncResult.success({ snapshotSequence: 1, threads: [] }),
          ),
        mount: (registry, environmentId) => {
          registry.update(mounted, (ids) => [...ids, environmentId]);
          return () => released.push(environmentId);
        },
        refresh: (registry, environmentId) => {
          refreshed.push(environmentId);
          registry.set(failed, false);
        },
      },
      // The second machine's family is what shows its agent on the third one.
      agentTreeAtom: () =>
        Atom.make((get) =>
          node(local, [
            node(second, get(mounted).includes("second") ? [node(third, [])] : []),
            node(offline, [], true),
          ]),
        ),
    });
    const registry = AtomRegistry.make();
    registry.mount(mounted);
    registry.mount(failed);
    registry.mount(trees.mountAtom(local, "test"));
    expect(registry.get(mounted)).toEqual(["local", "second", "third"]);
    registry.mount(trees.readAtom(local));
    expect(registry.get(trees.readAtom(local))).toBe("failed");
    trees.retry(registry, local);
    expect(refreshed).toEqual(["third"]);
    expect(registry.get(trees.readAtom(local))).toBe("settled");
    registry.dispose();
    expect(released).toEqual(["local", "second", "third"]);
  });
});
