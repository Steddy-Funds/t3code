import {
  type ComputeBindingStatus,
  type ComputeFailure,
  ComputeFailureCode,
  type GatewayKeyName,
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type * as AppKeys from "../appKeys/AppKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as ThreadModelEnv from "../modelEnv/ThreadModelEnv.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import type * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    computeFailure: Schema.optionalKey(Schema.String),
    computeCode: Schema.optionalKey(ComputeFailureCode),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.computeFailure) return this.computeFailure;
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    readonly includeWorkspace?: boolean;
    readonly gatewayKey?: GatewayKeyName;
    /**
     * For what starts a session. Without it a thread in a sandbox gets a policy with no folder,
     * which cannot start one, and its sandbox is neither asked nor waited for.
     */
    readonly openSandbox?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

/** What a person reads when a turn cannot start in the thread's sandbox. */
const sandboxMessage = (
  { code, reason }: ComputeFailure,
  { binding, connection }: Pick<ComputeBindingStatus, "binding" | "connection">,
) => {
  if (reason === "startup_reads")
    return "T3 Code couldn’t read your own Codex or Claude instructions on its machine, so your message was not run. Check AGENTS.md or CLAUDE.md in the provider’s home folder there, then send it again.";
  if (code === "invalid_request" && reason === "quota")
    return "The instructions for this thread are too long for a sandbox, so your message was not run. Shorten the AGENTS.md or CLAUDE.md files of the project or your own, then send it again.";
  const saved = binding?.snapshotDigest != null;
  const leave = `Open “Sandbox…” in the thread’s menu to ${saved ? "move the thread to another sandbox, which continues from the last snapshot, or to " : ""}return it to its machine.`;
  if (connection === "stopped" || (code === "unavailable" && reason === "generation"))
    return `This thread’s sandbox has stopped, so your message was not run. ${saved ? "Files changed there since the last snapshot are gone." : "Its files are gone, because no snapshot of them was saved."} ${leave}`;
  if (code === "denied")
    return "This thread may no longer use its sandbox, so your message was not run. An administrator can allow it again, or return the thread to its machine with “Sandbox…” in the thread’s menu.";
  if (code === "stale_binding")
    return "This thread’s move to a sandbox is not finished, so your message was not run. Open “Sandbox…” in the thread’s menu to see where it stands.";
  if (code === "no_capacity" || code === "budget_exceeded")
    return "The time reserved for this thread’s sandbox is over, so your message was not run. Open “Sandbox…” in the thread’s menu to reserve more.";
  return `T3 Code can’t reach this thread’s sandbox right now, so your message was not run. Send it again in a moment. If that doesn’t help: ${leave}`;
};

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const sessionsGatewayKey = Effect.fnUntraced(function* (
  gatewayKeys: Pick<Effect.Success<typeof GatewayKeys.GatewayKeys>, "nameFor" | "choiceOf">,
  { thread, modelSelection, gatewayKey }: Parameters<RuntimePolicyV2Shape["resolve"]>[0],
  cwd?: string,
) {
  const name = gatewayKey ?? (yield* gatewayKeys.nameFor(thread.id));
  const choice = yield* gatewayKeys.choiceOf(modelSelection.instanceId, name, cwd);
  return choice.name === "own" ? {} : { gatewayKey: choice.key };
});

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | AppKeys.AppKeys
  | ComputeService
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | T3ProjectFileLoader.T3ProjectFileLoader
  | WorkspaceFolders.WorkspaceFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
  | ServerEnvironment.ServerEnvironmentIdentity
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const compute = yield* ComputeService;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const gatewayKeys = yield* GatewayKeys.GatewayKeys;
    const modelEnv = yield* ThreadModelEnv.make;
    const hostVariableNames = Object.keys(yield* HostProcess.Environment);
    const toldWhatIsMissing = new Set<string>();
    // Every adapter adds the thread's own id beside this.
    const ownEnvironment = {
      [PortScanner.AGENT_ENVIRONMENT_ENV]: Redacted.make(yield* identity.getEnvironmentId),
    };
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const threadId = input.thread.id;
        const refuse = (computeCode: ComputeFailure["code"], computeFailure: string) =>
          new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            computeCode,
            computeFailure,
          });
        const explained = Effect.catch((error: ComputeFailure) =>
          Effect.gen(function* () {
            const status = yield* compute
              .binding({ kind: "thread", threadId }, { threadId })
              .pipe(Effect.orElseSucceed(() => ({ binding: null })));
            return yield* refuse(error.code, sandboxMessage(error, status));
          }),
        );
        const adapter = instance?.orchestrationAdapter;
        const inSandbox = yield* compute.bound(threadId).pipe(explained);
        if (inSandbox && !adapter?.computeV1)
          return yield* refuse(
            "unsupported_surface",
            "This provider cannot isolate native tools for a sandbox. Choose Codex or Claude.",
          );
        const session =
          inSandbox && input.openSandbox
            ? yield* (adapter?.computeInstructions ?? Effect.succeed("")).pipe(
                Effect.flatMap((userInstructions) =>
                  compute.session({ kind: "thread", threadId }, { threadId, userInstructions }),
                ),
                explained,
              )
            : undefined;
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        if (inSandbox)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            ...(session && { compute: session }),
            cwd: null,
            runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
            interactionMode: input.thread.interactionMode,
            ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
            environment: ownEnvironment,
            ...(yield* sessionsGatewayKey(gatewayKeys, input)),
          });
        const projectRoot = projects.get(input.thread.projectId).pipe(
          Effect.mapError(
            (cause) =>
              new RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause: "Project not found.",
                  }),
                ),
              onSome: (project) => Effect.succeed(project.workspaceRoot),
            }),
          ),
        );
        const cwd = input.thread.worktreePath ?? (yield* projectRoot);
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const workspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        // A GitHub token set on the provider instance itself names who that agent is.
        const instanceVariableNames = yield* serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            (settings.providerInstances[input.modelSelection.instanceId]?.environment ?? []).map(
              ({ name }) => name,
            ),
          ),
          Effect.orElseSucceed(() => []),
        );
        const instanceSetsToken = instanceVariableNames.some(
          (name) => name === "GH_TOKEN" || name === "GITHUB_TOKEN",
        );
        const forgeEnvironment = instanceSetsToken ? {} : yield* agentEnvironment.forCheckout(cwd);
        const root = yield* projectRoot.pipe(Effect.orElseSucceed(() => cwd));
        const appVariables = ThreadModelEnv.withoutNames(
          yield* modelEnv.forThread({
            threadId,
            projectId: input.thread.projectId,
            instanceId: input.modelSelection.instanceId,
            folders: [cwd, root],
            from: "this-machine",
          }),
          Object.keys(forgeEnvironment),
        );
        const shellIsApart = adapter?.keepsShellEnvironmentFromItsProcess === true;
        const threadEnvironmentIsIgnored = yield* (
          adapter?.ignoresThreadEnvironment ?? Effect.succeed(false)
        );
        const processVariables =
          shellIsApart || threadEnvironmentIsIgnored
            ? {}
            : ThreadModelEnv.withoutNames(ThreadModelEnv.withoutSignInNames(appVariables), [
                ...hostVariableNames,
                ...instanceVariableNames,
              ]);
        const missing = Object.keys(appVariables).filter(
          (name) => !shellIsApart && !(name in processVariables),
        );
        if (missing.length > 0 && !toldWhatIsMissing.has(threadId)) {
          toldWhatIsMissing.add(threadId);
          yield* Effect.logInfo(
            "This agent can't keep these names of modelEnv to its shell, so they are left out and their calls count on no thread",
            { threadId, providerInstanceId: input.modelSelection.instanceId, names: missing },
          );
        }
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          environment: { ...processVariables, ...forgeEnvironment, ...ownEnvironment },
          ...(shellIsApart && Object.keys(appVariables).length > 0
            ? { shellEnvironment: appVariables }
            : {}),
          ...(yield* sessionsGatewayKey(gatewayKeys, input, cwd)),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined || policy.compute ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
