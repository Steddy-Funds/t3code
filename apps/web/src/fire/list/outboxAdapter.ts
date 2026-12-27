import { openFireBox } from "../box";
import {
  fireEntries,
  isLocallyFiredThread,
  useFireEntries,
  type FireEntry,
  type FireEntryPicture,
} from "../outbox";

export { fireEntries, isLocallyFiredThread, useFireEntries, type FireEntry, type FireEntryPicture };

export function editWaitingEntry(entryId: string) {
  openFireBox({ entryId });
}
