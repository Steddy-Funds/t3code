import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

export function useNowMinute(): string {
  return useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot);
}

/** Epoch ms floored to the minute. The tick is UTC but names no zone, so parsed bare it reads as local. */
export const useNowMinuteMs = (): number => Date.parse(`${useNowMinute()}:00Z`);
