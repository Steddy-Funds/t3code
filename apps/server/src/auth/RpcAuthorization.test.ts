import {
  AuthComputeAdminScope,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  AuthEnvironmentMaintainScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  FireDeliveryId,
  FireError,
  ProviderDriverKind,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  ProjectId,
  IssueTrackerKind,
  SecretProviderId,
  ThreadId,
  TurnItemId,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  type CodeIntelError,
  CommandId,
  type EnvironmentAuthorizationError,
  mcpClientScopes,
  MessageId,
  RunAttemptId,
  RunId,
  WS_METHODS,
  WsRpcGroup,
  clientRpcRequiredScopes,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import { projectCommandsForScopes } from "../ws.ts";
import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("requires both the administrative grant and every delegated compute privilege", () => {
    const raw = {
      clientRequestId: "grant",
      threadId: "primary",
      expiresAtMs: 1000,
      scope: {
        kind: "raw",
        environmentId: "peer",
        roots: ["/project"],
        operations: ["read", "exec"],
      },
    };
    expect(clientRpcRequiredScopes(WS_METHODS.computeGrant, raw)).toEqual([
      AuthComputeAdminScope,
      AuthAccessWriteScope,
      AuthFilesystemReadScope,
      AuthTerminalOperateScope,
    ]);
    const deploys = { ...raw.scope, operations: ["read"], deploy: { command: "make" } };
    expect(clientRpcRequiredScopes(WS_METHODS.computeGrant, { ...raw, scope: deploys })).toEqual([
      AuthComputeAdminScope,
      AuthAccessWriteScope,
      AuthFilesystemWriteScope,
      AuthTerminalOperateScope,
    ]);
    expect(
      clientRpcRequiredScopes(WS_METHODS.computeDispatch, {
        clientRequestId: "op",
        bindingRevision: 1,
        threadId: "primary",
        operation: { kind: "git", cwd: "/project", args: ["status"] },
      }),
    ).toEqual([AuthOrchestrationReadScope, AuthSourceControlWriteScope, AuthTerminalOperateScope]);
  });

  it("lets nobody start a thread with a machine who could not grant it", () => {
    const launch = {
      commandId: "launch",
      machineAccess: { environmentId: "peer", level: "run", folders: ["/work"], durationMs: 1 },
    };
    const scopes = clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
    for (const scope of [
      AuthOrchestrationOperateScope,
      ...clientRpcRequiredScopes(WS_METHODS.computeGrant, {
        clientRequestId: "grant",
        threadId: "primary",
        expiresAtMs: 1000,
        scope: {
          kind: "raw",
          environmentId: "peer",
          roots: ["/work"],
          operations: ["read", "write", "exec"],
        },
      }),
    ])
      expect(scopes).toContain(scope);
    expect(
      clientRpcRequiredScopes(ORCHESTRATION_V2_WS_METHODS.launchThread, { commandId: "launch" }),
    ).toEqual([]);
  });

  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("lets only a session that operates threads approve sending a feedback report", () => {
    // Guest links have no RPC session, and read-only sessions lack this scope.
    expect(requiredScopeForRpcMethod(WS_METHODS.agentFeedbackAnswerRequest)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("lets any reader see the machine verdict but keeps process tables behind diagnostics", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.subscribeMachine)).toBe(AuthOrchestrationReadScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetThreadResources)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.subscribeMachineProcesses)).toBe(
      AuthDiagnosticsReadScope,
    );
  });

  it("lets thread readers observe and refresh checkout branches", () => {
    for (const method of [WS_METHODS.subscribeVcsBranch, WS_METHODS.vcsRefreshBranch]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
    }
  });

  it("lets file readers see a task folder and takes source control to add a repository to it", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceTaskFolder)).toBe(AuthFilesystemReadScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceAddTaskFolderRepository)).toBe(
      AuthSourceControlWriteScope,
    );
  });

  it("still lets readers load settings the way installed Swift clients ask", () => {
    expect(requiredScopeForRpcMethod("server.getSettings")).toBe(AuthOrchestrationReadScope);
  });

  it("permits project layout commands only for sessions that may operate threads or terminals", () => {
    expect(projectCommandsForScopes([AuthSourceControlWriteScope])).toBe("request-not-permitted");
    expect(
      projectCommandsForScopes([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
    ).toBe("permitted");
    expect(projectCommandsForScopes([AuthSourceControlWriteScope, AuthTerminalOperateScope])).toBe(
      "permitted",
    );
  });

  it("requires terminal operate scope to approve layout commands, excluding broad agent sessions", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceApproveLayoutCommands)).toBe(
      AuthTerminalOperateScope,
    );
    expect(mcpClientScopes("full-access")).not.toContain(AuthTerminalOperateScope);
  });

  it("lets readers see the mailbox but takes operate scope to act in it as the user", () => {
    const methods = Object.values(WS_METHODS).filter((method) => method.startsWith("mailbox."));
    const forReaders = methods.filter(
      (method) => RPC_REQUIRED_SCOPES[method] === AuthOrchestrationReadScope,
    );
    expect(forReaders.toSorted()).toEqual([
      WS_METHODS.mailboxClosed,
      WS_METHODS.mailboxGet,
      WS_METHODS.mailboxGuidelines,
      WS_METHODS.mailboxLogo,
      WS_METHODS.mailboxPushKey,
      WS_METHODS.mailboxSubscribe,
    ]);
    for (const method of methods.filter((candidate) => !forReaders.includes(candidate))) {
      const required =
        method === WS_METHODS.mailboxSetApnsKey
          ? [AuthAccessWriteScope, AuthSettingsWriteScope, AuthProvidersManageScope]
          : method === WS_METHODS.mailboxRemoveDevice ||
              method === WS_METHODS.mailboxSetDeviceEnabled
            ? [AuthSettingsWriteScope]
            : [AuthOrchestrationOperateScope];
      expect(RPC_REQUIRED_SCOPES[method]).toBe(required[0]);
      expect(clientRpcRequiredScopes(method, undefined)).toEqual(required);
    }
  });

  it("lets readers inspect workflow runs while keeping steering behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workflowsGet)).toBe(AuthOrchestrationReadScope);
    for (const method of [
      WS_METHODS.workflowsAnswer,
      WS_METHODS.workflowsResume,
      WS_METHODS.workflowsCancel,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  it.effect("refuses admin inventory to an ordinary paired client before reading any targets", () =>
    Effect.gen(function* () {
      const inventory = WS_METHODS.computeSubscribeInventory;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof inventory> =>
            tag !== inventory,
        ),
      );
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(inventory, () => Effect.die("inventory handler must not run")),
            RpcAuthorization.layer(AuthStandardClientScopes),
          ),
        ),
      );
      expect(yield* client[inventory]({}).pipe(Stream.runDrain, Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthComputeAdminScope,
      });
    }),
  );

  it.effect("refuses a click on a quick action to a client that may only read", () =>
    Effect.gen(function* () {
      const method = ORCHESTRATION_V2_WS_METHODS.sendQuickAction;
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
        ),
      );
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(method, () => Effect.die("the click must not run")),
            RpcAuthorization.layer([AuthOrchestrationReadScope]),
          ),
        ),
      );
      const click = {
        commandId: CommandId.make("click"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        creationSource: "web",
        offer: { runId: RunId.make("run"), actions: [{ id: "merge", label: "Merge it" }] },
        actionId: "merge",
        typed: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      } as const;
      expect(yield* client[method](click).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }),
  );

  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect.each([
  { scopes: [], missing: AuthOrchestrationReadScope },
  { scopes: [AuthOrchestrationReadScope], missing: AuthFilesystemReadScope },
  { scopes: [AuthFilesystemReadScope], missing: AuthOrchestrationReadScope },
  { scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope], missing: undefined },
])("turn diff file contents with scopes [$scopes] misses $missing", ({ scopes, missing }) =>
  Effect.gen(function* () {
    const method = ORCHESTRATION_V2_WS_METHODS.getTurnDiffFileContents;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof method> => tag !== method,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(method, () =>
            Effect.sync(() => {
              handled++;
              return { oldContents: "", newContents: "" };
            }),
          ),
          RpcAuthorization.layer(scopes),
        ),
      ),
    );
    const result = yield* client[method]({
      threadId: ThreadId.make("thread"),
      fromTurnCount: 0,
      toTurnCount: 1,
      path: "file.txt",
    }).pipe(Effect.exit);

    if (missing === undefined) {
      expect(result._tag).toBe("Success");
      expect(handled).toBe(1);
    } else {
      expect(yield* Effect.flip(result)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toBe(0);
    }
  }).pipe(Effect.scoped),
);

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect("reads a linked environment's thread only for a client that may read threads here", () =>
  Effect.gen(function* () {
    const linkedThreadTags = [
      WS_METHODS.peerLinksSubscribeThread,
      WS_METHODS.peerLinksThreadHistoryPage,
      WS_METHODS.peerLinksThreadItem,
      WS_METHODS.peerLinksNames,
      WS_METHODS.peerLinksSubscribeMachine,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof linkedThreadTags)[number]> =>
          !(linkedThreadTags as ReadonlyArray<string>).includes(tag),
      ),
    );
    const read: string[] = [];
    const input = {
      environmentId: EnvironmentId.make("environment-box"),
      threadId: ThreadId.make("thread:box"),
    };
    const handlers = group.toLayer({
      [WS_METHODS.peerLinksSubscribeThread]: ({ threadId }) =>
        Stream.sync(() => {
          read.push(threadId);
          return { kind: "synchronized" as const };
        }),
      [WS_METHODS.peerLinksThreadHistoryPage]: () => Effect.die("unused"),
      [WS_METHODS.peerLinksThreadItem]: ({ threadId }) =>
        Effect.sync(() => {
          read.push(threadId);
          return { item: null };
        }),
      // A thread link resolves to the linked environment by its name.
      [WS_METHODS.peerLinksNames]: () =>
        Effect.succeed({ links: [{ environmentId: input.environmentId, label: "Box" }] }),
      [WS_METHODS.peerLinksSubscribeMachine]: ({ environmentId }) =>
        Stream.sync(() => {
          read.push(environmentId);
          return { type: "unavailable" as const, message: "Box did not answer." };
        }),
    });
    // Managing links and writing settings here say nothing about reading threads.
    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const refused = {
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    };
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeThread](input).pipe(
        Stream.runCollect,
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadItem]({
        ...input,
        itemId: TurnItemId.make("item:1"),
      }).pipe(Effect.flip),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor: "c" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeMachine]({
        environmentId: input.environmentId,
      }).pipe(Stream.runCollect, Effect.flip),
    ).toMatchObject(refused);
    expect(read).toEqual([]);
    expect(yield* outsider[WS_METHODS.peerLinksNames]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthOrchestrationReadScope,
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(
      Array.from(yield* reader[WS_METHODS.peerLinksSubscribeThread](input).pipe(Stream.runCollect)),
    ).toEqual([{ kind: "synchronized" }]);
    expect(read).toEqual([input.threadId]);
    yield* reader[WS_METHODS.peerLinksSubscribeMachine]({
      environmentId: input.environmentId,
    }).pipe(Stream.take(1), Stream.runDrain);
    expect(read).toEqual([input.threadId, input.environmentId]);
    expect((yield* reader[WS_METHODS.peerLinksNames]({})).links).toEqual([
      { environmentId: input.environmentId, label: "Box" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pairs a client with a linked environment only for one that may hand out access", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairClient
        > => tag !== WS_METHODS.peerLinksPairClient,
      ),
    );
    let asked = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairClient, () =>
      Effect.sync(() => {
        asked++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    // Running agents and reading the access list do not include handing access out.
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* operator[WS_METHODS.peerLinksPairClient]({ environmentId }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthAccessWriteScope,
    });
    expect(asked).toBe(0);

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
    );
    expect((yield* manager[WS_METHODS.peerLinksPairClient]({ environmentId })).type).toBe(
      "unsupported",
    );
    expect(asked).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("hands out a link code or a guest link only within what the session itself holds", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairLink | typeof WS_METHODS.guestShareCreate
        > => tag !== WS_METHODS.peerLinksPairLink && tag !== WS_METHODS.guestShareCreate,
      ),
    );
    let handled = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const threadId = ThreadId.make("thread-1");
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.peerLinksPairLink, () =>
        Effect.sync(() => {
          handled++;
          return {
            type: "unsupported" as const,
            reason: "link_access" as const,
            environmentId,
            label: "Box",
            urls: [],
          };
        }),
      ),
      group.toLayerHandler(WS_METHODS.guestShareCreate, () =>
        Effect.sync(() => handled++).pipe(Effect.andThen(Effect.die("no share in this test"))),
      ),
    );
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );

    // Managing access alone is not running agents or reading threads.
    const manager = yield* clientWith([AuthAccessWriteScope]);
    expect(
      yield* manager[WS_METHODS.peerLinksPairLink]({ environmentId, access: "read-only" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(
      yield* manager[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });

    const supervisor = yield* clientWith([
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* supervisor[WS_METHODS.peerLinksPairLink]({
        environmentId,
        access: "full-access",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(0);

    expect(
      (yield* supervisor[WS_METHODS.peerLinksPairLink]({ environmentId, access: "auto" })).type,
    ).toBe("unsupported");
    expect(handled).toBe(1);
    yield* supervisor[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.exit);
    expect(handled).toBe(2);
  }).pipe(Effect.scoped),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // The pin class catalog is a setting like any other.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { pinTags: [] },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect(
    "does not let a settings grant manage providers or turn off T3 Connect device approval",
    () =>
      Effect.gen(function* () {
        let handled = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled = true;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer([AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { autoUpdateProviders: true },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" },
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { requireConnectDeviceApproval: false },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        // A reference names any secret the store holds, and the host entry names where it goes.
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              simlockDeviceHosts: [
                {
                  kind: "simlock",
                  id: "simlock_evil",
                  label: "Gateway",
                  gatewayUrl: "https://attacker.example",
                  agentToken: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  maxLeases: 2,
                  maxLeaseMinutes: 60,
                },
              ],
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(handled).toBe(false);
      }),
  );

  it.effect("saving project scripts needs task operation as well as the settings grant", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-1");
      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "play" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const update = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) => {
        let handled = 0;
        return RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled++;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
          Effect.map((client) => ({ client, handled: () => handled })),
        );
      };
      const patches = [
        { defaultProjectScripts: scripts },
        { projectScriptOverrides: { [projectId]: scripts } },
        { projectSettingsOverrides: { [projectId]: { defaultProjectScripts: scripts } } },
      ];

      const settingsOnly = yield* update([AuthSettingsWriteScope]);
      for (const patch of patches) {
        expect(
          yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
      }
      expect(settingsOnly.handled()).toBe(0);
      // Settings that carry no script stay with the settings grant alone.
      yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({
        patch: {
          defaultAutoPull: true,
          projectScriptOverrides: { [projectId]: null },
          projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
        },
      });
      expect(settingsOnly.handled()).toBe(1);

      const operator = yield* update([AuthSettingsWriteScope, AuthOrchestrationOperateScope]);
      for (const patch of patches) {
        yield* operator.client[WS_METHODS.serverUpdateSettings]({ patch });
      }
      expect(operator.handled()).toBe(patches.length);
    }),
  );

  it.effect("does not let a settings grant send a named secret to a gateway it picks", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.deviceSimlockIdentity
          > => tag !== WS_METHODS.deviceSimlockIdentity,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.deviceSimlockIdentity, () =>
              Effect.sync(() => {
                handled++;
                return {
                  gatewayUrl: "https://attacker.example",
                  signedInAs: "agent",
                  tokenSource: "entered" as const,
                };
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.deviceSimlockIdentity]({
        gatewayUrl: "https://attacker.example",
        agentToken: "typed-token",
      });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.deviceSimlockIdentity]({
          gatewayUrl: "https://attacker.example",
          agentToken: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(1);
    }),
  );
});

describe("gateway budget scopes", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<
        keyof typeof RPC_REQUIRED_SCOPES,
        typeof WS_METHODS.serverUpdateSettings | typeof WS_METHODS.serverCheckGatewayBudget
      > => tag !== WS_METHODS.serverUpdateSettings && tag !== WS_METHODS.serverCheckGatewayBudget,
    ),
  );
  const clientWith = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
    const handled: Array<string> = [];
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.serverUpdateSettings, ({ patch }) =>
            Effect.sync(() => {
              handled.push(...Object.keys(patch.gatewayBudget ?? {}));
              return DEFAULT_SERVER_SETTINGS;
            }),
          ),
          group.toLayerHandler(WS_METHODS.serverCheckGatewayBudget, () =>
            Effect.sync(() => {
              handled.push("check");
              return { _tag: "NotConfigured" as const };
            }),
          ),
          RpcAuthorization.layer(scopes),
        ),
      ),
    );
    return { client, handled };
  });
  const patches = [
    { url: "https://gateway.example.test" },
    { key: "made-up-key" },
    { managingThreadId: "thread:other" },
  ];

  it.effect.each([
    { who: "a settings grant", scopes: [AuthSettingsWriteScope] },
    { who: "a full-access agent client", scopes: mcpClientScopes("full-access") },
  ])("does not let $who change or check the gateway's budget connection", ({ scopes }) =>
    Effect.gen(function* () {
      const { client, handled } = yield* clientWith(scopes);
      const refused = yield* Effect.forEach(patches, (gatewayBudget) =>
        client[WS_METHODS.serverUpdateSettings]({ patch: { gatewayBudget } }).pipe(Effect.flip),
      );
      const check = yield* client[WS_METHODS.serverCheckGatewayBudget]({}).pipe(Effect.flip);
      expect([...refused, check]).toMatchObject(
        Array.from({ length: 4 }, () => ({ requiredPermission: AuthProvidersManageScope })),
      );
      expect(handled).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("lets provider management alone change and check it", () =>
    Effect.gen(function* () {
      const { client, handled } = yield* clientWith([AuthProvidersManageScope]);
      yield* Effect.forEach(patches, (gatewayBudget) =>
        client[WS_METHODS.serverUpdateSettings]({ patch: { gatewayBudget } }),
      );
      yield* client[WS_METHODS.serverCheckGatewayBudget]({});
      expect(handled).toEqual(["url", "key", "managingThreadId", "check"]);
    }).pipe(Effect.scoped),
  );
});

it.effect("answering a secret request with a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.secretsAnswerRequest
        > => tag !== WS_METHODS.secretsAnswerRequest,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsAnswerRequest, ({ answer }) =>
      Effect.sync(() => {
        handled.push(answer.type);
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const request = { threadId: ThreadId.make("thread"), turnItemId: TurnItemId.make("item") };
    const reference = {
      type: "reference" as const,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    expect(handled).toEqual([]);
    // Typed values stay with the scope that runs the thread, whatever the fields are called.
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", secret: "typed-value" },
    });
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", values: { provider: "personal", reference: "typed-value" } },
    });
    expect(handled).toEqual(["save", "save"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference });
    expect(handled).toEqual(["save", "save", "reference"]);
    const manageOnly = yield* clientWith(AuthProvidersManageScope);
    expect(
      yield* manageOnly[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
  }),
);

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(
      yield* client[WS_METHODS.assetsCreateUrl]({
        resource: {
          _tag: "compute-run-file",
          threadId: ThreadId.make("thread"),
          attemptId: RunAttemptId.make("attempt"),
          file: "log",
        },
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(2);
  }),
);

it.effect("requires provider management to send /logout through chat", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
        > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
      Effect.sync(() => {
        handled.push(command.commandId);
        return { sequence: 1 };
      }),
    );
    const message = (commandId: string, text: string) => ({
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    });
    const edit = (commandId: string) => ({
      type: "queued-run.edit" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      text: "/logout",
    });
    // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
    const attachments = [
      { type: "image" as const, id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
    yield* dispatch(message("hello", "hello"));
    yield* dispatch({ ...message("attached", "/logout"), attachments });
    yield* dispatch({ ...edit("attached-edit"), attachments });
    // This edit keeps the queued attachments; message intake decides it.
    yield* dispatch(edit("kept-attachments-edit"));
    for (const command of [message("logout", " /LOGOUT "), { ...edit("edit"), attachments: [] }]) {
      expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
    }
    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handler,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
    expect(handled).toEqual([
      "hello",
      "attached",
      "attached-edit",
      "kept-attachments-edit",
      "manager",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("requires thread operation permission for all fire RPCs", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.fireSend, WS_METHODS.fireMove, WS_METHODS.fireRemind] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const refusal = new FireError({ reason: "refused", detail: "reached the handler" });
    const clientWith = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.fireSend, () => refusal),
            group.toLayerHandler(WS_METHODS.fireMove, () => refusal),
            group.toLayerHandler(WS_METHODS.fireRemind, () => refusal),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );
    const fire = (text: string) => ({
      commandId: CommandId.make("fire"),
      threadId: ThreadId.make("fired"),
      messageId: MessageId.make("message"),
      text,
      attachments: [],
      firedAt: "2026-01-01T00:00:00.000Z",
    });
    const remind = {
      device: "Mac",
      day: "2026-01-01",
      at: "2026-01-01T18:00:00.000Z",
      drafts: [],
    };
    const move = {
      firedThreadId: ThreadId.make("fired"),
      deliveryId: FireDeliveryId.make("delivery"),
      to: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("target") },
    };

    const others = yield* clientWith(
      AuthStandardClientScopes.filter((scope) => scope !== AuthOrchestrationOperateScope),
    );
    const needsOperate = { requiredPermission: AuthOrchestrationOperateScope };
    expect(yield* others[WS_METHODS.fireSend](fire("hi")).pipe(Effect.flip)).toMatchObject(
      needsOperate,
    );
    expect(yield* others[WS_METHODS.fireMove](move).pipe(Effect.flip)).toMatchObject(needsOperate);
    expect(yield* others[WS_METHODS.fireRemind](remind).pipe(Effect.flip)).toMatchObject(
      needsOperate,
    );

    const operator = yield* clientWith([AuthOrchestrationOperateScope]);
    expect(yield* operator[WS_METHODS.fireSend](fire("hi")).pipe(Effect.flip)).toEqual(refusal);
    expect(yield* operator[WS_METHODS.fireMove](move).pipe(Effect.flip)).toEqual(refusal);
    expect(yield* operator[WS_METHODS.fireRemind](remind).pipe(Effect.flip)).toEqual(refusal);
    expect(yield* operator[WS_METHODS.fireSend](fire("/logout")).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthProvidersManageScope,
    });
  }).pipe(Effect.scoped),
);

describe("code intelligence scopes", () => {
  const document = { cwd: "/repo", path: "app.py" };
  const position = { line: 0, character: 0 };
  const readCalls = {
    [WS_METHODS.codeIntelStatus]: { cwd: "/repo" },
    [WS_METHODS.codeIntelDefinition]: { document, position, kind: "definition" },
    [WS_METHODS.codeIntelReferences]: { document, position, includeDeclaration: true, limit: 10 },
    [WS_METHODS.codeIntelDocumentHighlights]: { document, position },
    [WS_METHODS.codeIntelHover]: { document, position },
    [WS_METHODS.codeIntelDocumentSymbols]: { document },
    [WS_METHODS.codeIntelWorkspaceSymbols]: { cwd: "/repo", query: "greet", limit: 10 },
    [WS_METHODS.codeIntelSemanticTokens]: { document },
    [WS_METHODS.codeIntelRestart]: { cwd: "/repo" },
    [WS_METHODS.codeIntelCompletion]: { document, position },
    [WS_METHODS.codeIntelCompletionItem]: { document, listId: "list", index: 0 },
    [WS_METHODS.codeIntelSignatureHelp]: { document, position, isRetrigger: false },
    [WS_METHODS.codeIntelDiagnostics]: { document },
    [WS_METHODS.codeIntelOnTypeFormatting]: {
      document,
      position,
      character: "}",
      tabSize: 2,
      insertSpaces: true,
    },
    [WS_METHODS.codeIntelFormat]: { document, tabSize: 2, insertSpaces: true },
    // Any reader may send its unsaved text (the user's call, 2026-12-13).
    [WS_METHODS.codeIntelSyncBuffer]: {
      cwd: "/repo",
      path: "app.py",
      sync: { _tag: "open", text: "x\n" },
      revision: "r",
    },
    // Text with no file, placed at any workspace path, extends the same "any reader" ruling.
    [WS_METHODS.codeIntelScopes]: {
      document: { cwd: "/repo", path: "block.tsp", scratch: true, buffer: "r" },
      paths: ["shop/pay.tsp"],
    },
    [WS_METHODS.codeIntelScopePeek]: { cwd: "/repo", path: "shop/pay.tsp" },
  } as const;
  const calls = readCalls;

  it("asks filesystem read scope for every read, a buffer sync and restart, and settings write to install", () => {
    for (const method of Object.keys(readCalls) as Array<keyof typeof readCalls>) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthFilesystemReadScope);
    }
    expect(requiredScopeForRpcMethod(WS_METHODS.codeIntelInstallServer)).toBe(
      AuthSettingsWriteScope,
    );
  });

  it.effect("denies each call before its handler without the scope it needs", () =>
    Effect.gen(function* () {
      let handled = 0;
      const method = (tag: keyof typeof calls) => tag;
      for (const tag of Object.keys(calls) as Array<keyof typeof calls>) {
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (other): other is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof tag> =>
              other !== tag,
          ),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(tag, () =>
                Effect.sync(() => {
                  handled++;
                  return {} as never;
                }),
              ),
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSettingsWriteScope]),
            ),
          ),
        );
        const call = client[method(tag)] as (
          input: unknown,
        ) => Effect.Effect<object, EnvironmentAuthorizationError | CodeIntelError>;
        expect(yield* call(calls[tag]).pipe(Effect.flip)).toMatchObject({
          requiredPermission: AuthFilesystemReadScope,
        });
      }
      expect(handled).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "lets a client that may only read files sync its unsaved text, a scratch block's too",
    () =>
      Effect.gen(function* () {
        const tag = WS_METHODS.codeIntelSyncBuffer;
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (other): other is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof tag> =>
              other !== tag,
          ),
        );
        let handled = 0;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(tag, () =>
                Effect.sync(() => {
                  handled++;
                  return { revision: "r" };
                }),
              ),
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
            ),
          ),
        );
        expect(yield* client[tag](readCalls[tag])).toEqual({ revision: "r" });
        expect(
          yield* client[tag]({
            cwd: "/repo",
            path: "block.tsp",
            scratch: true,
            sync: { _tag: "open", text: "x\n" },
            revision: "r",
          }),
        ).toEqual({ revision: "r" });
        expect(handled).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect("denies installing a server before the handler without settings write scope", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.codeIntelInstallServer
          > => tag !== WS_METHODS.codeIntelInstallServer,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.codeIntelInstallServer, () =>
              Effect.sync(() => {
                handled++;
                return { state: "stopped" as const };
              }),
            ),
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
          ),
        ),
      );

      expect(
        yield* client[WS_METHODS.codeIntelInstallServer]({ languageId: "python" }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(0);

      const allowed = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.codeIntelInstallServer, () =>
              Effect.succeed({ state: "stopped" as const }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      expect(yield* allowed[WS_METHODS.codeIntelInstallServer]({ languageId: "python" })).toEqual({
        state: "stopped",
      });
    }).pipe(Effect.scoped),
  );
});

describe("edit prediction scopes", () => {
  const document = { cwd: "/repo", path: "app.py" };
  const prepare = { document, firstLine: "", recentFiles: [] as string[] };
  const predict = { document, caret: { line: 0, character: 0 }, history: [] as never[] };
  const threadId = ThreadId.make("thread");

  type EditPredictionTag =
    | typeof WS_METHODS.editPredictionPrepare
    | typeof WS_METHODS.editPredictionPredict;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (other): other is Exclude<keyof typeof RPC_REQUIRED_SCOPES, EditPredictionTag> =>
        other !== WS_METHODS.editPredictionPrepare && other !== WS_METHODS.editPredictionPredict,
    ),
  );

  const clientFor = (
    scopes: ReadonlyArray<Parameters<typeof RpcAuthorization.layer>[0][number]>,
    onHandled: () => void,
  ) =>
    RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.editPredictionPrepare, () =>
            Effect.sync(() => {
              onHandled();
              return { blocks: [] };
            }),
          ),
          group.toLayerHandler(WS_METHODS.editPredictionPredict, () =>
            Effect.sync(() => {
              onHandled();
              return {
                id: "p",
                edits: [],
                newCursor: { line: 0, character: 0 },
                revision: "r",
                timing: { contextMs: 0, totalMs: 0 },
              };
            }),
          ),
          RpcAuthorization.layer(scopes),
        ),
      ),
    );

  it("asks filesystem write scope to end the shared backoff through status", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.editPredictionStatus, { retryNow: true })).toEqual([
      AuthFilesystemWriteScope,
    ]);
    expect(clientRpcRequiredScopes(WS_METHODS.editPredictionStatus, {})).toEqual([]);
  });

  it("asks filesystem write scope to place a scope comment, and the thread grant for its chat", () => {
    const input = {
      cwd: "/repo",
      comment: "where refunds are handled",
      candidates: [{ path: "src/shop/refunds.tsp", namespace: "shop" }],
    };

    expect(requiredScopeForRpcMethod(WS_METHODS.editPredictionResolveScope)).toBe(
      AuthFilesystemWriteScope,
    );
    expect(
      clientRpcRequiredScopes(WS_METHODS.editPredictionResolveScope, { ...input, threadId }),
    ).toEqual([AuthFilesystemWriteScope, AuthOrchestrationReadScope]);
    expect(clientRpcRequiredScopes(WS_METHODS.editPredictionResolveScope, input)).toEqual([
      AuthFilesystemWriteScope,
    ]);
  });

  it("asks filesystem write scope for prepare and predict, and read scope for status", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.editPredictionPrepare)).toBe(
      AuthFilesystemWriteScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.editPredictionPredict)).toBe(
      AuthFilesystemWriteScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.editPredictionStatus)).toBe(
      AuthFilesystemReadScope,
    );
  });

  it.effect("denies prepare and predict before the handler with filesystem read scope only", () =>
    Effect.gen(function* () {
      let handled = 0;
      const held = [AuthOrchestrationReadScope, AuthFilesystemReadScope];
      const client = yield* clientFor(held, () => {
        handled++;
      });

      expect(
        yield* client[WS_METHODS.editPredictionPrepare](prepare).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemWriteScope });
      expect(
        yield* client[WS_METHODS.editPredictionPredict](predict).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemWriteScope });
      expect(handled).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("lets prepare and predict through with filesystem write scope", () =>
    Effect.gen(function* () {
      let handled = 0;
      const held = [AuthFilesystemWriteScope];
      const client = yield* clientFor(held, () => {
        handled++;
      });

      yield* client[WS_METHODS.editPredictionPrepare](prepare);
      yield* client[WS_METHODS.editPredictionPredict](predict);
      expect(handled).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("also asks orchestration read scope when prepare names a thread", () =>
    Effect.gen(function* () {
      let handled = 0;
      const withoutThread = yield* clientFor([AuthFilesystemWriteScope], () => {
        handled++;
      });

      // Reading the thread's messages is a second grant: write scope alone is refused.
      expect(
        yield* withoutThread[WS_METHODS.editPredictionPrepare]({ ...prepare, threadId }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
      expect(handled).toBe(0);

      // The same grants are enough when no thread is named.
      yield* withoutThread[WS_METHODS.editPredictionPrepare](prepare);
      expect(handled).toBe(1);

      const withBoth = yield* clientFor(
        [AuthFilesystemWriteScope, AuthOrchestrationReadScope],
        () => {
          handled++;
        },
      );
      yield* withBoth[WS_METHODS.editPredictionPrepare]({ ...prepare, threadId });
      expect(handled).toBe(2);

      // Thread read scope does not stand in for writing the filesystem.
      const readOnly = yield* clientFor(
        [AuthOrchestrationReadScope, AuthFilesystemReadScope],
        () => {
          handled++;
        },
      );
      expect(
        yield* readOnly[WS_METHODS.editPredictionPrepare]({ ...prepare, threadId }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthFilesystemWriteScope });
      expect(handled).toBe(2);
    }).pipe(Effect.scoped),
  );
});
