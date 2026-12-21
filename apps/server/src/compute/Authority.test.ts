import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  ComputeGrantId,
  ComputeJobId,
  ComputeWorkspaceId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ComputeGrant,
  type ComputeProcessOperation,
  type ComputeRawPeerRequest,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch folder lives outside the test layers.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch folder lives outside the test layers.
import * as NodePath from "node:path";

import { permitted } from "../mcp/ComputeTools.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { effectiveAuthority, trustedPrimary } from "./Authority.ts";
import * as ComputeStore from "./ComputeStore.ts";
import { fingerprint, operationId, ref } from "./Core.ts";
import { authorizeOperation, rawTarget } from "./Policy.ts";
import { rawHost } from "./RawHost.ts";
import { toolDefinitions } from "./Tools.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ComputeStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
);
const owner = ThreadId.make("owner");
const child = ThreadId.make("child");
const restricted = ThreadId.make("restricted");
const grandchild = ThreadId.make("grandchild");
const environmentId = EnvironmentId.make("peer");
const target = rawTarget(environmentId, "incarnation", "Peer");
const grantId = ComputeGrantId.make("raw-grant");
const roots = ["/work"];
const grant: ComputeGrant = {
  grantId,
  threadId: owner,
  issuer: "admin",
  revision: 1,
  expiresAtMs: 500_000,
  revokedAtMs: null,
  scope: { kind: "raw", target, roots, operations: ["exec", "read", "write"] },
};

const family = Effect.gen(function* () {
  yield* TestClock.setTime(1_000);
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* ComputeStore.ComputeStore;
  const now = yield* DateTime.now;
  const providerInstanceId = ProviderInstanceId.make("codex");
  const create = (id: ThreadId, parentThreadId: ThreadId | null, full = true) => {
    const thread: OrchestrationV2AppThread = {
      id,
      projectId: ProjectId.make("project"),
      title: "Compute",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "fixture" },
      runtimeMode: full ? "full-access" : "auto-accept-edits",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: owner,
        parentThreadId,
        relationshipToParent: parentThreadId ? "subagent" : null,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    return sink
      .write({
        events: [
          {
            id: EventId.make("create-" + id),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: thread,
          },
        ],
      })
      .pipe(Effect.as(thread));
  };
  assert.isTrue(trustedPrimary(yield* create(owner, null)));
  yield* store.grants.insert(grant);
  assert.isFalse(trustedPrimary(yield* create(child, owner)));
  yield* create(restricted, owner, false);
  yield* create(grandchild, restricted);
  const resolve = (threadId: ThreadId) =>
    effectiveAuthority(store, threads, { kind: "thread", threadId }, threadId);
  return { resolve, store, threads };
});

const commands: ComputeProcessOperation[] = [
  { kind: "exec", cwd: "/work", command: "true" },
  { kind: "git", cwd: "/work", args: ["status"] },
  { kind: "test", cwd: "/work", command: "true" },
  { kind: "service", cwd: "/work", command: "true", port: 3000 },
  { kind: "terminal", cwd: "/work", columns: 80, rows: 20 },
];

it.effect(
  "inherits an existing raw grant without primary status, then revokes it through the parent",
  () =>
    Effect.gen(function* () {
      const { resolve, store, threads } = yield* family;
      assert.deepEqual(yield* store.grants.forThread(child), []);
      const authority = yield* resolve(child);
      assert.deepEqual(authority.grants, [grant]);
      for (const command of commands)
        assert.deepEqual((yield* authorizeOperation(authority, target, command)).raw, target);
      for (const id of [restricted, grandchild]) assert.deepEqual((yield* resolve(id)).grants, []);
      const narrowed = yield* effectiveAuthority(
        store,
        threads,
        {
          kind: "thread",
          threadId: child,
          modeLimit: { runtimeMode: "full-access", interactionMode: "plan" },
        },
        child,
      );
      assert.deepEqual(narrowed.grants, []);
      yield* store.grants.replace({ ...grant, revokedAtMs: 1000, revision: 2 }, 1);
      assert.deepEqual((yield* resolve(child)).grants, []);
      assert.equal(
        (yield* effectiveAuthority(store, threads, { kind: "thread", threadId: child }, owner).pipe(
          Effect.flip,
        )).code,
        "denied",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects a new link incarnation, unrelated grants and grant expiry", () =>
  Effect.gen(function* () {
    const { resolve, store } = yield* family;
    yield* store.grants.insert({ ...grant, grantId: ComputeGrantId.make("later") });
    const authority = yield* resolve(child);
    assert.deepEqual(authority.grants, [grant]);
    const replaced = rawTarget(environmentId, "repaired", "Peer");
    assert.equal(
      (yield* authorizeOperation(authority, replaced, { kind: "read", path: "/work/a" }).pipe(
        Effect.flip,
      )).reason,
      "grant",
    );
    yield* TestClock.setTime(500_000);
    assert.deepEqual((yield* resolve(child)).grants, []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "isolates thread tools on discovery and direct calls including indirect host routes",
  () =>
    Effect.sync(() => {
      const names = new Set(toolDefinitions.map((t) => t.name));
      for (const name of [
        "compute_read",
        "compute_list",
        "compute_search",
        "compute_patch",
        "compute_git",
        "compute_exec",
        "compute_preview",
        "list_compute",
        "bind_compute",
        "compute_service",
      ]) {
        assert.isTrue(names.has(name));
        assert.isTrue(permitted("bound", "tools/call", name));
        assert.isFalse(permitted(undefined, "tools/list", name));
      }
      for (const name of [
        "tool_call",
        "tool_search",
        "t3_thread_send",
        "t3_thread_launch",
        "create_threads",
        "schedule_task",
        "t3_thread_handoff",
        "preview_open",
        "device_open",
        "request_secret",
        "unknown",
      ]) {
        for (const access of ["bound", "restricted"] as const) {
          assert.isFalse(permitted(access, "tools/call", name));
          assert.isFalse(permitted(access, "tools/list", name));
        }
        assert.isTrue(permitted(undefined, "tools/call", name));
      }
      assert.isTrue(permitted("bound", "tools/call", "delegate_task"));
      assert.isFalse(names.has("compute_grant"));
    }),
);

it.effect(
  "a file-only link reads, searches and patches without a process, and denies shell aliases, credentials and escapes",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "compute-raw-"))),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const work = NodePath.join(root, "work");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(work);
        await NodeFSP.writeFile(NodePath.join(work, "marker"), "worker\n");
        await NodeFSP.writeFile(NodePath.join(work, "auth.json"), "private");
        await NodeFSP.writeFile(NodePath.join(root, "decoy"), "decoy");
        await NodeFSP.symlink(root, NodePath.join(work, "escape"));
      });
      const open = rawHost(true, () => {
        throw new Error("file-only grant reached a command runner");
      });
      const message: ComputeRawPeerRequest = {
        namespace: fingerprint(["owner"]),
        grantId,
        grantRevision: 1,
        expiresAtMs: 500_000,
        scope: { kind: "raw", target, operations: ["read", "write"], roots: [work] },
        request: {
          version: 1,
          operationId: operationId(),
          target: ref(target),
          context: {
            threadId: owner,
            bindingRevision: 0,
            policyRevision: 1,
            workspaceId: ComputeWorkspaceId.make("worker"),
            roots: [work],
          },
          command: { kind: "dispatch", operation: { kind: "read", path: "marker" } },
        },
      };
      const channel = yield* open("session", message);
      const result = yield* channel.request(message.request);
      assert.equal(result.kind === "content" && result.content, "worker\n");
      const search = yield* channel.request({
        ...message.request,
        command: { kind: "dispatch", operation: { kind: "search", query: "worker", path: "." } },
      });
      assert.equal(search.kind === "matches" && search.matches.length, 1);
      yield* channel.request({
        ...message.request,
        command: {
          kind: "dispatch",
          operation: {
            kind: "patch",
            cwd: ".",
            patch: "--- a/marker\n+++ b/marker\n@@ -1 +1 @@\n-worker\n+patched\n",
          },
        },
      });
      assert.equal(
        yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(work, "marker"), "utf8")),
        "patched\n",
      );
      for (const path of ["../decoy", "escape/decoy", "auth.json", ".ssh/key", "/etc/passwd"]) {
        const error = yield* channel
          .request({
            ...message.request,
            command: { kind: "dispatch", operation: { kind: "read", path } },
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "denied");
      }
      for (const operation of commands) {
        const error = yield* channel
          .request({
            ...message.request,
            command: {
              kind: "dispatch",
              operation,
              jobId: ComputeJobId.make("job"),
              expiresAtMs: 400_000,
              resources: null,
            },
          })
          .pipe(Effect.flip);
        assert.equal(error.reason, "grant");
      }
    }).pipe(Effect.scoped),
);
