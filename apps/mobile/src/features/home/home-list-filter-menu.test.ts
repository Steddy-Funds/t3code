import type { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { buildHomeListFilterMenuItems, homeListFilterEnvironments } from "./home-list-filter-menu";

function environment(
  environmentId: string,
  environmentLabel: string,
  isEnabled: boolean,
): WorkspaceEnvironment {
  return {
    environmentId: environmentId as EnvironmentId,
    environmentLabel,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled,
    connectionState: isEnabled ? "connected" : "available",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

it("offers only switched-on environments, sorted by label", () => {
  expect(
    homeListFilterEnvironments([
      environment("env-studio", "Studio", true),
      environment("env-laptop", "Laptop", false),
      environment("env-desk", "Desk", true),
    ]),
  ).toEqual([
    { environmentId: "env-desk", label: "Desk", connectionState: "connected" },
    { environmentId: "env-studio", label: "Studio", connectionState: "connected" },
  ]);
});

it("offers the list view choice only where the menu is asked for it", () => {
  const base = {
    environments: [],
    projects: [],
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    onEnvironmentChange: () => undefined,
    onProjectChange: () => undefined,
  };
  const resolve = ((message: string) => message) as never;
  expect(buildHomeListFilterMenuItems(base, resolve).map((item) => item.id)).toEqual([
    "environment",
  ]);

  const onCreatedViewChange = vi.fn();
  const items = buildHomeListFilterMenuItems(
    { ...base, createdView: true, onCreatedViewChange },
    resolve,
  );
  const view = items.find((item) => item.id === "view");
  const choices = view !== undefined && "items" in view ? view.items : [];
  expect(choices.map((item) => [item.id, "selected" in item ? item.selected : undefined])).toEqual([
    ["view:shelves", false],
    ["view:created", true],
  ]);
  const byStatus = choices[0];
  if (byStatus !== undefined && "onPress" in byStatus) byStatus.onPress?.();
  expect(onCreatedViewChange).toHaveBeenCalledWith(false);
});
