import { requireNativeModule } from "expo";
import { Platform } from "react-native";

import { shownFormattingLocale } from "./formattingLocale";

export function systemUses24HourClock() {
  if (Platform.OS !== "android") return undefined;
  return requireNativeModule<{ is24HourFormat(): boolean }>("T3NativeControls").is24HourFormat();
}

export function shownTimeFormat() {
  const uses24Hours = systemUses24HourClock();
  return {
    locale: shownFormattingLocale(),
    hour12: uses24Hours === undefined ? undefined : !uses24Hours,
  };
}
