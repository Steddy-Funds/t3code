import {
  defaultInstanceIdForDriver,
  isProviderAvailable,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import { draftModelPickMatchesThread } from "./model.ts";

type InstanceSettings = Pick<ServerSettings, "providerInstances">;

export interface ProviderInstances {
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly providers: ReadonlyArray<ServerProvider>;
}

export interface NamedInstanceInput extends ProviderInstances {
  readonly projectId: ProjectId | null;
  readonly instanceId: ProviderInstanceId;
  readonly inheritedModel?: string | undefined;
}

const instanceConfig = (settings: InstanceSettings, instanceId: ProviderInstanceId) =>
  Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;

export const childrenInstanceIdOf = (
  settings: InstanceSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceId => instanceConfig(settings, instanceId)?.childrenInstanceId ?? instanceId;

export const userInstanceIdOf = (
  settings: InstanceSettings,
  instanceId: ProviderInstanceId,
): ProviderInstanceId => instanceConfig(settings, instanceId)?.userInstanceId ?? instanceId;

export const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

export const namedInstanceProblem = (
  { settings, providers, projectId, instanceId, inheritedModel }: NamedInstanceInput,
  namedInstanceId: ProviderInstanceId,
): string | undefined => {
  const named = providers.find((provider) => provider.instanceId === namedInstanceId);
  if (named === undefined) return "that instance does not exist";
  const own = providers.find((provider) => provider.instanceId === instanceId);
  const driver = instanceConfig(settings, instanceId)?.driver ?? own?.driver;
  if (named.driver !== driver) {
    return `that instance uses driver ${named.driver}, not ${driver}`;
  }
  if (!resolveProjectProviderInstanceEnabled(settings, projectId, namedInstanceId)) {
    return `that instance is turned off${projectId === null ? "" : " for this project"}`;
  }
  const modelOfferedOnlyByOwn =
    inheritedModel !== undefined &&
    own !== undefined &&
    named.models.length > 0 &&
    advertisedModel(own, inheritedModel) !== undefined &&
    advertisedModel(named, inheritedModel) === undefined;
  return modelOfferedOnlyByOwn ? `that instance does not offer model ${inheritedModel}` : undefined;
};

export const providerCannotRun = (provider: ServerProvider) =>
  !isProviderAvailable(provider) ||
  provider.auth.status === "unauthenticated" ||
  (!provider.installed && provider.status === "error");

export const userModelSelection = ({
  selection,
  ...input
}: Omit<NamedInstanceInput, "instanceId" | "inheritedModel"> & {
  readonly selection: ModelSelection;
}): ModelSelection => {
  const { instanceId } = selection;
  const userInstanceId = userInstanceIdOf(input.settings, instanceId);
  if (userInstanceId === instanceId) return selection;
  const cannotRun = input.providers.some(
    (provider) => provider.instanceId === userInstanceId && providerCannotRun(provider),
  );
  return cannotRun ||
    namedInstanceProblem(
      { ...input, instanceId, inheritedModel: selection.model },
      userInstanceId,
    ) !== undefined
    ? selection
    : { ...selection, instanceId: userInstanceId };
};

const onlyDriverNamedIn = (
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<ServerProvider>,
) => {
  const words = instanceId.split(/[-_]/);
  const named = providers.flatMap(({ driver }) => {
    const [shortName = driver] = driver.split(/(?=[A-Z])/);
    return words.includes(driver) || words.includes(shortName) ? [driver] : [];
  });
  return new Set(named).size === 1 ? named[0] : undefined;
};

export const newThreadPick = ({
  settings,
  providers,
  projectId,
  selection,
}: {
  readonly settings: ProviderInstances["settings"] | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly selection: ModelSelection;
}): ModelSelection => {
  const { instanceId, model } = selection;
  const isSwitchedOn = (id: ProviderInstanceId) => {
    const reported = providers.find((provider) => provider.instanceId === id);
    if (settings === undefined) return reported?.enabled === true;
    return reported === undefined
      ? resolveProjectProviderInstanceEnabled(settings, projectId, id)
      : resolveReportedProviderEnabled(settings, projectId, reported);
  };
  if (isSwitchedOn(instanceId)) return selection;
  const pickedDriver =
    providers.find((provider) => provider.instanceId === instanceId)?.driver ??
    (settings && instanceConfig(settings, instanceId)?.driver) ??
    onlyDriverNamedIn(instanceId, providers);
  const standard = providers.find(
    ({ instanceId: id, driver }) =>
      driver === pickedDriver && id === defaultInstanceIdForDriver(driver),
  );
  return standard !== undefined &&
    standard.instanceId !== instanceId &&
    standard.installed &&
    isSwitchedOn(standard.instanceId) &&
    !providerCannotRun(standard) &&
    advertisedModel(standard, model) !== undefined
    ? { ...selection, instanceId: standard.instanceId }
    : selection;
};

export const threadStartedByUser = (
  thread: Pick<OrchestrationV2ThreadShell, "createdBy" | "delegatedFrom" | "workflowRun"> & {
    readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  },
) =>
  thread.createdBy === "user" &&
  thread.delegatedFrom === undefined &&
  thread.workflowRun === undefined &&
  thread.lineage?.relationshipToParent !== "subagent";

export const draftModelPickRunsOnThread = (
  pick: ModelSelection,
  thread: Pick<
    OrchestrationV2ThreadShell,
    "createdBy" | "delegatedFrom" | "workflowRun" | "lineage" | "projectId" | "modelSelection"
  >,
  instances: ProviderInstances | null,
): boolean =>
  draftModelPickMatchesThread(pick, thread.modelSelection) ||
  (instances !== null &&
    threadStartedByUser(thread) &&
    draftModelPickMatchesThread(
      userModelSelection({
        settings: instances.settings,
        providers: instances.providers,
        projectId: thread.projectId,
        selection: pick,
      }),
      thread.modelSelection,
    ));
