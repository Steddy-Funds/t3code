/** What the Fire and Forget App Shortcut (Action Button / Siri) leaves; see T3AppShortcuts.swift. */
export const FIRE_VOICE_LAUNCH_HREF = "/fire-voice";

/**
 * Where an App Shortcut's request goes. Only the shapes the app's own intents write are accepted, so
 * a stale or malformed entry never triggers an action.
 */
export function launchInboxDestination(raw: string | null): { readonly kind: "fire-voice" } | null {
  if (raw === FIRE_VOICE_LAUNCH_HREF) return { kind: "fire-voice" };
  return null;
}
