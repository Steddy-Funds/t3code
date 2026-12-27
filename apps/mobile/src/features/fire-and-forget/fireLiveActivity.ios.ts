import { after, type LiveActivityDismissalPolicy } from "expo-widgets";

import FireVoiceActivity, { type FireVoiceActivityProps } from "../../widgets/FireVoiceActivity";

const DEFAULT_DISMISS_AFTER_SECONDS = 4;
const MAX_DISMISS_AFTER_SECONDS = 4 * 60 * 60;

function buildDismissalPolicy(dismissAfterSeconds: number): LiveActivityDismissalPolicy {
  if (!Number.isFinite(dismissAfterSeconds) || dismissAfterSeconds <= 0) {
    return "immediate";
  }
  const clampedSeconds = Math.min(dismissAfterSeconds, MAX_DISMISS_AFTER_SECONDS);
  return after(new Date(Date.now() + clampedSeconds * 1000));
}

export function startOrUpdateFireLiveActivity(props: FireVoiceActivityProps): void {
  try {
    const instances = FireVoiceActivity.getInstances();
    const active = instances[0];
    if (active) {
      for (const extra of instances.slice(1)) {
        void extra.end("immediate").catch(() => {});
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
    const instances = FireVoiceActivity.getInstances();
    const active = instances[0];
    if (!active) {
      return;
    }
    for (const extra of instances.slice(1)) {
      void extra.end("immediate").catch(() => {});
    }
    const policy = buildDismissalPolicy(dismissAfterSeconds);
    void active.end(policy, props).catch(() => {});
  } catch {}
}

export function dismissFireLiveActivity(): void {
  try {
    for (const instance of FireVoiceActivity.getInstances()) {
      void instance.end("immediate").catch(() => {});
    }
    FireVoiceActivity.dismissEnded();
  } catch {}
}
