import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type ComposerAction,
  EnvironmentId,
  MessageId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Identity from "../identity/index.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as QuickActions from "./QuickActions.ts";
import { sendQuickAction } from "./SendQuickAction.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for quick actions"),
} as ProviderAdapter.ProviderAdapter["Service"];

const decodeCommand = Schema.decodeUnknownEffect(OrchestrationV2Command);
const threadId = ThreadId.make("thread:quick-actions");
const rename: ComposerAction = { id: "rename", label: "Rename it", says: "Yes, rename it." };

const renamesTheThread: QuickActions.QuickActionSource = {
  actionsFor: (thread) =>
    Effect.succeed(
      thread.title === "Before" ? { runId: RunId.make("run:source"), actions: [rename] } : null,
    ),
  onClick: (thread) => Effect.succeed({ ...thread, title: "After" }),
};

const ownMail: QuickActions.MailSentFromHere = {
  origin: "t3",
  threadId,
  key: Redacted.make("key:right"),
  actions: [rename],
};
const mails: Readonly<Record<string, QuickActions.MailSentFromHere>> = {
  "mail:own": ownMail,
  "mail:agent": { ...ownMail, origin: "agent" },
  "mail:other-thread": { ...ownMail, threadId: ThreadId.make("thread:other") },
  "mail:older-offer": { ...ownMail, actions: [{ ...rename, label: "Rename it to Later" }] },
};

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "quick-actions" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(QuickActions.QuickActionSourcesBeforeStored, [renamesTheThread]),
        Layer.succeed(QuickActions.FindMailSentFromHere, (mailId) =>
          Effect.succeed(mails[mailId] ?? null),
        ),
      ),
    ),
  ),
);

const layerIntake = Layer.mergeAll(
  ServerEnvironment.layerIdentity,
  Identity.layerBase.pipe(Layer.provide(layerDatabase)),
  Identity.Overrides.layerStub,
).pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-quick-actions-" }).pipe(
      Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(FetchHttpClient.layer),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project:quick-actions"),
    title: "Before",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const click = (
    id: string,
    from: QuickActions.QuickActionFrom,
    fields: Partial<QuickActions.MessageDispatchCommand> = {},
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text: "Yes, rename it.",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
      quickActionClick: { actionId: rename.id, text: "", from },
      ...fields,
    });
  const read = projections.getThreadRecords(threadId, ["messages"]).pipe(
    Effect.map(({ thread, messages }) => ({
      title: thread.title,
      texts: messages.map((message) => message.text),
      taken: messages.flatMap((message) => message.context?.quickAction ?? []),
    })),
  );
  return { orchestrator, projections, click, read };
});

const fromOwnMail = { type: "mail", mailId: "mail:own", key: Redacted.make("key:right") } as const;

it.effect.each([
  ["a mail an agent sent", { ...fromOwnMail, mailId: "mail:agent" }],
  ["a mail this server never sent", { ...fromOwnMail, mailId: "mail:unknown" }],
  ["a mail about another thread", { ...fromOwnMail, mailId: "mail:other-thread" }],
  ["a reply under another key", { ...fromOwnMail, key: Redacted.make("key:wrong") }],
  [
    "a mail whose action is no longer the one offered",
    { ...fromOwnMail, mailId: "mail:older-offer" },
  ],
] as const)("%s goes in as a plain message and moves nothing", ([, from]) =>
  Effect.gen(function* () {
    const { click, read } = yield* setup;
    yield* click("reply", from);
    assert.deepEqual(yield* read, { title: "Before", texts: ["Yes, rename it."], taken: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("counts the action in a mail of its own once, and a second reply as plain words", () =>
  Effect.gen(function* () {
    const { orchestrator, click, read } = yield* setup;
    yield* click("first", fromOwnMail);
    assert.deepEqual(yield* read, {
      title: "After",
      texts: ["Yes, rename it."],
      taken: [{ ...rename, mailId: "mail:own" }],
    });

    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("offered-again"),
      threadId,
      title: "Before",
    });
    yield* click("second", fromOwnMail, { text: "Again" });
    const after = yield* read;
    assert.equal(after.title, "Before");
    assert.deepEqual(after.texts, ["Yes, rename it.", "Again"]);
    assert.lengthOf(after.taken, 1);
  }).pipe(Effect.provide(layerTest)),
);

const offered = { runId: RunId.make("run:source"), actions: [rename] };

it.effect.each([
  ["an agent", { createdBy: "agent", creationSource: "mcp" }],
  ["a schedule", { scheduledTaskId: ScheduledTaskId.make("schedule:one") }],
  ["another thread", { senderThreadId: ThreadId.make("thread:other") }],
  [
    "a linked machine",
    {
      linkedSender: {
        environmentId: EnvironmentId.make("environment:other"),
        threadId: ThreadId.make("thread:other"),
        title: "Elsewhere",
      },
    },
  ],
] as const)("%s can't click, on a socket or from a mail", ([, sender]) =>
  Effect.gen(function* () {
    const { click, read } = yield* setup;
    const error = yield* Effect.flip(click("socket", { type: "socket", offer: offered }, sender));
    assert.equal(error._tag, "OrchestratorQuickActionNotOfferedError");
    yield* click("mail", fromOwnMail, sender);
    assert.deepEqual(yield* read, { title: "Before", texts: ["Yes, rename it."], taken: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("drops a click and a taken action that a client writes into its own message", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, read } = yield* setup;
    const decoded = yield* decodeCommand({
      type: "message.dispatch",
      commandId: "forged",
      threadId,
      messageId: "forged",
      text: "Yes, rename it.",
      context: { version: 1, records: [], quickAction: { ...rename, mailId: "mail:own" } },
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
      quickActionClick: { actionId: rename.id, text: "", from: fromOwnMail },
    });
    yield* orchestrator.dispatch(decoded);
    assert.deepEqual(yield* read, { title: "Before", texts: ["Yes, rename it."], taken: [] });

    const opened = ThreadId.make("thread:opened-with-a-forged-click");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("forged-create"),
      threadId: opened,
      projectId: ProjectId.make("project:quick-actions"),
      title: "Opened",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      initialMessage: {
        messageId: MessageId.make("forged-first"),
        text: "Yes, rename it.",
        context: { version: 1, records: [], quickAction: rename },
        attachments: [],
      },
    });
    const { messages } = yield* projections.getThreadRecords(opened, ["messages"]);
    assert.deepEqual(
      messages.map(({ text, context }) => [text, context?.quickAction]),
      [["Yes, rename it.", undefined]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a socket's click sends the offered words, and nothing once they are not on offer", () =>
  Effect.gen(function* () {
    const { read } = yield* setup;
    const click = (id: string, action: ComposerAction, actionId = action.id) =>
      sendQuickAction(
        {
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          creationSource: "web",
          offer: { runId: RunId.make("run:source"), actions: [action] },
          actionId,
          typed: "Today, please.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        },
        { managesProviders: false },
      ).pipe(Effect.map(({ type }) => type));

    assert.equal(yield* click("reworded", { ...rename, says: "Delete it." }), "stale");
    assert.equal(yield* click("unknown", rename, "delete"), "stale");
    assert.deepEqual((yield* read).texts, []);

    assert.equal(yield* click("click", rename), "sent");
    assert.equal(yield* click("click", rename), "sent");
    assert.equal(yield* click("second-click", rename), "stale");
    assert.deepEqual(yield* read, {
      title: "After",
      texts: ["Yes, rename it.\n\nToday, please."],
      taken: [rename],
    });
  }).pipe(Effect.provide(Layer.merge(layerTest, layerIntake))),
);
