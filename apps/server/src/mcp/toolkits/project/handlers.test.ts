// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GitRefName,
  type GatewayKeyName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ProviderOutage,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import type { ComputeService } from "../../../compute/ComputeService.ts";
import { layerStub } from "../../../compute/ComputeService.testkit.ts";
import { failure } from "../../../compute/Core.ts";
import * as GatewayKeys from "../../../gatewayBudget/GatewayKeys.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import type { ThreadBudgets } from "../../../budget/ThreadBudgets.ts";
import * as UserClock from "../../../userClock/UserClock.ts";
import * as DelegateLaunches from "../../../orchestration-v2/DelegateLaunches.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import { SandboxRunError } from "../../../orchestration-v2/SandboxThreadStart.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { recordingBudgets } from "../threadBudget/recordingBudgets.testkit.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly agentTaskMachineMode?: RuntimeMode;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly providerInstances?: ServerSettings["providerInstances"];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly serverDefaultModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A server with sandboxes, whose runs these are. */
  readonly runs?: Pick<ComputeService["Service"], "runRequest"> &
    Pick<ThreadLaunch.ThreadLaunchService["Service"], "checkRun">;
  readonly gatewayKeys?: Partial<Context.Service.Shape<typeof GatewayKeys.GatewayKeys>>;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  readonly isScratchProject?: (projectId: ProjectId) => boolean;
  readonly isNonGitProject?: boolean;
  readonly onDeleteProject?: (projectId: ProjectId) => void;
  readonly importThread?: ThreadImportService.ThreadImportService["Service"]["importThread"];
  readonly budgets?: Layer.Layer<ThreadBudgets>;
  readonly outage?: (gatewayKey: GatewayKeyName | undefined) => ProviderOutage | undefined;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  const projectDefaultModel =
    input.overrideModel === undefined && input.serverDefaultModel === undefined
      ? modelSelection
      : null;
  const workspaceRoot = input.workspaceRoot ?? "/projects/client-target";

  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-client-launch-",
    name: "mcp-project-handlers",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    settings: {
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.serverDefaultModel && { defaultModelSelection: input.serverDefaultModel }),
      ...(input.providerInstances && { providerInstances: input.providerInstances }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.agentTaskMachineMode && { agentTaskMachineMode: input.agentTaskMachineMode }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: input.overrideModel },
            },
          }),
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:client-target"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-01-01T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "client-target",
          workspaceRoot,
          defaultModelSelection: projectDefaultModel,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      });
    }),
  );
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBase));

  const layerWrappedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) =>
      ThreadManagement.ThreadManagementService.of({
        ...real,
        // A thread exists once a launch started it.
        getThreadShell: (threadId) => {
          if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
          const launch = input.launched.find((candidate) => candidate.threadId === threadId);
          return Effect.succeed(
            launch === undefined
              ? null
              : {
                  ...liveThreadShell(launch.threadId!),
                  projectId: launch.projectId,
                  modelSelection: launch.modelSelection ?? modelSelection,
                  deletedAt: null,
                },
          );
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunch = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
        isNonGitProject: () => Effect.succeed(input.isNonGitProject ?? false),
        ...(input.runs && {
          checkRun: input.runs.checkRun,
          placeOf: ({ place = "machine" }) => Effect.succeed({ place }),
          threadStart: () => Effect.succeed({ default: "machine" }),
        }),
        launch: (launch) => {
          input.launched.push(launch);
          if (input.refusedByCeiling) {
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: launch.commandId,
                projectId: launch.projectId,
                cause: new OrchestratorRuntimeModeAboveCeilingError({
                  commandId: launch.commandId,
                  threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                  refused: "mode",
                  runtimeMode: launch.runtimeMode,
                  maxRuntimeMode: "approval-required",
                  organization: "Example Corp",
                }),
              }),
            );
          }
          const launchedThreadId = launch.threadId ?? ThreadId.make("thread:launched");
          const projection = idleThreadProjection({
            ...liveThreadShell(launchedThreadId, {
              runtimeMode: launch.runtimeMode,
              interactionMode: launch.interactionMode,
            }),
            projectId: launch.projectId,
            title: launch.title,
            modelSelection: launch.modelSelection ?? modelSelection,
          });
          return Effect.succeed({
            threadId: launchedThreadId,
            projection: {
              ...projection,
              thread: { ...projection.thread, gatewayKey: launch.gatewayKey },
            },
            resumed: false,
          });
        },
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedProjects = Layer.effect(
    Project.ProjectService,
    Effect.map(Project.ProjectService, (real) =>
      Project.ProjectService.of({
        ...real,
        workspaceScanDirectory: Effect.succeed,
        ...(input.onDeleteProject === undefined
          ? {}
          : {
              delete: (deleteInput) =>
                Effect.sync(() => {
                  input.onDeleteProject!(deleteInput.projectId);
                }).pipe(Effect.andThen(real.delete(deleteInput))),
            }),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedManagedFolders = Layer.effect(
    ManagedProjectFolders.ManagedProjectFolders,
    Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
      ManagedProjectFolders.ManagedProjectFolders.of({
        ...real,
        namedProjectsRoot: "/projects",
        isScratchProject: (id) => Effect.succeed(input.isScratchProject?.(id) ?? false),
      }),
    ),
  ).pipe(Layer.provide(layerSupport));

  const layerWrappedImport =
    input.importThread === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadImportService.ThreadImportService,
          Effect.map(ThreadImportService.ThreadImportService, (real) =>
            ThreadImportService.ThreadImportService.of({
              ...real,
              importThread: input.importThread!,
            }),
          ),
        ).pipe(Layer.provide(layerSupport));

  const layerWrappedLaunches =
    input.outage === undefined
      ? Layer.empty
      : Layer.effect(
          DelegateLaunches.DelegateLaunches,
          Effect.map(DelegateLaunches.DelegateLaunches, (real) => ({
            ...real,
            check: (instanceId, model, _options, gatewayKey) =>
              Effect.sync(() => {
                const outage = input.outage?.(gatewayKey);
                const isIts = outage?.model === undefined || outage.model === model;
                return instanceId === modelSelection.instanceId && isIts ? outage : undefined;
              }),
          })),
        ).pipe(Layer.provide(layerSupport));

  const layerDependencies = Layer.mergeAll(
    layerSupport,
    layerWrappedLaunches,
    input.budgets ?? Layer.empty,
    UserClock.layerOf(null),
    ProviderRegistryMock.layer(input.providers ?? []),
    layerWrappedThreads,
    layerWrappedLaunch,
    layerWrappedProjects,
    layerWrappedManagedFolders,
    layerWrappedImport,
    Layer.effect(
      GatewayKeys.GatewayKeys,
      Effect.map(GatewayKeys.GatewayKeys, (keys) => ({ ...keys, ...input.gatewayKeys })),
    ),
    input.runs === undefined ? Layer.empty : layerStub({ runRequest: input.runs.runRequest }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  );

  return Effect.gen(function* () {
    const built = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(layerDependencies),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(Effect.provideContext(built));
    const call = <Name extends keyof typeof ProjectToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit
        .handle(name, params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provideContext(built));
    return { projectId, modelSelection, built, call };
  });
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
          readonly agentTaskMachineMode?: RuntimeMode;
        },
      ) {
        const {
          targeted,
          overrideModel,
          hostedAppUrl,
          refusedByCeiling,
          agentTaskMachineMode,
          ...input
        } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const { projectId, modelSelection, call } = yield* clientLaunchHarness({
              runtimeModeCeiling,
              defaultRuntimeMode,
              launched,
              ...(overrideModel === undefined ? {} : { overrideModel }),
              ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
              ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
              ...(agentTaskMachineMode === undefined ? {} : { agentTaskMachineMode }),
            });
            const result = yield* call(
              "t3_thread_launch",
              targeted === false ? input : { ...input, projectId },
            );
            return { result: result.at(-1)?.result, launched, projectId, modelSelection };
          }),
        );
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const limited = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        runtimeMode: "full-access",
        agentTaskMachineMode: "auto-accept-edits",
      });
      expect(limited.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(limited.result).toMatchObject({
        runtimeModeReason: expect.stringContaining("to Auto-accept edits"),
      });

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Pi offers no Auto; a mode a provider lacks would run as Supervised.
      const pi = ProviderInstanceId.make("pi");
      const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          providers: [
            {
              instanceId: pi,
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
              supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
            },
          ],
        });
        const result = yield* call("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        });
        return { result: result.at(-1)?.result, launched };
      });

      const inherited = yield* launchPi();
      expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const requested = yield* launchPi("auto");
      expect(requested.result).toMatchObject({ code: "invalid_request" });
      expect(requested.launched).toHaveLength(0);

      const offered = yield* launchPi("approval-required");
      expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
    }),
  ),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const url = "https://github.com/Acme/App/pull/42";
      for (const pullRequests of [false, true]) {
        const { projectId, modelSelection, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          pullRequests,
        });
        const launch = (reviewPullRequest: string) =>
          call("t3_thread_launch", {
            projectId,
            modelSelection,
            title: "Review",
            reviewPullRequest,
          });
        if (!pullRequests) {
          expect((yield* launch(url)).at(-1)?.result).toMatchObject({ code: "capability_denied" });
          continue;
        }
        expect(
          (yield* launch("https://github.com/Acme/App/issues/42")).at(-1)?.result,
        ).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(0);
        yield* launch(url);
        expect(launched[0]?.reviewPullRequest).toEqual({
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url,
        });
      }
    }),
  ),
);

it.effect("looks for a spare key where the launched thread runs, also on a retry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const folders: Array<string | undefined> = [];
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        workspaceRoot: "/project",
        runs: { runRequest: () => Effect.die("no run here"), checkRun: () => Effect.void },
        gatewayKeys: {
          nameForStart: () => Effect.succeed("spare"),
          choiceOf: (_instanceId, name, folder) => {
            folders.push(folder);
            return Effect.succeed(
              folder === "/project" && name !== "own"
                ? { name, url: "https://gateway.example", key: Redacted.make("made-up-key") }
                : { name: "own" },
            );
          },
        },
      });
      const nextOf = Effect.fnUntraced(function* (clientRequestId: string, place?: "sandbox") {
        const parts = yield* call("t3_thread_launch", {
          projectId,
          modelSelection,
          title: "Long work",
          clientRequestId,
          ...(place && { place }),
        });
        return (parts.at(-1)!.result as { readonly next?: string }).next;
      });
      expect(yield* nextOf("here")).toBeUndefined();
      expect(yield* nextOf("here")).toBeUndefined();
      expect(yield* nextOf("in a sandbox", "sandbox")).toContain("no usable key for spare tokens");
      expect(folders).toEqual(["/project", "/project", undefined]);
    }),
  ),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(ThreadId.make("thread:bot"), {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:bot"),
          }),
          projectId: ProjectId.make("project:client-target"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          toolOverrides,
        },
      });
      yield* call("t3_thread_launch", { projectId, title: "Worker", modelSelection });

      expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
    }),
  ),
);

it.effect("a thread starts another from a run it may read, with that run's message and model", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const caller = ThreadId.make("thread:retro");
      const earlier = ThreadId.make("thread:parser");
      const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-then" };
      const run = (runId: string) => ({ threadId: earlier, runId: RunId.make(runId) });
      let kept = true;
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: {
          ...liveThreadShell(caller, {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: RunId.make("run:retro"),
          }),
          projectId: ProjectId.make("project:client-target"),
        },
        runs: {
          runRequest: (actor, { runId }) => {
            expect(actor).toEqual({ kind: "thread", threadId: caller });
            if (runId === "run:foreign") return Effect.fail(failure("denied", "permission"));
            return Effect.succeed({
              text:
                runId === "run:files"
                  ? "![a.png](t3-context://v1/image/ctx_1)"
                  : "Fix the parser [Terminal](t3-context://v1/terminal/ctx_2)",
              attachments: 2,
              modelSelection: model,
            });
          },
          checkRun: () =>
            kept
              ? Effect.void
              : Effect.fail(new SandboxRunError({ reason: "removed", commit: "c".repeat(40) })),
        },
      });
      const launch = (
        fromRun: ReturnType<typeof run>,
        input: {
          readonly workspaceStrategy?: Schema.Json;
          readonly message?: string;
          readonly modelSelection?: ModelSelection;
          readonly place?: "machine";
          readonly environmentId?: EnvironmentId;
          readonly clientRequestId?: string;
        } = {},
      ) =>
        Effect.map(
          call("t3_thread_launch", {
            projectId,
            title: "Parser again",
            workspaceStrategy: { type: "root", fromRun },
            ...input,
          }),
          (results) => results.at(-1)?.result,
        );

      expect(yield* launch(run("run:1"))).toMatchObject({
        place: "sandbox",
        attachmentsLeft: 2,
        modelSelection: model,
        startedFrom: "the files and skills that run run:1 of thread thread:parser started with",
      });
      expect(launched[0]).toMatchObject({
        place: "sandbox",
        modelSelection: model,
        workspaceStrategy: { type: "root", fromRun: run("run:1") },
      });
      expect(launched[0]?.initialMessage?.text).toBe("Fix the parser");

      const changed = yield* launch(run("run:1"), { message: "Fix the lexer", modelSelection });
      expect(changed).not.toHaveProperty("attachmentsLeft");
      expect(launched[1]).toMatchObject({ modelSelection });
      expect(launched[1]?.initialMessage?.text).toBe("Fix the lexer");

      // Agents see one merged object and write the run beside any type.
      for (const type of ["worktree", "existing_worktree"] as const) {
        const other = yield* launch(run("run:1"), {
          workspaceStrategy: { type, fromRun: run("run:1") },
        });
        expect(other).toMatchObject({
          place: "sandbox",
          startedFrom: expect.stringContaining("run run:1 of thread thread:parser"),
        });
        expect(launched.at(-1)?.workspaceStrategy).toEqual({
          type: "root",
          fromRun: run("run:1"),
        });
      }

      const refused = [
        yield* launch(run("run:foreign")),
        yield* launch(run("run:files")),
        // An older server would start from today's commit without a word.
        yield* launch(run("run:1"), {
          environmentId: EnvironmentId.make("elsewhere"),
          workspaceStrategy: { type: "worktree", fromRun: run("run:1") },
        }),
        yield* launch(run("run:1"), {
          workspaceStrategy: {
            type: "worktree",
            fromRun: run("run:1"),
            baseRef: GitRefName.make("main"),
            startFromOrigin: false,
          },
        }),
      ];
      kept = false;
      refused.push(yield* launch(run("run:1")));
      expect(refused).toMatchObject([
        { code: "capability_denied" },
        { code: "invalid_request", message: expect.stringContaining("only files") },
        { code: "invalid_request", message: expect.stringContaining("Omit environmentId") },
        { code: "invalid_request", message: expect.stringContaining("combined with baseRef.") },
        {
          code: "invalid_request",
          message: expect.stringContaining(`baseRef: "${"c".repeat(40)}"`),
        },
      ]);
      expect(launched).toHaveLength(4);

      // The key's first launch asked for no run, and its thread is what comes back.
      kept = true;
      const clientRequestId = "again";
      yield* launch(run("run:1"), { workspaceStrategy: { type: "root" }, clientRequestId });
      expect(yield* launch(run("run:1"), { clientRequestId })).toMatchObject({
        startedFrom: expect.stringMatching(/^not the files of run run:1/),
      });
    }),
  ),
);

it.effect("a launch says what its files are only as far as it knows", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const startedFrom = Effect.fn("test.startedFrom")(function* (
        input: Schema.JsonObject,
        project: "git" | "scratch" | "folder" = "git",
      ) {
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched: [],
          isScratchProject: () => project === "scratch",
          isNonGitProject: project === "folder",
          runs: { runRequest: () => Effect.die("unexpected"), checkRun: () => Effect.void },
        });
        const results = yield* call("t3_thread_launch", {
          projectId,
          title: "Parser",
          message: "Fix the parser",
          ...input,
        });
        const result = results.at(-1)?.result;
        expect(result).toHaveProperty("threadId");
        return (result as { readonly startedFrom?: string }).startedFrom;
      });
      const commit = "c".repeat(40);
      // A commit is the same on the remote, which the default setting asks for.
      expect(yield* startedFrom({ workspaceStrategy: { type: "worktree", baseRef: commit } })).toBe(
        `${commit}, without uncommitted changes`,
      );
      expect(yield* startedFrom({ workspaceStrategy: { type: "worktree", baseRef: "main" } })).toBe(
        "main, as on its remote if it is there, without uncommitted changes",
      );
      expect(
        yield* startedFrom({
          workspaceStrategy: { type: "root", branch: "t3/parser" },
          place: "sandbox",
        }),
      ).toBe("the project's commit on the branch t3/parser, without uncommitted changes");
      expect(yield* startedFrom({}, "scratch")).toBe("a new Scratch folder of its own");
      // Each repository in a plain folder starts from a branch of its own.
      const worktree = { type: "worktree", baseRef: "main" };
      expect(yield* startedFrom({ workspaceStrategy: worktree }, "folder")).toBeUndefined();
    }),
  ),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [
          driver === "claudeAgent"
            ? {
                slug: "claude-opus",
                name: "Opus",
                aliases: ["opus"],
                isCustom: false,
                capabilities: null,
              }
            : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
        // The project folder's own provider config adds a model the machine catalog lacks.
        workspaceSnapshots:
          driver === "codex"
            ? [
                {
                  cwd: "/projects/client-target",
                  checkedAt: "2026-01-01T00:00:00Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                    { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                  ],
                },
              ]
            : [],
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
      });
      const launchWith = (instanceId: string, model: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      for (const [instanceId, model] of [
        ["claudeAgent", "claude-unadvertised"],
        ["codex", "opus"],
      ] as const) {
        expect(yield* launchWith(instanceId, model)).toMatchObject({
          code: "model_unavailable",
          message: expect.stringContaining(
            `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
          ),
        });
      }
      expect(launched).toHaveLength(0);

      expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
        modelSelection: { instanceId: "claudeAgent", model: "Opus" },
      });
      expect(yield* launchWith("codex", "folder-local")).toMatchObject({
        modelSelection: { instanceId: "codex", model: "folder-local" },
      });
      expect(launched).toHaveLength(2);
    }),
  ),
);

describe("a launch from an instance that names the one its children run on", () => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const mine = ProviderInstanceId.make("claudeAgent_mine");
  const swarm = ProviderInstanceId.make("claudeAgent");
  const selection = {
    instanceId: mine,
    model: "claude-opus",
    options: [{ id: "effort", value: "high" }],
  };
  const providers: ServerProvider[] = [mine, swarm].map((instanceId) => ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  }));
  const instances = (swarmEnabled = true) => ({
    [mine]: { driver, enabled: true, childrenInstanceId: swarm },
    [swarm]: { driver, enabled: swarmEnabled },
  });

  it.effect.each([
    { from: "a thread on it", caller: true, asked: undefined, defaults: {} },
    { from: "a thread that asks for it", caller: true, asked: selection, defaults: {} },
    {
      from: "a project whose default it is",
      caller: false,
      asked: undefined,
      defaults: { overrideModel: selection },
    },
    {
      from: "a server whose default it is",
      caller: false,
      asked: undefined,
      defaults: { serverDefaultModel: selection },
    },
  ])("starts on the named one: $from", ({ caller, asked, defaults }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          providers,
          providerInstances: instances(),
          ...defaults,
          ...(caller && {
            callerThread: {
              ...liveThreadShell(ThreadId.make("thread:mine"), {
                runtimeMode: "full-access",
                interactionMode: "default",
                activeRunId: RunId.make("run:mine"),
              }),
              providerInstanceId: mine,
              projectId: ProjectId.make("project:client-target"),
              modelSelection: selection,
            },
          }),
        });
        const result = yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(asked && { modelSelection: asked }),
        });
        expect(result.at(-1)?.result).toMatchObject({ modelSelection: { instanceId: swarm } });
        expect(launched.map((launch) => launch.modelSelection)).toEqual([
          { ...selection, instanceId: swarm },
        ]);
      }),
    ),
  );

  it.effect("starts nothing while the named one is off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          providers,
          providerInstances: instances(false),
          overrideModel: selection,
        });
        const result = yield* call("t3_thread_launch", { title: "Fix", projectId });
        expect(result.at(-1)?.result).toMatchObject({
          code: "provider_unavailable",
          message: expect.stringContaining("that instance is turned off for this project"),
        });
        expect(launched).toHaveLength(0);
      }),
    ),
  );
});

describe("a launch on a model that is out", () => {
  const usageLimit: ProviderOutage = {
    kind: "usage_limit",
    model: "claude-opus",
    since: "2026-03-01T08:00:00.000Z",
    message: "You've hit your usage limit.",
    resetsAt: "2026-03-01T12:30:00.000Z",
  };
  const shortLimit: ProviderOutage = { ...usageLimit, startsWait: true };
  const noLogin: ProviderOutage = {
    kind: "no_usable_login",
    model: "claude-opus",
    since: "2026-03-01T08:00:00.000Z",
    message: "503 auth_unavailable: no auth available",
  };
  const parent = {
    environmentId: EnvironmentId.make("environment-elsewhere"),
    threadId: ThreadId.make("thread:elsewhere"),
    title: "Parent",
  };
  const launch = Effect.fn(function* (
    outage: ProviderOutage,
    input: {
      readonly message?: string;
      readonly delegatedFrom?: typeof parent & { readonly waitForLimit?: boolean };
    },
    linked = false,
  ) {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      outage: () => outage,
      linked,
    });
    const result = yield* call("t3_thread_launch", { title: "Fix", projectId, ...input });
    return { result: result.at(-1)?.result, launched };
  });

  it.effect("refuses a usage limit of any length with its end, and launches nothing", () =>
    Effect.gen(function* () {
      for (const outage of [usageLimit, shortLimit]) {
        const { result, launched } = yield* launch(outage, { message: "Fix the bug" });
        expect(result).toMatchObject({
          code: "model_unavailable",
          message:
            "claude-opus on provider instance claudeAgent can't run since 2026-03-01 08:00 UTC: its usage limit is used up. " +
            "It said: You've hit your usage limit. It opens again around 2026-03-01 12:30 UTC. " +
            "Nothing was started, and T3 Code won't start it later by itself. Don't send the same start again now. " +
            "No other provider instance here can run it now.",
        });
        expect(launched).toHaveLength(0);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("only its own model is refused, whichever is the project's", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const names = ["claude-opus", "claude-sonnet"] as const;
      for (const out of names) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          outage: () => ({ ...noLogin, model: out }),
        });
        for (const model of names) {
          const result = yield* call("t3_thread_launch", {
            title: "Fix",
            projectId,
            message: "Fix the bug",
            modelSelection: { instanceId, model },
          });
          expect(result.at(-1)?.result).toMatchObject(
            model === out
              ? {
                  code: "model_unavailable",
                  message: expect.stringContaining(
                    `${out} on provider instance claudeAgent can't run`,
                  ),
                }
              : { modelSelection: { instanceId, model } },
          );
        }
        expect(launched.map(({ modelSelection }) => modelSelection?.model)).toEqual(
          names.filter((model) => model !== out),
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("is checked on the key that the folder it runs in gives it", () =>
    Effect.gen(function* () {
      const workspaceRoot = "/projects/behind-another-gateway";
      const checkedOn: Array<GatewayKeyName | undefined> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        workspaceRoot,
        outage: (gatewayKey) => {
          checkedOn.push(gatewayKey);
          return undefined;
        },
        gatewayKeys: {
          nameForStart: () => Effect.succeed("spare"),
          choiceOf: (_instanceId, _name, cwd) =>
            Effect.succeed(
              cwd === workspaceRoot
                ? { name: "own" }
                : { name: "spare", url: "https://gateway.test", key: Redacted.make("spare-key") },
            ),
        },
      });
      yield* call("t3_thread_launch", { title: "Fix", projectId, message: "Fix the bug" });
      expect(checkedOn).toEqual(["own"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([{ linked: false }, { linked: true }])(
    "gives a retry of an accepted launch its thread, linked: $linked",
    ({ linked }) =>
      Effect.gen(function* () {
        let outage: ProviderOutage | undefined;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, call } = yield* clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          outage: () => outage,
          linked,
        });
        const launchAs = (clientRequestId: string) =>
          call("t3_thread_launch", {
            title: "Fix",
            projectId,
            message: "Fix the bug",
            clientRequestId,
            ...(linked && { delegatedFrom: parent }),
          }).pipe(Effect.map((result) => result.at(-1)?.result));
        yield* launchAs("accepted");
        outage = noLogin;
        expect(yield* launchAs("accepted")).toMatchObject({ threadId: launched[0]!.threadId });
        expect(launched[1]).toMatchObject({
          commandId: launched[0]!.commandId,
          threadId: launched[0]!.threadId,
        });
        expect(yield* launchAs("new")).toMatchObject({ code: "model_unavailable" });
        expect(launched).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect("makes a thread that starts nothing", () =>
    Effect.gen(function* () {
      const { launched } = yield* launch(noLogin, {});
      expect(launched).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("holds a linked machine's delegated task as delegate_task does there", () =>
    Effect.gen(function* () {
      const message = "Fix the bug";
      const held = [
        yield* launch(shortLimit, { message, delegatedFrom: parent }, true),
        yield* launch(
          usageLimit,
          { message, delegatedFrom: { ...parent, waitForLimit: true } },
          true,
        ),
      ];
      for (const { result, launched } of held) {
        expect(result).toMatchObject({
          next: expect.stringContaining(
            "T3 starts this task by itself and tries next at 2026-03-01T12:30:00.000Z.",
          ),
        });
        expect(launched[0]?.delegatedFrom).toEqual(parent);
      }
      const refused = [
        yield* launch(usageLimit, { message, delegatedFrom: parent }, true),
        yield* launch(noLogin, { message, delegatedFrom: { ...parent, waitForLimit: true } }, true),
      ];
      for (const { result, launched } of refused) {
        expect(result).toMatchObject({ code: "model_unavailable" });
        expect(launched).toHaveLength(0);
      }
      expect(refused[0]?.result).toMatchObject({
        message: expect.stringContaining("send it again with waitForLimit true"),
      });
    }).pipe(Effect.scoped),
  );
});

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agent = ProviderInstanceId.make("acp-agent");
      const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
        Effect.gen(function* () {
          const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
          const { projectId, call } = yield* clientLaunchHarness({
            runtimeModeCeiling,
            launched,
            providers: [
              {
                instanceId: agent,
                driver: ProviderDriverKind.make("acpRegistry"),
                enabled: true,
                installed: true,
                status: "ready",
                version: null,
                auth: { status: "authenticated" },
                checkedAt: "2026-01-01T00:00:00Z",
                models: [
                  {
                    slug: "default",
                    name: "Default",
                    isCustom: false,
                    capabilities: {
                      optionDescriptors: [
                        {
                          id: "_t3/session-mode",
                          label: "Mode",
                          type: "select",
                          options: [
                            { id: "default", label: "Default" },
                            { id: "yolo", label: "YOLO" },
                          ],
                          currentValue: "default",
                        },
                      ],
                    },
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ],
          });
          const result = yield* call("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          }).pipe(Effect.map((collected) => collected.at(-1)?.result));
          return { result, launched };
        });

      const supervised = yield* launchAs("approval-required");
      expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(supervised.launched).toHaveLength(0);

      const fullAccess = yield* launchAs("full-access");
      expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
        [{ id: "_t3/session-mode", value: "yolo" }],
      ]);
    }),
  ),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const launch = (clientRequestId: string | undefined) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        });

      yield* launch("fix-1");
      yield* launch("fix-1");
      yield* launch("fix-2");
      yield* launch(undefined);
      yield* launch(undefined);
      const ids = launched.map((input) => [input.commandId, input.threadId]);
      // The same key sends the same command and thread ids, which the launch
      // service replays instead of starting a second thread.
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
      expect(ids[2]).not.toEqual(ids[0]);
      // Without a key every launch is new.
      expect(ids[3]).not.toEqual(ids[4]);
    }),
  ),
);

it.effect("a launch takes its budget along once, and a refused budget launches nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const budgets = recordingBudgets({
        refuse: ({ input }) => (input.usd === 90 ? "noRoomAbove" : undefined),
      });
      const callerThread = liveThreadShell(ThreadId.make("thread:caller"));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        budgets: budgets.layer,
        callerThread,
      });
      const launch = (input: { readonly usd?: number; readonly clientRequestId: string }) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...input,
        }).pipe(Effect.map((result) => result.at(-1)?.result));

      expect(yield* launch({ usd: 90, clientRequestId: "refused" })).toMatchObject({
        message: "Only $4.20 is left above. Nothing was started.",
      });
      expect(launched).toHaveLength(0);

      yield* launch({ usd: 5, clientRequestId: "given" });
      yield* launch({ usd: 5, clientRequestId: "given" });
      yield* launch({ clientRequestId: "none" });
      expect(launched.map(({ budget }) => budget?.usd)).toEqual([5, undefined, undefined]);
      expect(launched[1]!.commandId).toBe(launched[0]!.commandId);
      expect(budgets.calls.slice(1)).toEqual([
        {
          method: "first",
          by: { type: "agent", threadId: callerThread.id },
          input: { parentThreadId: callerThread.id, usd: 5 },
        },
      ]);
    }),
  ),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, built, call } = yield* clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId: input.projectId,
          created: true,
          runId: null,
        });
      },
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      call("t3_thread_launch", {
        title: "Fix",
        projectId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        workspaceStrategy: { type: "existing_worktree", worktreePath },
      });

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imported = yield* call("t3_thread_import", {
      source: {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("thread-there"),
        handoffId: "handoff-alias",
      },
      projectId,
      title: "Moved",
      modelSelection,
      messages: [],
      worktreePath: alias,
    });
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
          workspaceStrategy.type !== "worktree"
            ? Effect.void
            : workspaceStrategy.baseRef === "t3/renamed"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBaseRefError({
                    projectId,
                    projectTitle: "Client target",
                    workspaceRoot: "/projects/client-target",
                    baseRef: workspaceStrategy.baseRef,
                  }),
                )
              : workspaceStrategy.branch === "feature/taken"
                ? Effect.fail(
                    new ThreadLaunch.ThreadLaunchBranchExistsError({
                      projectId,
                      projectTitle: "Client target",
                      branch: workspaceStrategy.branch,
                    }),
                  )
                : Effect.void,
      });
      const launchFrom = (baseRef: string, branch?: string) =>
        call("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        });

      const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
        ),
      });
      expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message:
          'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
      });
      expect(launched).toHaveLength(0);

      expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
      expect(launched).toHaveLength(1);
    }),
  ),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* call("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        });
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, built, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provideContext(built));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const result = (yield* call("t3_thread_launch", { title: "Fix", projectId })).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, modelSelection, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
      });
      const result = yield* call("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
      });
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    }),
  ),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: ThreadLaunch.ThreadLaunchInput[] = [];
      const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
      const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(driver === "claudeAgent"
          ? {
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      }));
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        fallbackModel,
        providers,
      });
      const result = yield* call("t3_thread_launch", {
        projectId,
        title: "Fallback",
      });
      expect(result.at(-1)?.result).toMatchObject({
        modelSelection: fallbackModel,
      });
      expect(launched[0]?.modelSelection).toEqual(fallbackModel);
    }),
  ),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const deleted: Array<ProjectId> = [];
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        isScratchProject: (id) => id === ProjectId.make("project:client-target"),
        onDeleteProject: (id) => {
          deleted.push(id);
        },
      });

      const refused = yield* call("t3_project_delete", { projectId, force: true });

      expect(deleted).toEqual([]);
      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/scratch|no project/i),
      });
    }),
  ),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectId, call } = yield* clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        defaultAutoPull: true,
        launched: [],
      });

      const result = yield* call("t3_project_read", { projectId });

      expect(result.at(-1)?.result).toMatchObject({ id: projectId, autoPull: true });
    }),
  ),
);
