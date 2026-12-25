import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";

/** The card dims while its thread is busy; the title's weight follows the shared recede rule. */
export function shouldFadeThreadRow(input: {
  readonly status: ThreadListStatus;
  readonly selected: boolean;
}): boolean {
  return (
    !input.selected &&
    ["preparing", "working", "waiting", "paused", "checking"].includes(input.status)
  );
}
