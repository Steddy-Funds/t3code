import type { FireVoiceActivityProps } from "../../widgets/FireVoiceActivity";

export type FireLiveActivityAction = "send" | "cancel";

export function startOrUpdateFireLiveActivity(_props: FireVoiceActivityProps): void {}

export function finishFireLiveActivity(
  _props: FireVoiceActivityProps,
  _dismissAfterSeconds?: number,
): void {}

export function dismissFireLiveActivity(): void {}

export function claimFireRecordingLiveActivity(): () => void {
  return () => {};
}

export function addFireLiveActivityInteractionListener(
  _listener: (action: FireLiveActivityAction) => void,
): () => void {
  return () => {};
}
