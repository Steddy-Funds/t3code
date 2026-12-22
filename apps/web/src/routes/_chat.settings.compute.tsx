import { createFileRoute } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { ComputeSettingsPanel } from "../components/settings/ComputeSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";

function SettingsComputeRoute() {
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  if (!environment)
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its compute.`
          : gt`Connect an environment to set up its compute.`}
      </p>
    );
  return (
    <ComputeSettingsPanel
      key={environment.environmentId}
      environmentId={environment.environmentId}
      machine={environment.label}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/compute")({
  component: SettingsComputeRoute,
});
