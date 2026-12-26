import {
  defaultInstanceIdForDriver,
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export interface ProviderInstances {
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly providers: ReadonlyArray<ServerProvider>;
}

const instanceConfig = (settings: ProviderInstances["settings"], instanceId: ProviderInstanceId) =>
  Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

const providerCannotRun = (provider: ServerProvider) =>
  !isProviderAvailable(provider) ||
  provider.auth.status === "unauthenticated" ||
  (!provider.installed && provider.status === "error");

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
