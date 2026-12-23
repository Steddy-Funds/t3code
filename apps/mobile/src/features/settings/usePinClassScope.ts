import { useAtomValue } from "@effect/atom-react";
import { pinTagScopeState } from "@t3tools/client-runtime/pin-tag-editor";
import { AuthSettingsWriteScope, type PinTagDefinition } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { editPinClasses, pendingPinClassesAtom } from "./pinClassSettings";
import { shownPinClasses } from "./pinClassStore";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

const storesPinClasses = (environment: EnvironmentPresentation) =>
  environment.serverConfig?.environment.capabilities.threadPinTags === true;

/** Whose pin classes the Settings filter selects, and which of those machines take an edit. */
export function usePinClassScope() {
  const m = useMessages();
  const { selectedIds, selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  const { environments } = useEnvironments();
  const pending = useAtomValue(pendingPinClassesAtom);
  const permitted = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const machines = selectedTargets.filter(storesPinClasses);
  const offline = environments.filter(
    (environment) =>
      environment.entry.enabled &&
      environment.connection.phase !== "connected" &&
      (selectedIds === null || selectedIds.has(environment.environmentId)),
  );
  // With no machine connected, the last list one of them reported still shows, read-only.
  const cached = machines.length > 0 ? undefined : offline.find((entry) => storesPinClasses(entry));
  const { catalog, differing } = pinTagScopeState(
    (cached ? [cached] : selectedTargets).map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      supportsPinTags: storesPinClasses(environment),
      catalog: shownPinClasses(
        environment.serverConfig?.settings.pinTags ?? [],
        pending.get(environment.environmentId),
      ),
    })),
    null,
  );
  const readOnly = machines.filter(({ environmentId }) => !permitted.has(environmentId));
  const managed = managedSettingReason(
    resolveMobileSettingsTargets(machines, null),
    ["pinTags"],
    m,
  );
  const canEdit =
    selectedProjectKey === null &&
    machines.length > 0 &&
    readOnly.length === 0 &&
    managed === undefined;
  return {
    /** Null when no selected machine has shown its classes to this phone. */
    classes: machines.length > 0 || cached ? catalog : null,
    machines,
    projectSelected: selectedProjectKey !== null,
    differing,
    unsupported: selectedTargets
      .filter((entry) => !storesPinClasses(entry))
      .map(({ label }) => label),
    offline: offline.map(({ label }) => label),
    readOnly: readOnly.map(({ label }) => label),
    managed,
    canEdit,
    edit: (update: (classes: ReadonlyArray<PinTagDefinition>) => ReadonlyArray<PinTagDefinition>) =>
      canEdit && editPinClasses(machines, update),
  };
}

export type PinClassScope = ReturnType<typeof usePinClassScope>;
