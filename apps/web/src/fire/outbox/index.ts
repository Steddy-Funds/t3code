import { useSyncExternalStore } from "react";
import { fireEntries } from "./store";

export type { FireEntry, FireEntryPicture } from "./database";
export { resolveFireEnvironmentId } from "./client";
export { isLocallyFiredThread } from "./origin";
export { fireEntries };

export function useFireEntries() {
  return useSyncExternalStore(fireEntries.subscribe, fireEntries.all, fireEntries.all);
}
