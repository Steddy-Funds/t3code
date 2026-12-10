import { createContext } from "react";
import type { ThreadDocFenceEntry } from "@t3tools/shared/docDiff";

export interface MobileThreadDocContextValue {
  readonly entries: ReadonlyArray<ThreadDocFenceEntry>;
}

export const MobileThreadDocContext = createContext<MobileThreadDocContextValue | null>(null);
export const MobileCurrentMessageIdContext = createContext<string | null>(null);
