import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  IdentityError,
  type OverrideRecord,
  EventId,
  IsoDateTime,
  MessageId,
  type MessageSignature,
  NodeId,
  OrchestrationV2Command,
  type OrchestrationMessageContext,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  Signer,
  ThreadId,
} from "@t3tools/contracts";
import {
  dedupeSnapshotBodies,
  restoreSnapshotBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as SignatureCheck from "../identity/SignatureCheck.ts";
import * as Overrides from "../identity/Overrides.ts";
import * as AcceptedReplacement from "./AcceptedReplacement.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const decodePublicCommand = Schema.decodeUnknownResult(OrchestrationV2Command);

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ServerConfig.layerTest(process.cwd(), { prefix: "signed-intake-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
  ServerSettings.layerTest({ signedMessagesOnly: true }),
  IdentityRoster.layer,
  SignatureCheck.layer,
  Overrides.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:test")),
  }),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "signed-message-checking" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
    },
  ),
);

const sampleSignature = (threadId: ThreadId, messageId: MessageId): MessageSignature => ({
  statement: {
    version: 1,
    signers: [Signer.make("github:alice")],
    to: {
      environmentId: EnvironmentId.make("environment:test"),
      threadId,
    },
    id: messageId,
    date: IsoDateTime.make("2026-12-25T10:00:00.000Z"),
    kind: "confirm",
    sent: IsoDateTime.make("2026-12-25T09:59:00.000Z"),
    files: [],
  },
  armored: "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
  fingerprint: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  checkedAt: IsoDateTime.make("2026-12-25T10:00:01.000Z"),
  verdict: { is: "valid" },
});

const seedRunningParentThread = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:signed-message-checking"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:${name}:root`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

it.layer(layerTest)("Signed messages", (it) => {
  it.effect(
    "repairs a replacement from the accepted message after an interruption, on retry or restart",
    () =>
      Effect.gen(function* () {
        const roster = yield* IdentityRoster.IdentityRoster;
        const checker = yield* SignatureCheck.SignatureCheck;
        const overrides = yield* Overrides.Overrides;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId } = yield* seedRunningParentThread("replacement");
        const messageId = MessageId.make("replacement");
        const sample = sampleSignature(threadId, messageId);
        const { sent: _sent, ...statement } = sample.statement;
        const target = { ...statement.to, messageId: MessageId.make("original") };
        const signature = {
          statement: { ...statement, kind: "message" as const, overrides: target },
          armored: sample.armored,
        };
        const text = "  Signed words\r\n🎨\n";
        const command = {
          type: "message.dispatch" as const,
          createdBy: "user" as const,
          creationSource: "web" as const,
          commandId: CommandId.make("replace"),
          threadId,
          messageId,
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" as const },
          signature,
          clientSurface: "desktop" as const,
        };
        const send = (input: typeof command) =>
          ThreadMessageIntake.dispatchCommand(input, { managesProviders: true });
        const rows = new Map<string, OverrideRecord>();
        let refused = true;
        let checks = 0;
        yield* Effect.gen(function* () {
          const accepted = yield* send(command);
          assert.isFalse(accepted.replayed === true);
          assert.equal(rows.size, 0);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const message = projection.messages.find((m) => m.id === messageId)!;
          assert.equal(message.text, text);
          assert.equal(message.clientSurface, "desktop");
          assert.deepEqual(message.signature, { ...sample, ...signature });
          refused = false;
          yield* AcceptedReplacement.recover;
          assert.equal(rows.get(signature.armored)?.text, text);
          rows.clear();
          const retry = yield* send({ ...command, text: "different words" });
          assert.isTrue(retry.replayed);
          assert.equal(rows.get(signature.armored)?.text, text);
          yield* send(command);
          yield* AcceptedReplacement.recover;
          assert.equal(rows.size, 1);
          assert.equal(checks, 1);
          const run = projection.runs.find((r) => r.userMessageId === messageId)!;
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            createdBy: "agent",
            commandId: CommandId.make("edit-by-agent"),
            threadId,
            runId: run.id,
            text: "not the signed text",
          });
          const changed = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
            (m) => m.id === messageId,
          )!;
          assert.isUndefined(changed.signature);
          assert.isUndefined(changed.clientSurface);
          assert.isTrue(changed.context?.editedByAgent);
        }).pipe(
          Effect.provideService(IdentityRoster.IdentityRoster, {
            ...roster,
            current: Effect.succeed({
              ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
              keys: [
                {
                  fingerprint: sample.fingerprint,
                  role: "person" as const,
                  person: "Alice",
                  github: ["alice"],
                  publicKey: "test",
                  pinnedAt: statement.date,
                  manuallyPinned: true,
                },
              ],
            }),
          }),
          Effect.provideService(SignatureCheck.SignatureCheck, {
            ...checker,
            check: (submitted, words, context) => {
              checks++;
              assert.deepEqual(context, {
                expectedTo: statement.to,
                expectedMessageId: messageId,
                files: [],
                checkReplay: true,
              });
              assert.equal(words, text);
              return Effect.succeed({ ...sample, ...submitted });
            },
          }),
          Effect.provideService(Overrides.Overrides, {
            ...overrides,
            of: () => Effect.succeed(rows.get(signature.armored) ?? null),
            record: (input) => {
              if (refused)
                return Effect.fail(new IdentityError({ code: "not_found", message: "Not found" }));
              const row: OverrideRecord = {
                ...input,
                by: { ...statement.to, messageId },
                target,
                how: "replaced",
                at: statement.date,
              };
              rows.set(input.armored, row);
              return Effect.succeed(row);
            },
          }),
        );
      }),
  );

  it.effect(
    "A8 attaches a signature in one event without changing time, order, or unread state",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:a8-quiet");
        const firstMessageId = MessageId.make("message:a8-1");
        const secondMessageId = MessageId.make("message:a8-2");

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:a8-create"),
          threadId,
          projectId: ProjectId.make("project:signed-message-checking"),
          title: "Quiet attach",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:a8-msg-1"),
          threadId,
          messageId: firstMessageId,
          text: "First message",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:a8-msg-2"),
          threadId,
          messageId: secondMessageId,
          text: "Second message",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "thread.visit",
          commandId: CommandId.make("command:a8-visit"),
          threadId,
          visitedAt: DateTime.formatIso(yield* DateTime.now),
          opened: true,
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        const beforeShell = yield* orchestrator.getThreadShell(threadId);
        const beforeMessage = before.messages.find((m) => m.id === firstMessageId)!;
        const beforeTurnItem = before.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === firstMessageId,
        )!;
        const forkId = ThreadId.make("fork:signed");
        const sideId = ThreadId.make("side:signed");
        const sink = yield* EventSink.EventSinkV2;
        for (const id of [forkId, sideId]) {
          yield* sink.write({
            events: [
              {
                id: EventId.make(`created:${id}`),
                type: "thread.created",
                threadId: id,
                occurredAt: beforeMessage.createdAt,
                payload: {
                  ...before.thread,
                  id,
                  activeProviderThreadId: null,
                  lineage: {
                    parentThreadId: threadId,
                    rootThreadId: threadId,
                    relationshipToParent: "fork",
                    sideChat: id === sideId,
                  },
                  forkedFrom: { type: "run", threadId, runId: beforeMessage.runId! },
                },
              },
            ],
          });
        }
        const inherited = (id: ThreadId) =>
          orchestrator
            .getThreadProjection(id)
            .pipe(
              Effect.map((projection) =>
                projection.visibleTurnItems.flatMap(({ item }) =>
                  item.type === "user_message" && item.messageId === firstMessageId
                    ? [item.signature]
                    : [],
                ),
              ),
            );
        assert.deepEqual(yield* inherited(forkId), [undefined]);
        assert.deepEqual(yield* inherited(sideId), []);
        const signature = sampleSignature(threadId, firstMessageId);

        const result = yield* orchestrator.dispatch({
          type: "message.signature.attach",
          commandId: CommandId.make("command:a8-attach"),
          threadId,
          messageId: firstMessageId,
          signature,
        });

        assert.deepEqual(yield* inherited(forkId), [signature]);
        assert.deepEqual(yield* inherited(sideId), []);
        assert.equal(result.storedEvents.length, 1);
        assert.equal(result.storedEvents[0]?.event.type, "message.signature-attached");

        const after = yield* orchestrator.getThreadProjection(threadId);
        const afterShell = yield* orchestrator.getThreadShell(threadId);
        const afterMessage = after.messages.find((m) => m.id === firstMessageId)!;
        const afterTurnItem = after.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === firstMessageId,
        )!;

        assert.deepEqual(afterMessage.signature, signature);
        assert.deepEqual(
          afterTurnItem.type === "user_message" ? afterTurnItem.signature : undefined,
          signature,
        );
        assert.deepEqual(after.thread.updatedAt, before.thread.updatedAt);
        assert.deepEqual(after.updatedAt, before.updatedAt);
        assert.deepEqual(afterMessage.createdAt, beforeMessage.createdAt);
        assert.deepEqual(afterMessage.updatedAt, beforeMessage.updatedAt);
        assert.deepEqual(afterTurnItem.updatedAt, beforeTurnItem.updatedAt);
        assert.equal(afterTurnItem.ordinal, beforeTurnItem.ordinal);
        assert.deepEqual(
          after.messages.map((m) => m.id),
          before.messages.map((m) => m.id),
        );
        assert.deepEqual(
          after.turnItems.map((i) => i.id),
          before.turnItems.map((i) => i.id),
        );
        assert.deepEqual(afterShell?.updatedAt, beforeShell?.updatedAt);
        assert.deepEqual(afterShell?.lastVisitedAt, beforeShell?.lastVisitedAt);
        assert.deepEqual(afterShell?.latestVisibleMessage, beforeShell?.latestVisibleMessage);

        const replayed = ProjectionStore.applyToProjection(before, result.storedEvents[0]!.event);
        assert.deepEqual(
          replayed.messages.find((m) => m.id === firstMessageId)?.signature,
          signature,
        );
        assert.deepEqual(replayed.updatedAt, before.updatedAt);
        assert.deepEqual(replayed.thread.updatedAt, before.thread.updatedAt);

        const missingMessage = yield* orchestrator
          .dispatch({
            type: "message.signature.attach",
            commandId: CommandId.make("command:a8-missing"),
            threadId,
            messageId: MessageId.make("message:does-not-exist"),
            signature,
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(missingMessage));

        const publicDecode = decodePublicCommand({
          type: "message.signature.attach",
          commandId: "command:client-forged",
          threadId,
          messageId: firstMessageId,
          signature,
        });
        assert.isTrue(Result.isFailure(publicDecode));
      }),
  );

  it.effect(
    "A9 stores context on delegated_task.request and delegated_task.remote.request and reaches the child",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seedRunningParentThread("a9-parent");
        const quoteContext: OrchestrationMessageContext = {
          version: 1,
          records: [
            {
              version: 1,
              contextId: ComposerContextId.make("quote-1"),
              kind: "quote",
              label: "Quoted instruction",
              request: {
                messageId: MessageId.make("message:orig-1"),
                threadId: parent.threadId,
              },
              quote: {
                found: "not_found",
                text: "Ship only the verified branch.".repeat(3500),
              },
            },
          ],
        };

        const localResult = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make("command:a9-local"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Check the quoted instruction.",
          context: quoteContext,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const localSubagentEvent = localResult.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        const childThreadId =
          localSubagentEvent?.event.type === "subagent.updated"
            ? localSubagentEvent.event.payload.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        const parentProjection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.deepEqual(parentProjection.subagents[0]?.context, quoteContext);
        const localTurnItem = parentProjection.turnItems.find((item) => item.type === "subagent");
        assert.isDefined(localTurnItem);
        assert.notProperty(localTurnItem!, "context");

        const childProjection = yield* orchestrator.getThreadProjection(childThreadId!);
        assert.deepEqual(childProjection.messages[0]?.context, quoteContext);
        for (const projection of [parentProjection, childProjection]) {
          const wire = dedupeSnapshotBodies(projection);
          assert.equal(
            JSON.stringify(wire).split("Ship only the verified branch.").length - 1,
            3500,
          );
          assert.deepEqual(restoreSnapshotBodies(wire), projection);
        }
        const childTurnItem = childProjection.turnItems.find(
          (item) => item.type === "user_message",
        );
        assert.deepEqual(
          childTurnItem?.type === "user_message" ? childTurnItem.context : undefined,
          quoteContext,
        );

        yield* orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:a9-remote"),
          parentThreadId: parent.threadId,
          parentRunId: parent.runId,
          parentNodeId: parent.rootNodeId,
          task: "Run on remote with quote.",
          context: quoteContext,
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: {
            environmentId: EnvironmentId.make("environment:remote"),
            threadId: ThreadId.make("thread:remote-child"),
            label: "Remote",
          },
        });

        const afterRemote = yield* orchestrator.getThreadProjection(parent.threadId);
        const remoteSubagent = afterRemote.subagents.find(
          (subagent) => subagent.remoteChild !== undefined,
        );
        assert.deepEqual(remoteSubagent?.context, quoteContext);
        const remoteTurnItem = afterRemote.turnItems.find(
          (item) => item.type === "subagent" && item.remoteChild !== undefined,
        );
        assert.isDefined(remoteTurnItem);
        assert.notProperty(remoteTurnItem!, "context");
      }),
  );
});
