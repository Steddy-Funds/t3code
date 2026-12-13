import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  Claim,
  ClaimId,
  ClaimTarget,
  ExecutionEnvironmentDescriptor,
  GpuDeviceSample,
  MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT,
  MachineBucket,
  MachineBucketId,
  MachineBucketInput,
  MachineProcessSnapshot,
  MachineProcessSnapshotGroupBy,
  MachineTotalsSummary,
  MachineVerdict,
  MachineVerdictReason,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PinTagDefinition,
  PositiveInt,
  HostPressureLevel,
  McpServerName,
  ProjectId,
  ServerSettings,
  SecretRef,
  ServerSettingsPatch,
  ThreadId,
  ThreadResourcePoint,
  ThreadResourceTotals,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { MachineCardSnapshot } from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences, current machine load and `pinTags` (classes for `t3_thread_organize` `pin`). To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Highest priority first. Absent from servers that predate pin classes. */
    pinTags: Schema.optional(
      Schema.Array(
        Schema.Struct({
          slug: PinTagDefinition.fields.slug,
          label: PinTagDefinition.fields.label,
          description: PinTagDefinition.fields.description,
        }),
      ),
    ),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment-wide preferences. Live full-access or default caller thread only. Omitted fields are unchanged; `customInstructions: ''` clears it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
const MachineReadTool = Tool.make("t3_machine_read", {
  ...shared,
  description:
    "Read this machine's load: verdict (stressed or not, and why), totals, per-core CPU %, GPUs, bucket totals and running threads' usage. `processes` adds the busiest processes (`limit`, default 20) and `groupBy` totals, or with `unbucketed: true` those no thread, claim or bucket owns and their share; `threadId` adds that thread's usage, its subagents' included. `show: true` also shows the user a live card.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    processes: Schema.optionalKey(
      Schema.Struct({
        groupBy: Schema.optionalKey(MachineProcessSnapshotGroupBy),
        limit: Schema.optionalKey(
          Schema.Int.check(
            Schema.isBetween({ minimum: 1, maximum: MACHINE_PROCESS_SNAPSHOT_MAX_LIMIT }),
          ),
        ),
        unbucketed: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    threadId: Schema.optionalKey(ThreadId),
    show: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    verdict: MachineVerdict,
    reason: Schema.NullOr(MachineVerdictReason),
    sampleAgeMs: NonNegativeInt,
    totals: Schema.NullOr(MachineTotalsSummary),
    perCore: Schema.Array(Schema.Number),
    gpus: Schema.optionalKey(Schema.Array(GpuDeviceSample)),
    buckets: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          bucketId: MachineBucketId,
          name: Schema.String,
          cpuPercent: Schema.Number,
          rssBytes: NonNegativeInt,
          count: NonNegativeInt,
        }),
      ),
    ),
    runningThreads: Schema.Array(
      Schema.Struct({ threadId: ThreadId, title: Schema.String, usage: ThreadResourceTotals }),
    ),
    processes: Schema.optionalKey(MachineProcessSnapshot),
    unbucketed: Schema.optionalKey(
      Schema.Struct({
        sharePercent: Schema.NullOr(Schema.Number),
        sampleAgeMs: NonNegativeInt,
        processes: Schema.Array(
          Schema.Struct({
            pid: NonNegativeInt,
            ppid: NonNegativeInt,
            name: Schema.String,
            exe: Schema.String,
            command: Schema.optionalKey(Schema.String),
            cwd: Schema.optionalKey(Schema.String),
            user: Schema.String,
            container: Schema.optionalKey(Schema.String),
            parent: Schema.optionalKey(Schema.String),
            cpuPercent: Schema.Number,
            rssBytes: NonNegativeInt,
          }),
        ),
        truncated: Schema.optionalKey(PositiveInt),
      }),
    ),
    processesUnavailable: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(
      Schema.Struct({
        threadId: ThreadId,
        current: Schema.NullOr(ThreadResourceTotals),
        recent: Schema.Array(ThreadResourcePoint),
      }),
    ),
    machineCard: Schema.optionalKey(
      Schema.Struct({
        environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
        snapshot: MachineCardSnapshot,
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the MCP servers this environment gives agents, or with `projectId` that project's own entries. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const MachineBucketsTool = Tool.make("t3_machine_buckets", {
  ...shared,
  dependencies: [...shared.dependencies, SecureRandom.SecureRandom],
  description:
    "Group this machine's processes into named buckets for its task manager. `list` shows buckets and who last edited them; `upsert` creates one (omit `bucket.id`) or replaces it; `delete` removes `bucketId`. A process matching any rule joins the bucket.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "upsert", "delete"]),
    bucket: Schema.optionalKey(
      Schema.Struct({
        id: Schema.optionalKey(MachineBucketId),
        name: MachineBucketInput.fields.name,
        rules: MachineBucketInput.fields.rules,
      }),
    ),
    bucketId: Schema.optionalKey(MachineBucketId),
  }),
  success: Schema.Struct({
    buckets: Schema.optionalKey(Schema.Array(MachineBucket)),
    bucket: Schema.optionalKey(MachineBucket),
    deleted: Schema.optionalKey(MachineBucketId),
  }),
}).annotate(Tool.Destructive, true);
const ResourceClaimTool = Tool.make("t3_resource_claim", {
  ...shared,
  description:
    "Count a process tree, container or cgroup you started (a dev server, a test stack) as a thread's CPU and memory. `claim` takes `target` (a process needs its start time in epoch ms: `ps -o lstart= -p <pid>` converted; within 1 s matches), `release` takes `claimId`, `list` shows the thread's claims. `threadId` defaults to this thread. Claims end when the target exits or the server restarts.",
  parameters: Schema.Struct({
    action: Schema.Literals(["claim", "release", "list"]),
    target: Schema.optionalKey(ClaimTarget),
    threadId: Schema.optionalKey(ThreadId),
    claimId: Schema.optionalKey(ClaimId),
  }),
  success: Schema.Struct({
    claims: Schema.optionalKey(Schema.Array(Claim)),
    claim: Schema.optionalKey(Claim),
    released: Schema.optionalKey(ClaimId),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered with a server that needs one, such as Google's). Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project only; there `{ enabled }` alone switches the environment's server.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
  MachineReadTool,
  MachineBucketsTool,
  ResourceClaimTool,
);
