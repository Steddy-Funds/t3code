import { type M, msg, useMessages } from "gt-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  loadPauseResumeShown,
  threadPriorityControlsShown,
  threadPriorityChoice,
} from "@t3tools/client-runtime/state/loadPause";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import {
  type ContextMenuItem,
  effectiveThreadPriority,
  isBackgroundedThread,
  loadPauseCauseOf,
  type PinTagSlug,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";

import {
  type ForkThreadMenuState,
  pinAsMenuItem,
  pinAsTag,
} from "../components/threadMenuForkEntries";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readPinTagMenuState } from "../state/pinTagCatalogs";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useClientSettings } from "./useSettings";
import { topOfPinnedRunOrderKeys, useThreadActions } from "./useThreadActions";
import { useThreadPromotion } from "./useThreadPromotion";

const threadRefOf = (thread: EnvironmentThreadShell) =>
  scopeThreadRef(thread.environmentId, thread.id);

/**
 * Our own thread menu entries: their state, and one runner for their actions. The sidebar row and
 * the thread header build their menus apart, so both take it from here.
 */
export function useForkThreadMenu() {
  const m = useMessages();
  const { pinThread, setThreadBackgrounded } = useThreadActions();
  const backgroundedShelfEnabled = useClientSettings((s) => s.sidebarBackgroundedShelfEnabled);
  const changePromotion = useThreadPromotion();
  const setPriority = useOrchestrationCommand(threadEnvironment.setPriority, {
    reportFailure: false,
  });
  const resumeLoadPause = useOrchestrationCommand(threadEnvironment.resumeLoadPause, {
    reportFailure: false,
  });

  /** Runs one of our actions; false when `action` is not ours. */
  const run = async (action: string, threadRef: ScopedThreadRef): Promise<boolean> => {
    const { environmentId, threadId } = threadRef;
    const pinTag = pinAsTag(action);
    if (pinTag !== null) {
      reportFailure(await pinThread(threadRef, { tag: pinTag }), msg("Failed to pin thread"), m);
      return true;
    }
    switch (action) {
      case "promote":
      case "demote":
        await changePromotion(threadRef, action);
        return true;
      case "background":
      case "unbackground":
        reportFailure(
          await setThreadBackgrounded(threadRef, action === "background"),
          action === "background"
            ? msg("Failed to background thread")
            : msg("Failed to foreground thread"),
          m,
        );
        return true;
      case "priority:high":
      case "priority:low":
      case "priority:normal":
      case "priority:default": {
        const priority = (
          {
            "priority:high": "high",
            "priority:low": "low",
            "priority:normal": "normal",
            "priority:default": "default",
          } as const
        )[action];
        reportFailure(
          await setPriority({ environmentId, input: { threadId, priority } }),
          msg("Failed to set priority"),
          m,
        );
        return true;
      }
      case "resume-load-pause":
        reportFailure(
          await resumeLoadPause({ environmentId, input: { threadId } }),
          msg("Failed to resume thread"),
          m,
        );
        return true;
      default:
        return false;
    }
  };

  return {
    stateOf: (
      thread: EnvironmentThreadShell,
      serverConfig: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
    ): ForkThreadMenuState => ({
      promotion: threadPromotionAction(
        thread,
        serverConfig?.environment.capabilities.threadPromotion,
        m,
      ),
      isBackgrounded: backgroundedShelfEnabled ? isBackgroundedThread(thread.source) : undefined,
      pinTags: readPinTagMenuState([thread]),
      priority: threadPriorityControlsShown(serverConfig)
        ? {
            choice: threadPriorityChoice(thread.source),
            effective: effectiveThreadPriority(thread.source),
            supportsHigh: serverConfig?.environment.capabilities.threadPriorityHigh === true,
          }
        : undefined,
      loadPaused: loadPauseResumeShown(serverConfig, loadPauseCauseOf(thread)),
    }),
    run,
    /** Pins every thread with the class, new pins on top in `listedKeys` order. */
    pinAllAs: (
      threads: ReadonlyArray<EnvironmentThreadShell>,
      tag: PinTagSlug,
      listedKeys: ReadonlyArray<string>,
    ) => {
      const position = (thread: EnvironmentThreadShell) =>
        listedKeys.indexOf(scopedThreadKey(threadRefOf(thread)));
      const inListOrder = threads.toSorted((left, right) => position(left) - position(right));
      const newlyPinned = inListOrder.filter((thread) => thread.pinnedAt == null);
      const orderKeys = topOfPinnedRunOrderKeys(newlyPinned.length);
      for (const thread of inListOrder) {
        const orderKey = orderKeys[newlyPinned.indexOf(thread)];
        void pinThread(threadRefOf(thread), {
          tag,
          ...(orderKey === undefined ? {} : { orderKey }),
        }).then((result) => reportFailure(result, msg("Failed to pin thread"), m));
      }
    },
  };
}

/** "Pin as" for a selection; empty where the threads' nodes share no pin classes. */
export function bulkPinAsItems(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  label: string,
  disabled: boolean,
): ReadonlyArray<ContextMenuItem<string>> {
  const pinTags = readPinTagMenuState(threads);
  if (!pinTags) return [];
  const item = pinAsMenuItem(pinTags, label);
  return [
    { ...item, disabled, children: (item.children ?? []).map((child) => ({ ...child, disabled })) },
  ];
}

function reportFailure(result: AtomCommandResult<unknown, unknown>, title: string, m: M) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(title),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    }),
  );
}
