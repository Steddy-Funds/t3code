import {
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
  type ProjectId,
  type SecretRef,
  type BucketEditedError,
  MACHINE_BUCKETS_THREAD_TAG,
  MACHINE_SAMPLE_MIN_INTERVAL_MS,
  type MachineActor,
  MachineBucketId,
  type MachineBucketLimitError,
  type MachineClaimError,
  OrchestratorMcpFailure,
  type ServerSettings,
  type ServerSettingsError,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as MachineStatus from "../../../resourceTelemetry/MachineStatus.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as HostProcesses from "../../../resourceTelemetry/HostProcesses.ts";
import * as ProcessOwnership from "../../../resourceTelemetry/ProcessOwnership.ts";
import * as ThreadResources from "../../../resourceTelemetry/ThreadResources.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { assertNotLinked, assertSameLink, callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertTargetWithinLimits,
  type Caller,
  loadCaller,
  readCaller,
  threadNotFound,
  unavailable,
} from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;

// Keep whole grapheme clusters within the code point limit so a flag or joined emoji is never cut.
function cutInstructions(text: string, limit: number) {
  const starts: number[] = [];
  let count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    count += Array.from(segment).length;
    if (count > limit) {
      // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
      let end = index;
      while (end > 0 && MARK.test(text.slice(end, end + 2))) end = starts.pop() ?? 0;
      return { text: text.slice(0, end), truncated: true };
    }
    starts.push(index);
  }
  return { text, truncated: false };
}

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server, existing, projectId);
  }
  if (server.args !== undefined || server.env !== undefined || server.headers !== undefined) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
const ownershipFailure = (
  error: MachineClaimError | BucketEditedError | MachineBucketLimitError | ServerSettingsError,
) => {
  switch (error._tag) {
    case "ServerSettingsError":
      return unavailable();
    case "BucketEditedError":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "MachineClaimError":
      return error.reason === "refused"
        ? new OrchestratorMcpFailure({ code: "capability_denied", message: error.message })
        : invalid(error.message);
    case "MachineBucketLimitError":
      return invalid(error.message);
  }
};

/** Threads tagged for auto-buckets write as `auto`; clients outside a thread act for the user. */
const bucketActor = ({ caller }: Caller): MachineActor =>
  caller === undefined
    ? { type: "user" }
    : caller.tags?.includes(MACHINE_BUCKETS_THREAD_TAG) === true
      ? { type: "auto", threadId: caller.id }
      : { type: "agent", threadId: caller.id };

/** Another thread's claims follow the same rule as changing that thread. */
const assertMayChangeThread = Effect.fn("EnvironmentHandlers.assertMayChangeThread")(function* (
  caller: Caller,
  threadId: ThreadId,
) {
  if (threadId === caller.caller?.id) return;
  const target = yield* caller.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (target === null || target.deletedAt !== null) {
    return yield* threadNotFound(
      caller.threads,
      caller.scope,
      threadId,
      "The thread was not found.",
    );
  }
  yield* assertTargetWithinLimits(caller.limits, target);
  yield* assertSameLink(caller, target);
});

const DEFAULT_PROCESS_LIMIT = 20;
// Ten minutes of 30 s rollups: enough to see a trend without the whole hour.
const RECENT_THREAD_POINTS = 20;

const newBucketId = Effect.fn("EnvironmentHandlers.newBucketId")(function* () {
  const random = yield* SecureRandom.SecureRandom;
  return MachineBucketId.make(`bucket_${yield* random.uuidV4()}`);
});

export const layer = McpToolAccess.toLayer(
  EnvironmentToolkit,
  Effect.gen(function* () {
    const ownership = yield* ProcessOwnership.ProcessOwnership;
    const hostResources = yield* MachineStatus.MachineStatus;
    const hostProcesses = yield* HostProcesses.HostProcesses;
    const threadResources = yield* ThreadResources.ThreadResources;

    const perCoreSample = Effect.scoped(
      hostResources
        .samples(MACHINE_SAMPLE_MIN_INTERVAL_MS)
        .pipe(Effect.flatMap(Stream.runHead), Effect.map(Option.getOrUndefined)),
    );

    const runningThreads = Effect.fn("EnvironmentHandlers.runningThreads")(function* (
      caller: Caller,
    ) {
      const usage = yield* threadResources.byThread;
      const rows = yield* Effect.forEach(
        usage,
        ([threadId, totals]) =>
          caller.threads.getThreadShell(threadId).pipe(
            Effect.map((shell) =>
              shell === null || shell.deletedAt !== null
                ? []
                : [{ threadId, title: shell.title, usage: totals }],
            ),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 8 },
      );
      return rows.flat();
    });

    const threadUsage = Effect.fn("EnvironmentHandlers.threadUsage")(function* (
      caller: Caller,
      threadId: ThreadId,
    ) {
      const shell = yield* caller.threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(unavailable));
      if (shell === null || shell.deletedAt !== null) {
        return yield* threadNotFound(
          caller.threads,
          caller.scope,
          threadId,
          "The thread was not found.",
        );
      }
      const { current, history } = yield* threadResources.read(threadId);
      return { threadId, current, recent: history.slice(-RECENT_THREAD_POINTS) };
    });

    return {
      t3_environment_read: McpToolAccess.reads(() =>
        Effect.gen(function* () {
          const { descriptor, settings } = yield* access;
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          return {
            environmentId: descriptor.environmentId,
            label: descriptor.label,
            serverVersion: descriptor.serverVersion,
            platform: descriptor.platform,
            preferences: preferences(current),
            machine: yield* machine,
            pinTags: current.pinTags.map(({ slug, label, description }) => ({
              slug,
              label,
              description,
            })),
          };
        }),
      ),
      t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          const update = Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            const { settings } = yield* access;
            return preferences(
              yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
            );
          });
          return yield* scope.thread === undefined
            ? update
            : executor.withLock(scope.thread.threadId, update);
        }),
      ),
      t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
        Effect.gen(function* () {
          const { settings } = yield* access;
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          if (projectId === undefined) return mcpServersView(current.mcpServers);
          yield* requireProject(projectId);
          return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
        }),
      ),
      t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          const update = Effect.gen(function* () {
            const { caller } = yield* check;
            const { settings } = yield* access;
            const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
            if (projectId !== undefined) {
              yield* requireProject(projectId);
              const entry =
                server === null
                  ? null
                  : yield* projectServerEntry(
                      server,
                      current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                      current.mcpServers[name],
                      caller?.projectId,
                    );
              const saved = yield* settings
                .updateProjectMcpServer(projectId, name, entry)
                .pipe(Effect.mapError(unavailable));
              return mcpServersView(saved.projectSettingsOverrides[projectId]?.mcpServers ?? {});
            }
            const config =
              server === null
                ? null
                : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
            const saved = yield* (yield* McpSignIn.McpSignIn)
              .saveServer({ threadId: scope.thread?.threadId, name, config })
              .pipe(
                Effect.mapError((error) =>
                  error._tag === "ProviderMcpSignInError"
                    ? new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: error.detail,
                      })
                    : unavailable(),
                ),
              );
            return mcpServersView(saved.mcpServers);
          });
          return yield* scope.thread === undefined
            ? update
            : executor.withLock(scope.thread.threadId, update);
        }),
      ),
      t3_machine_read: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const context = yield* access;
          const current = yield* context.settings.getSettings.pipe(Effect.mapError(unavailable));
          const bucketNames = new Map(
            Object.values(current.machineResources.buckets).map((bucket) => [
              bucket.id,
              bucket.name,
            ]),
          );
          // A peer link gets names, pids and usage, never command lines.
          const commands = callerLinkOrigin(context) === undefined;
          const limit =
            input.processes === undefined ? 0 : (input.processes.limit ?? DEFAULT_PROCESS_LIMIT);
          const processWalk = Effect.gen(function* () {
            if (input.processes?.unbucketed === true) {
              const { buckets, ...unbucketed } = yield* hostProcesses.unbucketed({
                limit,
                commands,
                bucketNames,
              });
              return { buckets, output: { unbucketed } };
            }
            const { buckets, snapshot } = yield* hostProcesses.snapshot({
              limit,
              groupBy: input.processes?.groupBy ?? "none",
              commands,
              bucketNames,
            });
            return { buckets, output: { processes: snapshot } };
          });
          const [status, sample, walk, running, thread] = yield* Effect.all(
            [
              hostResources.status.pipe(Stream.runHead),
              perCoreSample,
              processWalk.pipe(Effect.result),
              runningThreads(context),
              input.threadId === undefined
                ? Effect.undefined
                : threadUsage(context, input.threadId),
            ],
            { concurrency: "unbounded" },
          );
          if (Option.isNone(status)) return yield* unavailable();
          const { verdict, reason, sampleAgeMs, totals } = status.value;
          return {
            verdict,
            reason,
            sampleAgeMs,
            totals,
            perCore: (sample?.perCore ?? []).map(Math.round),
            ...(sample?.gpus === undefined ? {} : { gpus: sample.gpus }),
            ...(Result.isSuccess(walk) ? { buckets: walk.success.buckets } : {}),
            runningThreads: running,
            ...(input.processes === undefined
              ? {}
              : Result.isSuccess(walk)
                ? walk.success.output
                : { processesUnavailable: walk.failure.message }),
            ...(thread === undefined ? {} : { thread }),
            ...(input.show === true
              ? {
                  machineCard: {
                    environmentId: context.descriptor.environmentId,
                    snapshot: { verdict, reason, totals },
                  },
                }
              : {}),
          };
        }),
      ),
      t3_machine_buckets: McpToolAccess.either(
        (input) => input.action === "list",
        McpToolAccess.reads(() =>
          Effect.gen(function* () {
            const { settings } = yield* access;
            const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
            return { buckets: Object.values(current.machineResources.buckets) };
          }),
        ),
        McpToolAccess.writes(
          (input) =>
            Effect.gen(function* () {
              const context = yield* access;
              const actor = bucketActor(context);
              if (input.action === "delete") {
                if (input.bucketId === undefined) return yield* invalid("Pass `bucketId`.");
                yield* ownership
                  .deleteBucket(input.bucketId, actor)
                  .pipe(Effect.mapError(ownershipFailure));
                return { deleted: input.bucketId };
              }
              if (input.bucket === undefined) return yield* invalid("Pass `bucket`.");
              const id = input.bucket.id ?? (yield* newBucketId());
              const bucket = yield* ownership
                .upsertBucket({ ...input.bucket, id }, actor)
                .pipe(Effect.mapError(ownershipFailure));
              return { bucket };
            }),
          { noun: "this machine's buckets" },
        ),
      ),
      t3_resource_claim: McpToolAccess.actsAsCaller((input) =>
        Effect.gen(function* () {
          const caller = yield* loadCaller();
          const scope = yield* McpInvocationContext.requireThreadScope(caller.scope, "This tool");
          const callerThreadId = scope.thread.threadId;
          if (input.action === "list") {
            const threadId = input.threadId ?? callerThreadId;
            const claims = yield* ownership.claims;
            return { claims: claims.filter((claim) => claim.threadId === threadId) };
          }
          yield* assertNotLinked(caller, "claim or release this machine's processes");
          const actor: MachineActor = { type: "agent", threadId: callerThreadId };
          if (input.action === "claim") {
            if (input.target === undefined) return yield* invalid("Pass `target`.");
            const threadId = input.threadId ?? callerThreadId;
            yield* assertMayChangeThread(caller, threadId);
            const claim = yield* ownership
              .claim({ threadId, target: input.target }, actor)
              .pipe(Effect.mapError(ownershipFailure));
            return { claim };
          }
          if (input.claimId === undefined) return yield* invalid("Pass `claimId`.");
          const claim = (yield* ownership.claims).find((each) => each.id === input.claimId);
          if (claim === undefined) {
            return yield* invalid(
              `No claim ${input.claimId}: it was released, its target exited, or the server restarted.`,
            );
          }
          yield* assertMayChangeThread(caller, claim.threadId);
          yield* ownership.release(claim.id);
          return { released: claim.id };
        }),
      ),
    } satisfies McpToolAccess.Handlers<typeof EnvironmentToolkit.tools>;
  }),
);
