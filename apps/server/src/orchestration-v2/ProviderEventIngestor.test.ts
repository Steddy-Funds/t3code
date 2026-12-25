import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const makeLayer = (instances: typeof ProviderInstanceRegistry.layerEmpty) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        instances,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};
const layer = makeLayer(ProviderInstanceRegistry.layerEmpty);

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(layer)),
  );
});

describe("ProviderEventIngestor failures", () => {
  const driver = ProviderDriverKind.make("codex");
  const endpoint = "https://gateway.example";
  const resetAt = "1970-01-01T05:00:00.000Z";
  const behindEndpoint = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
      ...empty,
      getInstance: () =>
        Effect.succeed({
          snapshot: {
            getSnapshot: Effect.succeed({ auth: { status: "authenticated", endpoint } }),
          },
        } as unknown as ProviderInstance),
    })),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

  const stored = (message: string, sourceResetsAt: string | null) =>
    Effect.gen(function* () {
      yield* createThread;
      yield* TestClock.setTime(3_600_000);
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const events = yield* ingestor.normalize({
        providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
        providerInstanceId: instanceId,
        threadId,
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId: ProviderThreadId.make("provider-thread:ingest-plan"),
          providerTurnId: ProviderTurnId.make("provider-turn:ingest-plan"),
          runOrdinal: 1,
          failureItemOrdinal: 1,
          status: "failed",
          failure: makeProviderFailure({ message, class: "provider_error" }),
          threadDisposition: "reusable",
        },
      });
      const item = events.find(({ type }) => type === "turn-item.updated");
      assert(item?.type === "turn-item.updated" && item.payload.type === "error");
      const { class: failureClass, outage, resetAt } = item.payload.failure;
      return { failureClass, outage, resetAt };
    }).pipe(
      Effect.provide(makeLayer(behindEndpoint)),
      Effect.provideService(UsageLimitResetFallback, {
        resetAt: (_driver, source, model) =>
          Effect.succeed(source === endpoint && model === "test" ? sourceResetsAt : null),
      }),
    );

  it.effect("a login that ran out is a usage limit once anyone knows when it opens", () =>
    Effect.gen(function* () {
      const refused = "no auth available (providers=codex, model=test)";
      assert.deepEqual(yield* stored(`503 auth_unavailable: ${refused}`, resetAt), {
        failureClass: "usage_limit",
        outage: undefined,
        resetAt,
      });
      assert.deepEqual(yield* stored(`503 auth_unavailable: ${refused}`, null), {
        failureClass: "provider_error",
        outage: "no_usable_login",
        resetAt: undefined,
      });
      const usedUp = `Gateway: every Codex login has used up its limit: ${refused}. Opens 1970-01-01 03:00Z. (reset after 2h0m0s)`;
      assert.deepEqual(yield* stored(`503 auth_unavailable: ${usedUp}`, resetAt), {
        failureClass: "usage_limit",
        outage: undefined,
        resetAt: "1970-01-01T03:00:00.000Z",
      });
      assert.deepEqual(yield* stored("429 Gateway budget: key one has used its pace.", resetAt), {
        failureClass: "usage_limit",
        outage: "key_budget",
        resetAt: "1970-01-01T01:01:00.000Z",
      });
    }),
  );
});
