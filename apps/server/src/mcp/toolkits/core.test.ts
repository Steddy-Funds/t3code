import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatImageAttachment,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitRefName,
  MailId,
  MessageId,
  NodeId,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ComputeFailure,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import type { ComputeAuthority } from "../../compute/ComputePorts.ts";
import { layerStub } from "../../compute/ComputeService.testkit.ts";
import { failure } from "../../compute/Core.ts";
import * as ServerConfig from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
} from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as ThreadArtifacts from "../../persistence/ThreadArtifacts.ts";
import { screenerChatOf } from "../../mailbox/mailScreenerChat.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { EMPTY_RECORD } from "../../threadRecords/threadRecordText.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import * as ToolFailures from "../ToolFailures.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import { McpAttachmentInput } from "./attachment/input.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";

const environmentId = EnvironmentId.make("mcp-core-environment");
const threadId = ThreadId.make("mcp-core-thread");
const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");
const screeningChat = screenerChatOf(MailId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e11"));

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  sessionId = "session-1",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${sessionId}`,
  thread: undefined,
  client: { sessionId, label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

interface CoreSupportOptions {
  readonly adapterRegistry?: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>;
  readonly prefix?: string;
  readonly seedThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => Partial<ScheduledTaskService.ScheduledTaskService["Service"]>;
}

const seedThreadsLayer = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (shells.length === 0) return;
      const eventSink = yield* EventSink.EventSinkV2;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = shells.flatMap((shell, index) => {
        const threadEvent: OrchestrationV2DomainEvent = {
          id: EventId.make(`seed:core:thread:${index}`),
          type: "thread.created",
          threadId: shell.id,
          occurredAt: shell.createdAt,
          payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
        };
        if (shell.activeRunId === null) return [threadEvent];
        const runEvent: OrchestrationV2DomainEvent = {
          id: EventId.make(`seed:core:run:${index}`),
          type: "run.created",
          threadId: shell.id,
          runId: shell.activeRunId,
          occurredAt: shell.createdAt,
          payload: {
            id: shell.activeRunId,
            threadId: shell.id,
            ordinal: 1,
            providerInstanceId: shell.providerInstanceId,
            modelSelection: shell.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`msg:core:${index}`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: shell.createdAt,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        };
        return [threadEvent, runEvent];
      });
      yield* eventSink.write({ events });
    }),
  );

const layerCoreSupport = (options: CoreSupportOptions = {}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    ...(options.adapterRegistry ? { adapterRegistry: options.adapterRegistry } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    prefix: options.prefix ?? "t3-mcp-core-",
    name: "mcp-core",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = seedThreadsLayer(options.seedThreads ?? []).pipe(
    Layer.provideMerge(layerBase),
  );
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              ...options.wrapThreads!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));
  const layerScheduledTasks =
    options.wrapScheduledTasks === undefined
      ? Layer.empty
      : Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, (real) =>
            ScheduledTaskService.ScheduledTaskService.of({
              ...real,
              ...options.wrapScheduledTasks!(real),
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  return Layer.mergeAll(
    layerSupport,
    layerThreads,
    layerScheduledTasks,
    DocumentText.layer.pipe(Layer.provide(layerSupport)),
    FetchHttpClient.layer,
  );
};

const layerThreadServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

const layerOrchestratorServer = (options: CoreSupportOptions = {}) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerCoreSupport(options)),
  );

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadServer({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
    ),
  ),
);

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("does not exist");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-html-render-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId: RunId.make("mcp-core-run"),
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("mcp-core-full-run"),
              }),
            ],
          }),
        ),
      ),
    ),
  ),
);

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(
          layerCoreSupport({ seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)] }),
        ),
      ),
    ),
  ),
);

it.effect("offers quick actions on the calling thread's own running turn only", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const idleThreadId = ThreadId.make("mcp-core-idle-thread");
  const activeRunId = RunId.make("run:mcp-core");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const offer = (caller: ThreadId, args: Record<string, unknown>) =>
      server.callTool({ name: "t3_quick_actions", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: { ...scope.thread!, threadId: caller },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const actions = [
      { label: " Merge it ", says: "Yes, merge the change." },
      { label: "Not yet", says: "Not yet" },
    ];
    expect((yield* offer(threadId, { actions })).structuredContent).toEqual({ offered: 2 });
    expect(declaredFailure(yield* offer(idleThreadId, { actions }))).toMatchObject({
      code: "parent_not_active",
    });
    expect(
      yield* offer(threadId, { actions, threadId: idleThreadId }).pipe(Effect.flip),
    ).toMatchObject({ message: expect.stringContaining('Unknown argument "threadId"') });
    expect(dispatched).toMatchObject([
      {
        type: "thread.quick-actions.set",
        threadId,
        runId: activeRunId,
        actions: [{ label: "Merge it", says: "Yes, merge the change." }, { label: "Not yet" }],
      },
    ]);
    yield* offer(threadId, { actions });
    const ids = dispatched.flatMap((command) =>
      command.type === "thread.quick-actions.set" ? command.actions.map(({ id }) => id) : [],
    );
    expect(new Set(ids).size).toBe(4);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerQuickActionsToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          layerCoreSupport({
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId }),
              McpToolAccessTestkit.liveThreadShell(idleThreadId, { activeRunId: null }),
            ],
            wrapThreads: () => ({
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          }),
        ),
      ),
    ),
  );
});

it.effect("offers and clears a composer panel on the calling thread's running turn only", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const idleThreadId = ThreadId.make("mcp-core-panel-idle-thread");
  const activeRunId = RunId.make("run:mcp-core-panel");
  let rejectNextDispatch = false;
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const offer = (caller: ThreadId, args: Record<string, unknown>, sandbox = false) =>
      server.callTool({ name: "t3_composer_panel", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          ...(sandbox ? { compute: "bound_root" as const } : {}),
          thread: { ...scope.thread!, threadId: caller },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    const panelHtml =
      "<!doctype html><button onclick=\"window.t3Fill('10% us-east')\">Pick</button>";
    const offered = yield* offer(threadId, {
      panel: {
        title: " Rollout picker ",
        height: 999,
        html: panelHtml,
      },
    });
    expect(offered.isError, JSON.stringify(offered.content)).not.toBe(true);
    expect(offered.structuredContent).toEqual({ offered: true });
    expect(
      yield* mcpSessions.takeHtmlRender(threadId, {
        html: panelHtml,
        title: "Rollout picker",
        height: 999,
      }),
    ).toBe(undefined);
    expect(dispatched).toHaveLength(1);
    const setCommand = dispatched[0];
    expect(setCommand).toMatchObject({
      type: "thread.composer-panel.set",
      threadId,
      runId: activeRunId,
      panel: {
        title: "Rollout picker",
        height: 384,
      },
    });
    const attachmentId =
      setCommand?.type === "thread.composer-panel.set" && setCommand.panel !== null
        ? setCommand.panel.page.attachmentId
        : "";
    const storedPath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    expect(storedPath).not.toBeNull();
    expect(yield* fileSystem.exists(storedPath!)).toBe(true);

    expect((yield* offer(threadId, { panel: null })).structuredContent).toEqual({ offered: false });
    expect(dispatched[1]).toMatchObject({
      type: "thread.composer-panel.set",
      threadId,
      runId: activeRunId,
      panel: null,
    });

    expect(
      declaredFailure(
        yield* offer(idleThreadId, {
          panel: { title: "Idle", height: 180, html: "<p>Idle</p>" },
        }),
      ),
    ).toMatchObject({ code: "parent_not_active" });

    expect(
      yield* offer(threadId, {
        panel: null,
        threadId: idleThreadId,
      }).pipe(Effect.flip),
    ).toMatchObject({ message: expect.stringContaining('Unknown argument "threadId"') });

    expect(
      declaredFailure(
        yield* offer(threadId, {
          panel: { title: "File", height: 180, path: "/t3-missing-dir/panel.html" },
        }),
      ),
    ).toMatchObject({ code: "capability_denied" });
    for (const html of [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>"><img src="/t3-missing-dir/private.png"></p>',
      '<html title="<head>"><img src="/t3-missing-dir/private.png"></html>',
    ]) {
      expect(
        declaredFailure(
          yield* offer(threadId, {
            panel: {
              title: "Image",
              height: 180,
              html,
            },
          }),
        ),
        html,
      ).toMatchObject({ code: "capability_denied" });
    }
    expect(
      declaredFailure(
        yield* offer(fullAccessThreadId, {
          panel: { title: "File", height: 180, path: "/t3-missing-dir/panel.html" },
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });

    const fromSandbox = yield* offer(
      fullAccessThreadId,
      { panel: { title: "Sandbox file", height: 150, path: "/sandbox/panel.html" } },
      true,
    );
    expect(fromSandbox.isError, JSON.stringify(fromSandbox.content)).not.toBe(true);
    expect(fromSandbox.structuredContent).toEqual({ offered: true });
    expect(
      declaredFailure(
        yield* offer(
          fullAccessThreadId,
          {
            panel: { title: "Sandbox image", height: 150, html: '<img src="/private.png">' },
          },
          true,
        ),
      ),
    ).toMatchObject({ code: "capability_denied" });
    const beforeFiles = yield* fileSystem.readDirectory(config.attachmentsDir);
    rejectNextDispatch = true;
    expect(
      declaredFailure(
        yield* offer(threadId, {
          panel: { title: "Rejected", height: 180, html: "<p>Should clean up</p>" },
        }),
      ),
    ).toMatchObject({ code: "orchestration_error" });
    const afterFiles = yield* fileSystem.readDirectory(config.attachmentsDir);
    expect(afterFiles).toEqual(beforeFiles);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerComposerPanelToolkit.pipe(
        Layer.provide(
          layerStub({
            readToPublish: (_, input) => {
              expect(input).toMatchObject({
                threadId: fullAccessThreadId,
                path: "/sandbox/panel.html",
              });
              return Effect.succeed(
                new TextEncoder().encode("<!doctype html><button>Sandbox</button>"),
              );
            },
          }),
        ),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provideMerge(
          layerCoreSupport({
            prefix: "t3-mcp-composer-panel-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                activeRunId,
              }),
              McpToolAccessTestkit.liveThreadShell(fullAccessThreadId, {
                runtimeMode: "full-access",
                activeRunId: RunId.make("run:mcp-core-panel-full"),
              }),
              McpToolAccessTestkit.liveThreadShell(idleThreadId, { activeRunId: null }),
            ],
            wrapThreads: () => ({
              dispatch: (command) =>
                rejectNextDispatch
                  ? Effect.suspend(() => {
                      rejectNextDispatch = false;
                      return Effect.fail(
                        new OrchestratorCommandRejectedError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "rejected",
                        }),
                      );
                    })
                  : Effect.sync(() => {
                      dispatched.push(command);
                      return { sequence: 1, storedEvents: [] };
                    }),
            }),
          }),
        ),
      ),
    ),
  );
});

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("lets a thread in a sandbox settle itself and organize nothing else", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const organize = (args: Record<string, unknown>) =>
      server.callTool({ name: "t3_thread_organize", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          compute: "bound_root",
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    for (const args of [{ action: "archive" }, { action: "settle", threadId: "other-thread" }])
      expect(declaredFailure(yield* organize(args))).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
    expect((yield* organize({ action: "settle" })).isError).not.toBe(true);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("snoozes a thread indefinitely when an agent gives no wake time", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "snooze" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.content).toEqual([
      { type: "text", text: expect.not.stringContaining("snooze requires snoozedUntil") },
    ]);
    expect(dispatched).toMatchObject([
      { type: "thread.snooze", snoozedUntil: "9999-12-31T23:59:59.000Z" },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("background, set_priority and resume_load_pause dispatch tag and resume commands", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const organize = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_organize", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    for (const args of [
      { action: "background" },
      { action: "unbackground" },
      { action: "set_priority", priority: "low" },
      { action: "set_priority", priority: "normal" },
      { action: "set_priority", priority: "high" },
      { action: "set_priority", priority: "default" },
      { action: "resume_load_pause" },
    ]) {
      expect((yield* organize(args)).isError).not.toBe(true);
    }
    const tag = (name: string, tagged: boolean) => ({
      type: "thread.tag.set",
      threadId,
      tag: name,
      tagged,
    });
    expect(dispatched).toMatchObject([
      tag("backgrounded", true),
      tag("backgrounded", false),
      tag("priority:low", true),
      tag("priority:normal", false),
      tag("priority:high", false),
      tag("priority:normal", true),
      tag("priority:low", false),
      tag("priority:high", false),
      tag("priority:high", true),
      tag("priority:normal", false),
      tag("priority:low", false),
      tag("priority:high", false),
      tag("priority:normal", false),
      tag("priority:low", false),
      { type: "thread.metadata.update", threadId, loadPause: { resume: true } },
    ]);
    expect(declaredFailure(yield* organize({ action: "set_priority" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(dispatched).toHaveLength(15);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId)],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        wrapThreads: () => ({
          getThreadShell: () => Effect.die(new Error("private-storage-path")),
        }),
      }),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

it.effect(
  "a client caller targets any thread within its ceiling and cannot act as a thread",
  () => {
    const otherThreadId = ThreadId.make("other-project-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
      expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

      const pinned = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("auto"),
      );
      expect(pinned.isError).toBe(false);
      expect(pinned.structuredContent).toMatchObject({ sequence: expect.any(Number) });

      const aboveCeiling = yield* call(
        "t3_thread_organize",
        { action: "pin", threadId: otherThreadId },
        clientScope("approval-required"),
      );
      expect(declaredFailure(aboveCeiling)).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });

      const forked = yield* call(
        "t3_thread_transfer",
        { action: "fork", sourcePoint: { type: "latest_stable" } },
        clientScope("auto"),
      );
      expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
    }).pipe(
      Effect.provide(
        layerThreadServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
              projectId: ProjectId.make("other-project"),
            },
          ],
        }),
      ),
    );
  },
);

it.effect("an MCP pin sends its tag to pinThread, and an unknown slug names the catalog", () => {
  const pinTarget = ThreadId.make("pin-target");
  const pins: Array<{ readonly threadId: ThreadId; readonly tag?: string | undefined }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const pin = (args: Record<string, unknown>) =>
      server
        .callTool({
          name: "t3_thread_organize",
          arguments: { action: "pin", threadId: pinTarget, ...args },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect((yield* pin({})).structuredContent).toEqual({ sequence: expect.any(Number) });
    expect((yield* pin({ tag: "incident" })).isError).toBe(false);
    expect(pins).toMatchObject([
      { threadId: pinTarget, tag: undefined },
      { threadId: pinTarget, tag: "incident" },
    ]);

    expect(declaredFailure(yield* pin({ action: "unpin", tag: "focus" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(pins).toHaveLength(2);

    const unknown = declaredFailure(yield* pin({ tag: "nope" }));
    expect(unknown).toMatchObject({ code: "invalid_request" });
    expect(unknown.message).toContain("the closest of its classes: incident, focus, follow-up.");
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [McpToolAccessTestkit.liveThreadShell(pinTarget, { runtimeMode: "auto" })],
        wrapThreads: (real) => ({
          pinThread: (input) =>
            Effect.sync(() => {
              pins.push({ threadId: input.threadId, tag: input.tag });
            }).pipe(Effect.andThen(real.pinThread(input))),
        }),
      }),
    ),
  );
});

it.effect("a refused side chat says why", () => {
  const root = ThreadId.make("root-thread");
  const subagent = ThreadId.make("subagent-thread");
  const sideChat = ThreadId.make("side-chat-thread");
  const childOfRoot = (
    id: ThreadId,
    lineage: Pick<OrchestrationV2ThreadShell["lineage"], "relationshipToParent" | "sideChat">,
  ) => ({
    ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto", activeRunId: null }),
    lineage: { rootThreadId: root, parentThreadId: root, ...lineage },
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const openSideChat = (threadId: ThreadId) =>
      server
        .callTool({
          name: "t3_thread_transfer",
          arguments: { threadId, action: "fork", sideChat: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => declaredFailure(result).message),
        );
    expect(yield* openSideChat(subagent)).toBe("A subagent cannot start a side chat.");
    expect(yield* openSideChat(sideChat)).toBe("A side chat cannot start another side chat.");
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          McpToolAccessTestkit.liveThreadShell(root, { runtimeMode: "auto" }),
          childOfRoot(subagent, { relationshipToParent: "subagent" }),
          childOfRoot(sideChat, { relationshipToParent: "fork", sideChat: true }),
        ],
      }),
    ),
  );
});

it.effect("an MCP fork opens a side chat only when asked, and only as a fork", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const transfer = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_transfer", arguments: { threadId: "asked-thread", ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect((yield* transfer({ action: "fork", sideChat: true })).isError).toBe(false);
    expect(dispatched[0]).toMatchObject({
      type: "thread.fork",
      sourceThreadId: "asked-thread",
      sideChat: true,
      createdBy: "agent",
      creationSource: "mcp",
    });

    expect((yield* transfer({ action: "fork" })).isError).toBe(false);
    expect(dispatched[1]).not.toHaveProperty("sideChat");

    const mergeBack = yield* transfer({
      action: "merge_back",
      targetThreadId: "other-thread",
      sideChat: true,
    });
    expect(declaredFailure(mergeBack)).toMatchObject({ code: "invalid_request" });
    expect(dispatched).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: ["asked-thread", "other-thread"].map((id) =>
          McpToolAccessTestkit.liveThreadShell(ThreadId.make(id), { runtimeMode: "auto" }),
        ),
        // The source has no turn to fork from, so the command is recorded, not run.
        wrapThreads: () => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: dispatched.length, storedEvents: [] };
            }),
        }),
      }),
    ),
  );
});

it.effect("a read-only client reads threads and is refused every write before it runs", () => {
  const otherThreadId = ThreadId.make("other-project-thread");
  const dispatched: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({ runtimeMode: "auto" });

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: otherThreadId,
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: otherThreadId,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(otherThreadId, { runtimeMode: "auto" }),
            projectId: ProjectId.make("other-project"),
          },
        ],
        wrapThreads: (real) => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
            }).pipe(Effect.andThen(real.dispatch(command))),
        }),
      }),
    ),
  );
});

it.effect("an MCP fork is held to the user's limit for agents' tasks", () => {
  const source = ThreadId.make("source-thread");
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const effort = { id: "reasoningEffort", value: "high" };
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const forked = yield* server
      .callTool({
        name: "t3_thread_transfer",
        arguments: { threadId: source, action: "fork" },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(forked.structuredContent).toMatchObject({
      runtimeModeReason: expect.stringContaining("on this machine to Supervised"),
    });
    expect(dispatched[0]).toMatchObject({
      type: "thread.fork",
      runtimeMode: "approval-required",
      modelSelection: { options: [effort] },
    });
  }).pipe(
    Effect.provide(
      layerThreadServer({
        settings: { agentTaskMachineMode: "approval-required" },
        seedThreads: [
          {
            ...McpToolAccessTestkit.liveThreadShell(source),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5",
              options: [{ id: "_t3/session-mode", value: "yolo" }, effort],
            },
          },
        ],
        wrapThreads: () => ({
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: dispatched.length, storedEvents: [] };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  ["approval-required", ["approval-required", "full-access"]],
  ["full-access", ["approval-required"]],
] as const)("a limit of %s refuses a thread's own agent mode to %j", ([limit, refused]) => {
  const agentThreadId = ThreadId.make("agent-thread");
  const fullThreadId = ThreadId.make("full-agent-thread");
  const picks: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const configure = (
      access: "approval-required" | "full-access",
      mode: string,
      threadId = agentThreadId,
    ) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId,
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    for (const access of refused)
      expect(declaredFailure(yield* configure(access, "yolo"))).toMatchObject({
        code: "runtime_mode_escalation_denied",
      });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    const open = limit === "full-access" ? agentThreadId : fullThreadId;
    expect((yield* configure("full-access", "yolo", open)).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadServer({
        settings: { agentTaskMachineMode: limit },
        seedThreads: (
          [
            [agentThreadId, "approval-required"],
            [fullThreadId, "full-access"],
          ] as const
        ).map(([id, runtimeMode]) => ({
          ...McpToolAccessTestkit.liveThreadShell(id, {
            runtimeMode,
            interactionMode: "default",
            activeRunId: null,
          }),
          projectId: ProjectId.make("project"),
          providerInstanceId: ProviderInstanceId.make("acp-agent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("acp-agent"),
            model: "default",
            options: [{ id: "_t3/session-mode", value: "ask" }],
          },
        })),
        wrapThreads: (real) => ({
          dispatch: (command) =>
            "modelSelection" in command
              ? Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7, storedEvents: [] };
                })
              : real.dispatch(command),
        }),
      }),
    ),
  );
});

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(Effect.provide(layerOrchestratorServer())),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): ScheduledTask {
  return {
    id: ScheduledTaskId.make(id),
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: ProjectId.make("project-a"),
    threadId: null,
    sendMode: "queue",
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: {
      type: "worktree",
      baseRef: GitRefName.make("main"),
      startFromOrigin: true,
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () => {
  const upserts: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const steering = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      sendMode: "auto",
    });
    // Stored for when the task binds a thread; a new thread per run has no turn to steer.
    expect(upserts.at(-1)).toMatchObject({ sendMode: "auto" });
    expect(steering.structuredContent).toMatchObject({ sendMode: "queue" });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        wrapScheduledTasks: () => ({
          list: () =>
            Effect.succeed({
              tasks: [
                scheduledTask("task-full-access", "full-access"),
                scheduledTask("task-auto", "auto"),
              ],
            }),
          upsert: (input) =>
            Effect.sync(() => {
              upserts.push(input);
              const base = scheduledTask(input.id ?? "task-auto", "auto");
              return {
                task: {
                  ...base,
                  ...(input.title === undefined ? {} : { title: input.title }),
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
                  ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                  ...(input.threadMode === undefined ? {} : { threadMode: input.threadMode }),
                  ...(input.sendMode === undefined ? {} : { sendMode: input.sendMode }),
                  ...(input.workspaceStrategy === undefined
                    ? {}
                    : { workspaceStrategy: input.workspaceStrategy }),
                  ...(input.modelSelection === undefined
                    ? {}
                    : { modelSelection: input.modelSelection }),
                  ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
                  ...(input.interactionMode === undefined
                    ? {}
                    : { interactionMode: input.interactionMode }),
                },
              };
            }),
        }),
      }),
    ),
  );
});

it.effect.each([
  { toolName: "t3_thread_interrupt", args: {} },
  { toolName: "t3_thread_force_stop", args: { runId: "run:active" } },
  { toolName: "t3_workflow_stop", args: { subagentId: "workflow-coordinator" } },
])(
  "a caller cannot use $toolName on a thread that runs above its own modes",
  ({ toolName, args }) => {
    const targetThreadId = ThreadId.make("full-access-thread");
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: targetThreadId,
            ...args,
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [
            {
              ...McpToolAccessTestkit.liveThreadShell(targetThreadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: null,
              }),
              projectId: ProjectId.make("project-a"),
            },
          ],
          wrapThreads: () => ({
            stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
            interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            forceStopThread: () => Effect.die("force stop must not dispatch above the ceiling"),
          }),
        }),
      ),
    );
  },
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const analytics: { code?: string } = {};
      const missing = yield* callWait(["missing"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
      expect(analytics.code).toBe("task_not_found");
      const finished = yield* callWait(["finished"]).pipe(
        Effect.provideService(ToolFailures.ToolCallFailure, analytics),
      );
      // The agent reads the same failure either way; only analytics tells the two apart.
      expect(declaredFailure(finished)).toEqual(declaredFailure(missing));
      expect(analytics.code).toBe("task_not_found_finished");
    }).pipe(
      Effect.provide(
        layerOrchestratorServer({
          seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
          wrapThreads: () => ({
            awaitBackgroundTasks: ({ threadId, taskIds }) =>
              taskIds.includes("checks")
                ? Effect.succeed({ matched: taskIds, unmatched: [] })
                : Effect.fail(
                    new ThreadManagement.ThreadManagementBackgroundWaitError({
                      threadId,
                      reason: "unmatched",
                      ...(taskIds.includes("finished")
                        ? { unmatchedKind: "finished" as const }
                        : {}),
                    }),
                  ),
          }),
        }),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const workflowThreadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(workflowThreadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: workflowThreadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId: workflowThreadId,
      runId: shell.activeRunId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      completedAt: null,
      updatedAt: shell.updatedAt,
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    },
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const callerScope = clientScope("full-access");
    const read = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId: workflowThreadId, view: "activity" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId: workflowThreadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...callerScope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(callerScope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorServer({
        seedThreads: [shell],
        wrapThreads: () => ({
          getRunCount: () => Effect.succeed(1),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          stopWorkflow: (input) =>
            Effect.sync(() => {
              stopped.push(input);
            }),
        }),
      }),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () => {
  const otherThreadId = ThreadId.make("other-thread");
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: otherThreadId },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(
          layerCoreSupport({
            prefix: "t3-mcp-attachment-",
            seedThreads: [
              McpToolAccessTestkit.liveThreadShell(threadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-1"),
              }),
              McpToolAccessTestkit.liveThreadShell(otherThreadId, {
                activeRunId: RunId.make("run:mcp-core-attachment-2"),
              }),
            ],
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "lets an agent read its own and its parents' thread records, and others with full access",
  () => {
    const parent = ThreadId.make("record-parent");
    const child = ThreadId.make("record-child");
    const other = ThreadId.make("record-other");
    const gone = ThreadId.make("record-gone");
    const shell = (id: ThreadId, runtimeMode: "auto" | "full-access" = "auto") =>
      McpToolAccessTestkit.liveThreadShell(id, {
        runtimeMode,
        activeRunId: RunId.make(`run:${id}`),
      });
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        caller: ThreadId,
        subagent = false,
      ) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: caller, subagent },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const secret = "ghp_abcdefghijklmnop1234567890";
      const note = (text: string) => ({ name: "design", text });
      expect((yield* call("t3_record_note", note(`Tabs ${secret}`), parent)).isError).toBe(false);
      expect((yield* call("t3_record_note", note("Other"), other)).isError).toBe(false);
      expect(declaredFailure(yield* call("t3_record_note", note("No"), child, true))).toMatchObject(
        {
          code: "invalid_request",
        },
      );

      const inherited = yield* call("t3_record_read", { note: "design" }, child, true);
      expect(inherited.structuredContent).toMatchObject({
        threadId: parent,
        text: "Tabs [redacted]",
        cloudflare: "off",
      });
      const later = yield* call("t3_record_history", { note: "design" }, child, true);
      expect(declaredFailure(later)).toMatchObject({ code: "invalid_request" });
      const denied = { code: "capability_denied" };
      expect(
        declaredFailure(yield* call("t3_record_history", { threadId: other }, child, true)),
      ).toMatchObject(denied);
      expect(
        declaredFailure(yield* call("t3_record_read", { threadId: other }, child, true)),
      ).toMatchObject(denied);
      expect(declaredFailure(yield* call("t3_record_list", {}, parent))).toMatchObject(denied);
      const allowed = yield* call(
        "t3_record_read",
        { threadId: other, note: "design" },
        fullAccessThreadId,
      );
      expect(allowed.structuredContent).toMatchObject({ threadId: other, text: "Other" });

      const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
      const now = "2026-12-23T10:00:00.000Z";
      yield* artifacts.setNote({ threadId: gone, name: "design", text: "Kept", now });
      const read = (caller: ThreadId) =>
        call("t3_record_read", { threadId: gone, note: "design" }, caller);
      expect((yield* read(fullAccessThreadId)).structuredContent).toMatchObject({
        text: "Kept",
        deletedAt: now,
      });
      expect(declaredFailure(yield* read(parent))).toMatchObject(denied);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadRecordToolkit.pipe(
          Layer.provide(ServerSettings.layerTest({ threadRecords: { enabled: true } })),
          Layer.provideMerge(ThreadArtifacts.layer),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(
            layerCoreSupport({
              prefix: "t3-mcp-record-",
              seedThreads: [
                shell(parent),
                shell(other),
                { ...shell(gone), deletedAt: DateTime.makeUnsafe("2026-12-23T10:00:00.000Z") },
                {
                  ...shell(child),
                  lineage: {
                    rootThreadId: parent,
                    parentThreadId: parent,
                    relationshipToParent: "subagent",
                  },
                },
                shell(fullAccessThreadId, "full-access"),
              ],
            }),
          ),
        ),
      ),
    );
  },
);

it.effect("keeps a thread in a sandbox to its own line, and its files to the sandbox", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    yield* fs.writeFileString(path.join(checkout, "plan.md"), "The machine's");
    const parent = ThreadId.make("sandbox-parent");
    const full = ThreadId.make("sandbox-full");
    const narrow = ThreadId.make("sandbox-narrow");
    // Full access itself, under a thread whose mode was lowered.
    const lowered = ThreadId.make("sandbox-lowered");
    const other = ThreadId.make("sandbox-other");
    const shell = (id: ThreadId, runtimeMode: "auto" | "full-access" = "full-access") => ({
      ...McpToolAccessTestkit.liveThreadShell(id, {
        runtimeMode,
        activeRunId: RunId.make(`run:${id}`),
      }),
      worktreePath: checkout,
      ...(id === full || id === narrow || id === lowered
        ? {
            lineage: {
              rootThreadId: parent,
              parentThreadId: parent,
              relationshipToParent: "subagent" as const,
            },
          }
        : {}),
    });
    let file: Effect.Effect<Uint8Array, ComputeFailure> = Effect.succeed(
      new TextEncoder().encode("The sandbox's, with hunter2"),
    );
    const sandbox = layerStub({
      authority: (_, { threadId }) =>
        Effect.succeed({
          runtimeMode: threadId === lowered ? "auto" : "full-access",
          interactionMode: "default",
        } as ComputeAuthority),
      readToPublish: () => file,
      hideSavedValues: (_, found) =>
        Effect.succeed(String(found).replaceAll("hunter2", "***") as typeof found),
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const artifacts = yield* ThreadArtifacts.ThreadArtifacts;
      const call = (
        name: string,
        args: Record<string, unknown>,
        caller: ThreadId,
        compute: McpInvocationContext.McpComputeAccess = "bound",
      ) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            compute,
            thread: { ...scope.thread!, threadId: caller },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const now = "2026-12-23T10:00:00.000Z";
      for (const threadId of [narrow, other])
        yield* artifacts.setNote({ threadId, name: "own", text: `Of ${threadId}`, now });

      const save = call("t3_record_note", { name: "plan", path: "plan.md" }, parent, "bound_root");
      expect((yield* save).structuredContent).toMatchObject({
        warning: expect.stringContaining("replaced"),
      });
      const plan = { threadId: parent, note: "plan" };
      const read = yield* call("t3_record_read", plan, full);
      expect(read.structuredContent).toMatchObject({ text: "The sandbox's, with ***" });
      expect(read.structuredContent).not.toHaveProperty("path");

      // What T3 copies from the thread's `keep` folder is read like a note, and written by T3 only.
      const kept = "keep/Results (2)/a.csv";
      yield* artifacts.setNote({ threadId: other, name: kept, text: "a,b", now });
      expect(
        (yield* call("t3_record_read", { note: kept }, other)).structuredContent,
      ).toMatchObject({ text: "a,b", notes: ["own", kept] });
      const taken = { name: "keep/plan.md", text: "By hand" };
      expect(declaredFailure(yield* call("t3_record_note", taken, other))).toMatchObject({
        message: expect.stringContaining("Change the file there"),
      });

      const denied = { code: "capability_denied" };
      for (const caller of [narrow, lowered])
        expect(declaredFailure(yield* call("t3_record_read", plan, caller))).toMatchObject(denied);
      expect(declaredFailure(yield* call("t3_record_read", {}, lowered))).toMatchObject({
        message: expect.stringContaining("its parent's is closed to it"),
      });
      expect((yield* call("t3_record_read", {}, narrow)).structuredContent).toMatchObject({
        threadId: narrow,
        parents: [],
      });
      for (const name of ["t3_record_read", "t3_record_history"]) {
        const failed = yield* call(name, { threadId: other }, parent, "bound_root");
        expect(declaredFailure(failed)).toMatchObject(denied);
        const elsewhere = { environmentId: EnvironmentId.make("another-machine") };
        expect(declaredFailure(yield* call(name, elsewhere, parent, "bound_root"))).toMatchObject({
          message: expect.stringContaining("record of another machine"),
        });
      }

      // Whatever keeps the sandbox from answering, the machine's file of that name is not read.
      for (const [refused, reason] of [
        [failure("unavailable"), "has ended or did not answer"],
        [failure("outcome_unknown"), "has ended or did not answer"],
        [failure("stale_binding"), "sandbox changed"],
        [failure("not_found"), "There is no file"],
        [failure("denied", "grant"), "In this thread's mode"],
        [failure("denied", "roots"), "outside"],
        [failure("denied", "withheld"), "suggests logins"],
        [failure("denied", "saved_value"), "saved for this project"],
        [failure("invalid_request", "quota"), "plan.md"],
      ] as const) {
        file = refused;
        expect(declaredFailure(yield* save)).toMatchObject({
          message: expect.stringContaining(reason),
        });
      }
      file = Effect.succeed(new Uint8Array([0x89, 0x50, 0x00]));
      expect(declaredFailure(yield* save)).toMatchObject({ code: "invalid_request" });
      const notes = yield* artifacts.notes(parent);
      expect(notes).toEqual([{ name: "plan", text: "The sandbox's, with ***" }]);
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadRecordToolkit.pipe(
          Layer.provide(sandbox),
          Layer.provide(ServerSettings.layerTest({ threadRecords: { enabled: true } })),
          Layer.provideMerge(ThreadArtifacts.layer),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(
            layerCoreSupport({
              prefix: "t3-mcp-sandbox-record-",
              seedThreads: [
                shell(parent),
                shell(full),
                shell(narrow, "auto"),
                shell(lowered),
                shell(other),
              ],
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("saves a design file as it is, from where the thread may read, and finds it again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const checkout = path.join(root, "checkout");
    yield* fs.makeDirectory(path.join(checkout, "ux"), { recursive: true });
    const write = (file: string, content: string | Uint8Array) =>
      typeof content === "string"
        ? fs.writeFileString(path.join(root, file), content)
        : fs.writeFile(path.join(root, file), content);
    const feature = "\uFEFFFeature: Unlink a bank\r\n\r\n  Scenario: The quokka stays, Écran  \r\n";
    const tsp = `// ${"é".repeat(200_000)}\nstruct Link {\n  accessToken: AccessToken,\n}`;
    yield* write("checkout/ux/link.feature", feature);
    yield* write("checkout/link.tsp", tsp);
    yield* write("checkout/leak.md", "Mail someone@example.com");
    yield* write("checkout/empty.md", "");
    yield* write("checkout/image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    yield* write("checkout/nul.txt", "a\0b");
    yield* write("checkout/huge.md", "a ".repeat(300_001));
    yield* write("outside.md", "Outside");
    yield* fs.symlink(path.join(root, "outside.md"), path.join(checkout, "linked.md"));
    yield* fs.symlink(root, path.join(checkout, "up"));
    yield* fs.link(path.join(root, "outside.md"), path.join(checkout, "hard.md"));

    const own = ThreadId.make("design-own");
    const shell = (id: ThreadId, runtimeMode: "auto" | "full-access") => ({
      ...McpToolAccessTestkit.liveThreadShell(id, {
        runtimeMode,
        activeRunId: RunId.make(`run:${id}`),
      }),
      worktreePath: checkout,
    });
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const config = yield* ServerConfig.ServerConfig;
      const call = (name: string, args: Record<string, unknown>, caller: ThreadId = own) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: caller },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const save = (file: string, caller?: ThreadId) =>
        call("t3_record_note", { name: "taken", path: file }, caller);

      const files = [
        ["plaid-unlink/link.feature", "ux/link.feature", feature],
        ["plaid-unlink/link.tsp", path.join(checkout, "link.tsp"), tsp],
      ] as const;
      for (const [name, file, text] of files) {
        const saved = yield* call("t3_record_note", { name, path: file });
        expect(saved.isError).toBe(false);
        expect(saved.structuredContent).not.toHaveProperty("warning");
        const read = yield* call("t3_record_read", { note: name });
        expect((read.structuredContent as { readonly text: string }).text === text).toBe(true);
        expect(read.structuredContent).toMatchObject({
          path: expect.stringMatching(new RegExp(`/notes/${name}$`, "u")),
        });
      }

      const refusals = [
        ["../outside.md", "capability_denied", "outside"],
        ["../nowhere.md", "capability_denied", "outside"],
        [path.join(root, "outside.md"), "capability_denied", "outside"],
        ["linked.md", "capability_denied", "outside"],
        ["up/outside.md", "capability_denied", "outside"],
        ["up/nowhere/x.md", "capability_denied", "outside"],
        ["hard.md", "invalid_request", "hard link"],
        ["nowhere.md", "invalid_request", "No file"],
        ["ux", "invalid_request", "No file"],
        ["image.png", "invalid_request", "binary"],
        ["nul.txt", "invalid_request", "binary"],
        ["huge.md", "invalid_request", "too large"],
        ["empty.md", "invalid_request", "empty"],
      ] as const;
      for (const [file, code, reason] of refusals) {
        expect(declaredFailure(yield* save(file)), file).toMatchObject({
          code,
          message: expect.stringContaining(reason),
        });
      }
      for (const args of [{}, { text: "a", path: "link.tsp" }]) {
        const failed = yield* call("t3_record_note", { name: "taken", ...args });
        expect(declaredFailure(failed)).toMatchObject({ code: "invalid_request" });
      }
      expect((yield* save("ux/link.feature", screeningChat)).isError).toBe(false);
      const listed = (query: string) =>
        call("t3_record_list", { query }, fullAccessThreadId).pipe(
          Effect.map(({ structuredContent }) =>
            (
              structuredContent as {
                readonly records: ReadonlyArray<{
                  readonly threadId: ThreadId;
                  readonly matchedNotes: ReadonlyArray<string>;
                }>;
              }
            ).records.map(({ threadId, matchedNotes }) => [threadId, ...matchedNotes]),
          ),
        );
      const [featureNote, tspNote] = [files[0][0], files[1][0]];
      const sql = yield* SqlClient.SqlClient;
      const record = JSON.stringify({ ...EMPTY_RECORD, goal: 'Move "vault" links' });
      yield* sql`UPDATE thread_artifacts SET record_json = ${record} WHERE thread_id = ${own}`;
      const searches = [
        ["Outside", []],
        ["QUOKKA", [[own, featureNote]]],
        ["Écran", [[own, featureNote]]],
        ["ÉCRAN", [[own, featureNote]]],
        ["quokka nowhere", []],
        // The record's words count, the names of its fields don't.
        ['"vault" quokka', [[own, featureNote]]],
        ["cursor quokka", []],
        // One word is only in the title, the other only in a note.
        ["design-own quokka", [[own, featureNote]]],
        ["plaid unlink", [[own, featureNote, tspNote]]],
        ["accesstoken  plaid", [[own, tspNote, featureNote]]],
      ] as const;
      for (const [query, found] of searches) expect(yield* listed(query), query).toEqual(found);

      expect((yield* save("leak.md")).structuredContent).toMatchObject({
        notes: ["plaid-unlink/link.feature", "plaid-unlink/link.tsp", "taken"],
        warning: expect.stringContaining("replaced"),
      });
      expect((yield* save("../outside.md", fullAccessThreadId)).isError).toBe(false);
      const key = path.join(config.secretsDir, "key");
      yield* fs.makeDirectory(config.secretsDir, { recursive: true });
      yield* fs.writeFileString(key, "Private");
      expect(declaredFailure(yield* save(key, fullAccessThreadId))).toMatchObject({
        code: "capability_denied",
      });
    }).pipe(
      Effect.provide(
        McpHttpServer.layerThreadRecordToolkit.pipe(
          Layer.provide(ServerSettings.layerTest({ threadRecords: { enabled: true } })),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(
            layerCoreSupport({
              prefix: "t3-mcp-design-",
              seedThreads: [
                shell(own, "auto"),
                shell(fullAccessThreadId, "full-access"),
                shell(screeningChat, "auto"),
              ],
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("replays an attachment send after the client loses the reply", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation = clientScope("full-access"),
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const upload = { type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 4 };
    const prepared = yield* call("t3_attachment_prepare_upload", { upload });
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    yield* fs.writeFile(path.join(config.attachmentsDir, `${attachmentId}.png`), new Uint8Array(4));
    const input = {
      threadId,
      clientRequestId: "lost-reply",
      message: "Check this",
      attachments: [{ ...upload, id: attachmentId }],
    };
    const send = (args: Record<string, unknown>, caller = clientScope("full-access")) =>
      call("t3_thread_send_attachments", args, caller);
    const [original, concurrent] = yield* Effect.all([send(input), send(input)], {
      concurrency: 2,
    });
    expect(original.isError).toBe(false);
    expect(concurrent.structuredContent).toEqual(original.structuredContent);
    expect((yield* call("t3_attachment_discard", { attachmentId })).isError).toBe(false);

    const retry = yield* send(input);
    expect(retry.structuredContent).toEqual(original.structuredContent);
    expect(declaredFailure(yield* send(input, clientScope("approval-required")))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(declaredFailure(yield* send({ ...input, message: "Different" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(
      declaredFailure(
        yield* send({
          ...input,
          attachments: [{ ...upload, id: attachmentId, name: "other.png" }],
        }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    const records = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    expect(records.messages).toHaveLength(1);
    expect(records.runs).toHaveLength(1);
    expect(retry.structuredContent).toMatchObject({
      threadId,
      messageId: records.messages[0]!.id,
      runId: records.runs[0]!.id,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toHaveLength(1);

    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.turn).toMatchObject({
      runId: records.runs[0]!.id,
      message: {
        messageId: records.messages[0]!.id,
        attachments: records.messages[0]!.attachments,
      },
    });

    const fresh = {
      threadId,
      message: input.message,
      attachments: records.messages[0]!.attachments,
    };
    const other = clientScope("full-access", "other");
    expect((yield* send({ ...fresh, clientRequestId: input.clientRequestId }, other)).isError).toBe(
      false,
    );
    expect((yield* send({ ...fresh, clientRequestId: "next" })).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    expect((yield* send(fresh)).isError).toBe(false);
    const after = yield* threads.getThreadRecords(threadId, ["messages"]);
    expect(after.messages.filter((message) => message.createdBy === "agent")).toHaveLength(5);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(AssetSigner.layer),
        Layer.provideMerge(
          layerCoreSupport({
            seedThreads: [McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null })],
            adapterRegistry: ProviderAdapterRegistry.layerSingle(
              McpToolkitSupport.makeScriptedProviderAdapter({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5",
                cwd: process.cwd(),
                capabilities: CodexProviderCapabilities,
                turns,
              }),
            ),
          }),
        ),
      ),
    ),
  );
});
