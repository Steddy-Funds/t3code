import {
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

type InstanceSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

export class ChildrenInstanceUnavailableError extends Schema.TaggedError<ChildrenInstanceUnavailableError>()(
  "ChildrenInstanceUnavailableError",
  { instanceId: Schema.String, childrenInstanceId: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `Provider instance ${this.instanceId} runs what agents start on ${this.childrenInstanceId}, but ${this.reason}. Nothing was started. The user can change this in Settings > Providers.`;
  }
}

const instanceConfig = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
) =>
  Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;

/** The instance that `instanceId` names for the work agents start from it, or itself. */
export const childrenInstanceIdOf = (
  settings: Pick<ServerSettings, "providerInstances">,
  instanceId: ProviderInstanceId,
): ProviderInstanceId => instanceConfig(settings, instanceId)?.childrenInstanceId ?? instanceId;

export const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/**
 * Where work an agent starts on `instanceId` runs. A named instance that cannot take it fails the
 * start: falling back would charge the instance the user kept for their own threads.
 */
export const resolveChildrenInstance = Effect.fn("childrenInstance.resolve")(function* (input: {
  readonly settings: InstanceSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly instanceId: ProviderInstanceId;
  readonly inheritedModel?: string | undefined;
}): Effect.fn.Return<ProviderInstanceId, ChildrenInstanceUnavailableError> {
  const { settings, providers, projectId, instanceId, inheritedModel } = input;
  const childrenInstanceId = childrenInstanceIdOf(settings, instanceId);
  if (childrenInstanceId === instanceId) return instanceId;
  const named = providers.find((provider) => provider.instanceId === childrenInstanceId);
  const own = providers.find((provider) => provider.instanceId === instanceId);
  const driver = instanceConfig(settings, instanceId)?.driver ?? own?.driver;
  const modelOfferedOnlyByOwn =
    inheritedModel !== undefined &&
    own !== undefined &&
    named !== undefined &&
    named.models.length > 0 &&
    advertisedModel(own, inheritedModel) !== undefined &&
    advertisedModel(named, inheritedModel) === undefined;
  const reason =
    named === undefined
      ? "that instance does not exist"
      : named.driver !== driver
        ? `that instance uses driver ${named.driver}, not ${driver}`
        : !resolveProjectProviderInstanceEnabled(settings, projectId, childrenInstanceId)
          ? `that instance is turned off${projectId === null ? "" : " for this project"}`
          : modelOfferedOnlyByOwn
            ? `that instance does not offer model ${inheritedModel}`
            : undefined;
  if (reason === undefined) return childrenInstanceId;
  return yield* new ChildrenInstanceUnavailableError({ instanceId, childrenInstanceId, reason });
});

/** `selection` on the instance its children run on, with its model and options. */
export const childrenModelSelection = (
  input: Omit<Parameters<typeof resolveChildrenInstance>[0], "instanceId" | "inheritedModel"> & {
    readonly selection: ModelSelection;
  },
) =>
  resolveChildrenInstance({
    ...input,
    instanceId: input.selection.instanceId,
    inheritedModel: input.selection.model,
  }).pipe(
    Effect.map((instanceId): ModelSelection =>
      instanceId === input.selection.instanceId
        ? input.selection
        : { ...input.selection, instanceId },
    ),
  );
