import { describe, expect, it } from "@effect/vitest";
import {
  BucketEditedError,
  ClaimId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MACHINE_BUCKETS_THREAD_TAG,
  MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT,
  MachineBucketId,
  MachineClaimError,
  MailId,
  MessageId,
  PLAIN_PIN_TAG_DEFINITION,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SecretRef,
  ThreadId,
  type MachineActor,
  type MachineBucket,
  type MachineStatusSnapshot,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
  type ThreadResourceTotals,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { screenerChatOf } from "../../../mailbox/mailScreenerChat.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DesktopTelemetryReceiver from "../../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostProcesses from "../../../resourceTelemetry/HostProcesses.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as MachineStatus from "../../../resourceTelemetry/MachineStatus.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as ProcessOwnership from "../../../resourceTelemetry/ProcessOwnership.ts";
import * as ResourceAttribution from "../../../resourceTelemetry/ResourceAttribution.ts";
import * as ResourceSampler from "../../../resourceTelemetry/ResourceSampler.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as ThreadResources from "../../../resourceTelemetry/ThreadResources.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

interface MachineReadFakes {
  readonly hostProcesses?: Partial<HostProcesses.HostProcesses["Service"]>;
  readonly machineStatus?: Partial<MachineStatus.MachineStatus["Service"]>;
  readonly threadResources?: Partial<ThreadResources.ThreadResourcesShape>;
}

const layerHostReadings = Layer.mergeAll(HostProcesses.layer, MachineStatus.layer).pipe(
  Layer.provide(ThreadResources.layer),
  Layer.provide(ResourceSampler.layer),
  Layer.provide(
    Layer.mergeAll(
      ProcessOwnership.layer,
      ResourceTelemetry.layer.pipe(
        Layer.provide([DesktopTelemetryReceiver.layerTest(), ResourceAttribution.layer]),
      ),
    ),
  ),
  Layer.provideMerge(HostResources.layer),
  Layer.provide(NativeTelemetryClient.layerTest()),
);

const layerEnvironment = (
  overrides: {
    readonly caller?: Pick<McpInvocationContext.McpInvocationScope, "client" | "thread">;
    readonly machine?: MachineReadFakes;
    readonly ownership?: Partial<ProcessOwnership.ProcessOwnershipShape>;
    readonly getThreadShell?: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  const layerMachine = Layer.mergeAll(
    Layer.effect(
      HostProcesses.HostProcesses,
      Effect.map(HostProcesses.HostProcesses, (real) =>
        HostProcesses.HostProcesses.of({ ...real, ...overrides.machine?.hostProcesses }),
      ),
    ),
    Layer.effect(
      MachineStatus.MachineStatus,
      Effect.map(MachineStatus.MachineStatus, (real) =>
        MachineStatus.MachineStatus.of({ ...real, ...overrides.machine?.machineStatus }),
      ),
    ),
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          ...(overrides.getThreadShell === undefined
            ? {}
            : { getThreadShell: overrides.getThreadShell }),
        }),
      ),
    ),
    Layer.succeed(ThreadResources.ThreadResources, {
      ...ThreadResources.ThreadResources.defaultValue(),
      ...overrides.machine?.threadResources,
    }),
    Layer.succeed(ProcessOwnership.ProcessOwnership, {
      ...ProcessOwnership.ProcessOwnership.defaultValue(),
      ...overrides.ownership,
    }),
  ).pipe(Layer.provideMerge(layerHostReadings), Layer.provideMerge(layerSignIn));

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerMachine,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          ...overrides.caller,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

// Live: the environment read samples the host CPU over real time.
it.live("reads the pin catalog in priority order, and never takes it as a preference", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    const pinTags = (result.at(-1)?.result as { readonly pinTags?: unknown } | undefined)?.pinTags;
    expect(pinTags).toEqual([
      { slug: "focus", label: "Focus", description: "Watch it run." },
      { slug: "pin", label: "Pin", description: "Kept at hand with no other class." },
    ]);
    expect(
      Object.keys(
        EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields,
      ),
    ).not.toContain("pinTags");
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          pinTags: [
            {
              ...PLAIN_PIN_TAG_DEFINITION,
              slug: "focus",
              label: "Focus",
              description: "Watch it run.",
              alert: "urgent",
            },
            PLAIN_PIN_TAG_DEFINITION,
          ],
        },
      }),
    ),
  ),
);

const ownerThreadId = ThreadId.make("thread:machine-owner");
const bucketId = MachineBucketId.make("bucket:dev");
const claimTarget = { type: "process" as const, pid: 4242, startTimeMs: 1_000 };
const at = DateTime.makeUnsafe(0);

interface MachineHarnessFakes extends MachineReadFakes {
  readonly client?: McpInvocationContext.McpClientCaller;
  /** Shells other than the caller's; a missing id reads as a live thread. */
  readonly shells?: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell | null | "fail">;
}

const machineHarness = (
  shell: OrchestrationV2ThreadShell,
  ownership: Partial<ProcessOwnership.ProcessOwnershipShape> = {},
  machine: MachineHarnessFakes = {},
) =>
  Effect.gen(function* () {
    const actors = yield* Ref.make<ReadonlyArray<{ readonly op: string; readonly actor: unknown }>>(
      [],
    );
    const record = (op: string, actor: unknown) =>
      Ref.update(actors, (all) => [...all, { op, actor }]);
    const recording: Partial<ProcessOwnership.ProcessOwnershipShape> = {
      claim: (input, actor) =>
        record("claim", { input, actor }).pipe(
          Effect.as({
            id: ClaimId.make("claim:1"),
            threadId: input.threadId,
            target: input.target,
            createdAt: at,
            createdBy: actor,
          }),
        ),
      upsertBucket: (input, actor) =>
        record("upsert", actor).pipe(
          Effect.as({
            ...input,
            provenance: { createdBy: actor, updatedBy: actor, updatedAt: at },
          } satisfies MachineBucket),
        ),
      ...ownership,
    };
    const layerTools = layerEnvironment({
      machine,
      ownership: recording,
      caller: {
        thread:
          machine.client === undefined
            ? {
                threadId: shell.id,
                providerSessionId: "provider:machine",
                providerInstanceId: ProviderInstanceId.make("codex"),
              }
            : undefined,
        client: machine.client,
      },
      getThreadShell: (id) => {
        const other = machine.shells?.get(id);
        if (other === "fail")
          return Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }));
        return Effect.succeed(
          id === shell.id ? shell : other === undefined ? liveThreadShell(id) : other,
        );
      },
    });
    const call = (
      name: "t3_machine_buckets" | "t3_resource_claim" | "t3_machine_read",
      params: object,
    ) =>
      Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        const handled = yield* toolkit
          .handle(name, params as never)
          .pipe(Stream.unwrap, Stream.runCollect);
        return handled.at(-1)?.result;
      }).pipe(Effect.provide(layerTools));
    return { call, actors: Ref.get(actors) };
  });

it.effect("claims for the calling thread as its agent, and buckets as auto when tagged", () =>
  Effect.gen(function* () {
    const plain = yield* machineHarness(liveThreadShell(ownerThreadId));
    yield* plain.call("t3_resource_claim", { action: "claim", target: claimTarget });
    yield* plain.call("t3_machine_buckets", {
      action: "upsert",
      bucket: { id: bucketId, name: "Dev", rules: [] },
    });
    const agent: MachineActor = { type: "agent", threadId: ownerThreadId };
    expect(yield* plain.actors).toEqual([
      {
        op: "claim",
        actor: { input: { threadId: ownerThreadId, target: claimTarget }, actor: agent },
      },
      { op: "upsert", actor: agent },
    ]);

    const tagged = yield* machineHarness({
      ...liveThreadShell(ownerThreadId),
      tags: [MACHINE_BUCKETS_THREAD_TAG],
    });
    yield* tagged.call("t3_machine_buckets", {
      action: "upsert",
      bucket: { name: "Dev", rules: [] },
    });
    expect(yield* tagged.actors).toEqual([
      { op: "upsert", actor: { type: "auto", threadId: ownerThreadId } },
    ]);
  }),
);

it.effect("refuses claims and bucket writes from work a fenced link started, but lists", () =>
  Effect.gen(function* () {
    const linked = yield* machineHarness({
      ...liveThreadShell(ownerThreadId),
      linkOrigin: { sessionId: "session:laptop", label: "Laptop", access: "approval-required" },
    });
    const claim = yield* linked.call("t3_resource_claim", {
      action: "claim",
      target: claimTarget,
    });
    const release = yield* linked.call("t3_resource_claim", {
      action: "release",
      claimId: "claim:1",
    });
    const bucket = yield* linked.call("t3_machine_buckets", { action: "delete", bucketId });
    for (const result of [claim, release, bucket]) {
      expect(result).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("Laptop"),
      });
    }
    expect(yield* linked.call("t3_resource_claim", { action: "list" })).toEqual({ claims: [] });
    expect(yield* linked.call("t3_machine_buckets", { action: "list" })).toEqual({ buckets: [] });
    expect(yield* linked.actors).toEqual([]);
  }),
);

it.effect("maps ownership errors to tool failures", () =>
  Effect.gen(function* () {
    const cases = [
      [new MachineClaimError({ reason: "refused", detail: "No." }), "capability_denied"],
      [new MachineClaimError({ reason: "not-found", detail: "Gone." }), "invalid_request"],
    ] as const;
    for (const [error, code] of cases) {
      const harness = yield* machineHarness(liveThreadShell(ownerThreadId), {
        claim: () => Effect.fail(error),
      });
      expect(
        yield* harness.call("t3_resource_claim", { action: "claim", target: claimTarget }),
      ).toMatchObject({ code, message: error.detail });
    }
    const edited = yield* machineHarness(liveThreadShell(ownerThreadId), {
      upsertBucket: () => Effect.fail(new BucketEditedError({ bucketId })),
    });
    expect(
      yield* edited.call("t3_machine_buckets", {
        action: "upsert",
        bucket: { id: bucketId, name: "Dev", rules: [] },
      }),
    ).toMatchObject({
      code: "capability_denied",
      message: expect.stringContaining("someone else"),
    });
  }),
);

const stressedStatus: MachineStatusSnapshot = {
  sequence: 3,
  verdict: "stressed",
  verdictAgeMs: 4_000,
  reason: { rule: "load", value: 2.5, threshold: 2, heldForMs: 30_000 },
  sampleAgeMs: 1_200,
  totals: {
    cpuUtilization: 0.97,
    cpuCount: 2,
    load: { one: 5, five: 3, fifteen: 1 },
    memoryTotalBytes: 16_000,
    memoryAvailableBytes: 4_000,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    memoryPressure: null,
  },
};
const usage: ThreadResourceTotals = {
  cpuPercent: 80,
  memoryBytes: 1_000,
  gpuUtilPercent: null,
  vramBytes: null,
  processCount: 3,
  sampleAgeMs: 500,
  source: "sample",
};
const busyThread = ThreadId.make("thread:busy");
const deletedThread = ThreadId.make("thread:deleted");
const goneThread = ThreadId.make("thread:gone");
const brokenThread = ThreadId.make("thread:broken");
const screeningChat = screenerChatOf(MailId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e11"));
const peerClient = {
  sessionId: "session:laptop",
  label: "Laptop",
  access: "full-access",
  linked: true,
} as const;

/** A machine whose walk records the input it was given and lists one process. */
const machineReadHarness = (
  shell: OrchestrationV2ThreadShell,
  overrides: Omit<MachineHarnessFakes, "machineStatus"> & {
    readonly status?: ReadonlyArray<MachineStatusSnapshot>;
    readonly walkFails?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const walks = yield* Ref.make<ReadonlyArray<HostProcesses.ProcessSnapshotInput>>([]);
    const harness = yield* machineHarness(
      shell,
      {},
      {
        shells: new Map<ThreadId, OrchestrationV2ThreadShell | null | "fail">([
          [deletedThread, { ...liveThreadShell(deletedThread), deletedAt: at }],
          [goneThread, null],
          [brokenThread, "fail"],
        ]),
        ...overrides,
        machineStatus: {
          status: Stream.fromIterable(overrides.status ?? [stressedStatus]),
          latestSample: Effect.succeed({ perCore: [99.6, 12.2] }),
        },
        hostProcesses: {
          snapshot: (input) =>
            Ref.update(walks, (all) => [...all, input]).pipe(
              Effect.andThen(
                overrides.walkFails === true
                  ? Effect.fail(new HostProcesses.HostProcessesUnavailable())
                  : Effect.succeed(
                      HostProcesses.buildProcessSnapshot({
                        ...input,
                        rows: [
                          {
                            identity: "7:70",
                            pid: 7,
                            ppid: 1,
                            name: "node",
                            user: "dev",
                            command: "node build.js --token=PRIVATE",
                            cpuPercent: 90,
                            rssBytes: 500,
                            gpuUtilPercent: null,
                            vramBytes: null,
                          },
                        ],
                        owners: new Map([["7:70", { type: "bucket", bucketId }]]),
                        source: "host",
                        sampleAgeMs: 100,
                      }),
                    ),
              ),
            ),
        },
        threadResources: {
          byThread: Effect.succeed(
            new Map([
              [busyThread, usage],
              [deletedThread, usage],
              [goneThread, usage],
              [brokenThread, usage],
              [screeningChat, usage],
            ]),
          ),
          read: (id) =>
            Effect.succeed({
              current: id === busyThread ? usage : null,
              history: Array.from({ length: 30 }, (_, index) => ({
                ageMs: (30 - index) * 30_000,
                cpuPercent: index,
                memoryBytes: 1_000,
                gpuUtilPercent: null,
              })),
            }),
        },
      },
    );
    return { ...harness, walks: Ref.get(walks) };
  });

it.effect("reads the verdict, totals, per-core use, bucket totals and running threads", () =>
  Effect.gen(function* () {
    const harness = yield* machineReadHarness(liveThreadShell(ownerThreadId));
    const result = yield* harness.call("t3_machine_read", {});
    expect(result).toEqual({
      verdict: "stressed",
      reason: stressedStatus.reason,
      sampleAgeMs: 1_200,
      totals: stressedStatus.totals,
      perCore: [100, 12],
      buckets: [{ bucketId, name: bucketId, cpuPercent: 90, rssBytes: 500, count: 1 }],
      runningThreads: [{ threadId: busyThread, title: busyThread, usage }],
    });
    // Without `processes` it still walks for bucket totals, but lists none and skips GPUs.
    expect(yield* harness.walks).toEqual([
      expect.objectContaining({ limit: 0, groupBy: "none", commands: true }),
    ]);
  }),
);

it.effect("lists processes with command lines only for callers not on a peer link", () =>
  Effect.gen(function* () {
    const params = { processes: { groupBy: "owner" } };
    const local = yield* machineReadHarness(liveThreadShell(ownerThreadId));
    const localResult = yield* local.call("t3_machine_read", params);
    expect(localResult).toMatchObject({
      processes: {
        source: "host",
        processes: [{ pid: 7, name: "node", command: "node build.js --token=PRIVATE" }],
        groups: [{ label: bucketId, bucketId, count: 1 }],
      },
    });
    expect(yield* local.walks).toEqual([
      expect.objectContaining({ limit: 20, groupBy: "owner", commands: true }),
    ]);

    for (const linked of [
      yield* machineReadHarness(liveThreadShell(ownerThreadId), { client: peerClient }),
      yield* machineReadHarness({
        ...liveThreadShell(ownerThreadId),
        linkOrigin: { sessionId: "session:laptop", label: "Laptop", access: "full-access" },
      }),
    ]) {
      const result = yield* linked.call("t3_machine_read", params);
      expect(result).toMatchObject({
        processes: { processes: [{ pid: 7, name: "node", user: "dev", cpuPercent: 90 }] },
      });
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(yield* linked.walks).toEqual([expect.objectContaining({ commands: false })]);
    }
  }),
);

it.effect("passes every grouping and the largest limit through to the walk", () =>
  Effect.gen(function* () {
    const harness = yield* machineReadHarness(liveThreadShell(ownerThreadId));
    for (const groupBy of ["none", "owner", "bucket"] as const) {
      yield* harness.call("t3_machine_read", {
        processes: { groupBy, limit: MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT },
      });
    }
    expect((yield* harness.walks).map(({ limit, groupBy }) => [limit, groupBy])).toEqual([
      [200, "none"],
      [200, "owner"],
      [200, "bucket"],
    ]);
  }),
);

describe("t3_machine_read parameters", () => {
  const decode = Schema.decodeUnknownExit(
    EnvironmentToolkit.tools.t3_machine_read.parametersSchema,
  );
  it.each([
    [{ processes: { limit: 1 } }],
    [{ processes: { limit: MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT, groupBy: "bucket" } }],
    [{ processes: {} }],
    [{ show: true, threadId: "thread:1" }],
  ])("accepts %j", (params) => {
    expect(Exit.isSuccess(decode(params))).toBe(true);
  });
  it.each([
    [{ processes: { limit: MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT + 1 } }],
    [{ processes: { limit: 0 } }],
    [{ processes: { limit: 2.5 } }],
    [{ processes: { groupBy: "thread" } }],
  ])("refuses %j", (params) => {
    expect(Exit.isFailure(decode(params))).toBe(true);
  });
});

it.effect("reports an unavailable walk only when processes were asked for", () =>
  Effect.gen(function* () {
    const harness = yield* machineReadHarness(liveThreadShell(ownerThreadId), { walkFails: true });
    const withProcesses = yield* harness.call("t3_machine_read", { processes: {} });
    expect(withProcesses).toMatchObject({
      verdict: "stressed",
      processesUnavailable: new HostProcesses.HostProcessesUnavailable().message,
    });
    expect(withProcesses).not.toHaveProperty("processes");
    expect(withProcesses).not.toHaveProperty("buckets");

    const plain = yield* harness.call("t3_machine_read", {});
    expect(plain).toMatchObject({ verdict: "stressed", runningThreads: expect.any(Array) });
    expect(plain).not.toHaveProperty("processesUnavailable");
    expect(plain).not.toHaveProperty("buckets");
  }),
);

it.effect("adds a thread's current use and its last twenty points", () =>
  Effect.gen(function* () {
    const harness = yield* machineReadHarness(liveThreadShell(ownerThreadId));
    const result = yield* harness.call("t3_machine_read", { threadId: busyThread });
    expect(result).toMatchObject({ thread: { threadId: busyThread, current: usage } });
    const recent = (result as { thread: { recent: ReadonlyArray<{ cpuPercent: number }> } }).thread
      .recent;
    expect(recent.map((point) => point.cpuPercent)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 10),
    );

    for (const missing of [deletedThread, goneThread]) {
      expect(yield* harness.call("t3_machine_read", { threadId: missing })).toMatchObject({
        code: "thread_not_found",
      });
    }
  }),
);

it.effect("adds a machine card with this server's id only when asked to show it", () =>
  Effect.gen(function* () {
    const harness = yield* machineReadHarness(liveThreadShell(ownerThreadId), {
      client: peerClient,
    });
    const shown = yield* harness.call("t3_machine_read", { show: true });
    expect(shown).toMatchObject({
      machineCard: {
        environmentId,
        snapshot: {
          verdict: "stressed",
          reason: stressedStatus.reason,
          totals: stressedStatus.totals,
        },
      },
    });
    expect(
      Object.keys((shown as { machineCard: { snapshot: object } }).machineCard.snapshot),
    ).toEqual(["verdict", "reason", "totals"]);
    expect(yield* harness.call("t3_machine_read", { show: false })).not.toHaveProperty(
      "machineCard",
    );
    expect(yield* harness.call("t3_machine_read", {})).not.toHaveProperty("machineCard");
  }),
);

it.effect("fails as unavailable when no status arrives, and reads an empty per-core sample", () =>
  Effect.gen(function* () {
    const silent = yield* machineReadHarness(liveThreadShell(ownerThreadId), { status: [] });
    expect(yield* silent.call("t3_machine_read", {})).toMatchObject({ code: expect.any(String) });
    expect(yield* silent.call("t3_machine_read", {})).not.toHaveProperty("verdict");

    const noSample = yield* machineHarness(
      liveThreadShell(ownerThreadId),
      {},
      {
        machineStatus: {
          status: Stream.make(stressedStatus),
          latestSample: Effect.undefined,
        },
        hostProcesses: {
          snapshot: () => Effect.fail(new HostProcesses.HostProcessesUnavailable()),
        },
      },
    );
    expect(yield* noSample.call("t3_machine_read", {})).toMatchObject({ perCore: [] });
  }),
);

describe("t3_machine_read unbucketed", () => {
  /** A machine whose unbucketed walk records its input and lists one process. */
  const unbucketedHarness = (client?: McpInvocationContext.McpClientCaller) =>
    Effect.gen(function* () {
      const walks = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const record = (kind: string) => (input: object) =>
        Ref.update(walks, (all) => [...all, { kind, ...input }]);
      const harness = yield* machineHarness(
        liveThreadShell(ownerThreadId),
        {},
        {
          ...(client === undefined ? {} : { client }),
          machineStatus: {
            status: Stream.make(stressedStatus),
            latestSample: Effect.succeed({ perCore: [50] }),
          },
          hostProcesses: {
            snapshot: (input) =>
              record("snapshot")(input).pipe(
                Effect.as({
                  buckets: [],
                  snapshot: { source: "host", sampleAgeMs: 0, processes: [] },
                } as never),
              ),
            unbucketed: (input) =>
              record("unbucketed")(input).pipe(
                Effect.as({
                  sharePercent: 40,
                  sampleAgeMs: 100,
                  processes: [
                    {
                      pid: 7,
                      ppid: 1,
                      name: "postgres",
                      exe: "/usr/bin/postgres",
                      ...(input.commands
                        ? { command: "postgres --password=PRIVATE", cwd: "/srv/PRIVATE" }
                        : {}),
                      user: "dev",
                      cpuPercent: 30,
                      rssBytes: 500,
                    },
                  ],
                  truncated: 3,
                  buckets: [{ bucketId, name: "Builds", cpuPercent: 5, rssBytes: 10, count: 1 }],
                }),
              ),
          },
        },
      );
      return { ...harness, walks: Ref.get(walks) };
    });

  it.effect("returns the unbucketed processes and share in place of the process table", () =>
    Effect.gen(function* () {
      const harness = yield* unbucketedHarness();
      const result = yield* harness.call("t3_machine_read", {
        processes: { unbucketed: true, limit: 50 },
      });
      expect(result).toMatchObject({
        buckets: [{ bucketId, name: "Builds", count: 1 }],
        unbucketed: {
          sharePercent: 40,
          sampleAgeMs: 100,
          truncated: 3,
          processes: [{ pid: 7, name: "postgres", command: "postgres --password=PRIVATE" }],
        },
      });
      expect(result).not.toHaveProperty("processes");
      expect(result).not.toHaveProperty("unbucketed.buckets");
      expect(yield* harness.walks).toEqual([
        expect.objectContaining({ kind: "unbucketed", limit: 50, commands: true }),
      ]);
    }),
  );

  it.effect("gives a linked caller no command lines or working directories", () =>
    Effect.gen(function* () {
      const harness = yield* unbucketedHarness(peerClient);
      const result = yield* harness.call("t3_machine_read", {
        processes: { unbucketed: true },
      });
      expect(result).toMatchObject({ unbucketed: { processes: [{ pid: 7, name: "postgres" }] } });
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(yield* harness.walks).toEqual([
        expect.objectContaining({ kind: "unbucketed", limit: 20, commands: false }),
      ]);
    }),
  );
});
