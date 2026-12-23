import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts";

export const OS_LABELS: Record<ExecutionEnvironmentPlatformOs, string | null> = {
  darwin: "macOS",
  linux: "Linux",
  windows: "Windows",
  unknown: null,
};
