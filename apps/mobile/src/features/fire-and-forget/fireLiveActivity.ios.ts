import {
  addUserInteractionListener,
  after,
  type LiveActivity,
  type LiveActivityDismissalPolicy,
} from "expo-widgets";

import FireVoiceActivity, { type FireVoiceActivityProps } from "../../widgets/FireVoiceActivity";
import type { FireLiveActivityAction } from "./fireLiveActivity";

export type { FireLiveActivityAction };

const DEFAULT_DISMISS_AFTER_SECONDS = 4;
const MAX_DISMISS_AFTER_SECONDS = 4 * 60 * 60;

const endingActivityIds = new Set<string>();

function buildDismissalPolicy(dismissAfterSeconds: number): LiveActivityDismissalPolicy {
  if (!Number.isFinite(dismissAfterSeconds) || dismissAfterSeconds <= 0) {
    return "immediate";
  }
  const clampedSeconds = Math.min(dismissAfterSeconds, MAX_DISMISS_AFTER_SECONDS);
  return after(new Date(Date.now() + clampedSeconds * 1000));
}

function safeActivityId(activity: LiveActivity<FireVoiceActivityProps>): string | null {
  try {
    return activity.getId();
  } catch {
    return null;
  }
}

function activeInstances(): ReadonlyArray<LiveActivity<FireVoiceActivityProps>> {
  return FireVoiceActivity.getInstances().filter((instance) => {
    const id = safeActivityId(instance);
    return id === null || !endingActivityIds.has(id);
  });
}

function endActivity(
  activity: LiveActivity<FireVoiceActivityProps>,
  policy: LiveActivityDismissalPolicy,
  props?: FireVoiceActivityProps,
): void {
  const id = safeActivityId(activity);
  if (id !== null) {
    endingActivityIds.add(id);
  }
  const finalize = () => {
    if (id !== null) {
      endingActivityIds.delete(id);
    }
  };
  try {
    const ending = props === undefined ? activity.end(policy) : activity.end(policy, props);
    const settled =
      props === undefined
        ? ending.catch(() => {})
        : ending.catch(() => {
            try {
              return activity.end("immediate").catch(() => {});
            } catch {
              return undefined;
            }
          });
    void settled.finally(finalize);
  } catch {
    if (props !== undefined) {
      try {
        void activity
          .end("immediate")
          .catch(() => {})
          .finally(finalize);
        return;
      } catch {}
    }
    finalize();
  }
}

export function startOrUpdateFireLiveActivity(props: FireVoiceActivityProps): void {
  try {
    const instances = activeInstances();
    const active = instances[0];
    if (active) {
      for (const extra of instances.slice(1)) {
        endActivity(extra, "immediate");
      }
      void active.update(props).catch(() => {});
      return;
    }
    FireVoiceActivity.start(props);
  } catch {}
}

export function finishFireLiveActivity(
  props: FireVoiceActivityProps,
  dismissAfterSeconds = DEFAULT_DISMISS_AFTER_SECONDS,
): void {
  try {
    const instances = activeInstances();
    const active = instances[0];
    if (!active) {
      return;
    }
    for (const extra of instances.slice(1)) {
      endActivity(extra, "immediate");
    }
    const policy = buildDismissalPolicy(dismissAfterSeconds);
    endActivity(active, policy, props);
  } catch {}
}

export function dismissFireLiveActivity(): void {
  try {
    for (const instance of activeInstances()) {
      endActivity(instance, "immediate");
    }
    FireVoiceActivity.dismissEnded();
  } catch {}
}

export function addFireLiveActivityInteractionListener(
  listener: (action: FireLiveActivityAction) => void,
): () => void {
  try {
    const subscription = addUserInteractionListener((event) => {
      if (event.source !== "FireVoiceActivity") return;
      if (event.target === "send" || event.target === "cancel") {
        listener(event.target);
      }
    });
    return () => {
      try {
        subscription.remove();
      } catch {}
    };
  } catch {
    return () => {};
  }
}
