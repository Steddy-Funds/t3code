/** What the Voice Note App Shortcut (Action Button / Siri) leaves; see T3AppShortcuts.swift. */
export const FIRE_VOICE_LAUNCH_HREF = "/fire-voice";

/**
 * Where an App Shortcut's request goes. Only the shapes the app's own intents write are accepted, so
 * a stale or malformed entry never navigates.
 */
export function launchInboxDestination(
  raw: string | null,
): { readonly kind: "fire-voice" } | { readonly kind: "navigate"; readonly href: string } | null {
  if (raw === null) return null;
  if (raw === FIRE_VOICE_LAUNCH_HREF) return { kind: "fire-voice" };
  if (!raw.startsWith("/new?")) return null;
  const params = new URLSearchParams(raw.slice("/new?".length));
  const prompt = params.get("prompt");
  if (prompt === null || prompt.trim() === "") return null;
  if ([...params.keys()].some((key) => key !== "prompt")) return null;
  return { kind: "navigate", href: `/new?${new URLSearchParams({ prompt }).toString()}` };
}
