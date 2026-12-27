import { useSyncExternalStore } from "react";
import { createFireEntries } from "./store";

export type { FireEntry, FireEntryPicture } from "./database";
export { resolveFireEnvironmentId } from "./client";
export { isLocallyFiredThread } from "./origin";

export const fireEntries = createFireEntries();

export function useFireEntries() {
  return useSyncExternalStore(fireEntries.subscribe, fireEntries.all, fireEntries.all);
}
