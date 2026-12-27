import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export type IosApsEnvironment = "sandbox" | "production";

interface NativeControlsApsModule {
  readonly provisionedApsEnvironment?: string | null;
}

export function resolveIosMailApsEnvironment(): IosApsEnvironment | null {
  if (Platform.OS !== "ios") return null;
  const native = requireOptionalNativeModule<NativeControlsApsModule>("T3NativeControls");
  const provisioned = native?.provisionedApsEnvironment;
  if (provisioned === "sandbox" || provisioned === "production") return provisioned;
  if (provisioned === "none") return null;
  const configured = (
    Constants.expoConfig?.extra as { readonly iosApsEnvironment?: unknown } | undefined
  )?.iosApsEnvironment;
  return configured === "sandbox" || configured === "production" ? configured : null;
}
