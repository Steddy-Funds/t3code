import {
  loadPauseResumeShown,
  loadPriorityControlsShown,
} from "@t3tools/client-runtime/state/loadPause";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveThreadPriority,
  type EnvironmentId,
  loadPauseCauseOf,
  type ThreadId,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useEffect } from "react";

import { retainBackgroundScope } from "../../lib/backgroundActivityReporter";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { loadPauseBannerItem } from "./LoadPauseBanner";

/**
 * Tells the server this thread is on screen, which exempts it from load pauses, and returns the
 * notice for one it is already in.
 */
export function useThreadLoadPause(input: {
  readonly environmentId: EnvironmentId;
  /** Null for a draft, which has nothing to pause. */
  readonly serverThreadId: ThreadId | null;
  readonly shell: EnvironmentThreadShell | null;
  readonly runs: ReadonlyArray<{ readonly status: string }> | undefined;
  readonly serverConfig: Parameters<typeof loadPauseResumeShown>[0];
  readonly timestampFormat: TimestampFormat;
}): { readonly banner: ComposerBannerStackItem | null; readonly offerNormal: boolean } {
  const { environmentId, serverThreadId, shell, serverConfig } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the server's focus lease while the thread is on screen
  useEffect(() => {
    if (serverThreadId === null) return;
    return retainBackgroundScope(environmentId, { type: "thread", threadId: serverThreadId });
  }, [environmentId, serverThreadId]);

  if (shell === null) return { banner: null, offerNormal: false };
  const pause = loadPauseCauseOf(shell);
  const offerNormal =
    loadPriorityControlsShown(serverConfig) && effectiveThreadPriority(shell.source) === "low";
  if (!loadPauseResumeShown(serverConfig, pause)) return { banner: null, offerNormal };
  return {
    banner: loadPauseBannerItem({
      environmentId,
      threadId: shell.id,
      pause,
      heldRuns: input.runs?.filter((run) => run.status === "queued").length ?? 0,
      offerNormal,
      timestampFormat: input.timestampFormat,
    }),
    offerNormal,
  };
}
