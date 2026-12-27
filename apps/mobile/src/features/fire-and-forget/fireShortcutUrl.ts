export const DEFAULT_FIRE_SHORTCUT_FILENAME = "akivabot-fire-and-forget.shortcut";

const OTA_MANIFEST_SUFFIX = "/ota/manifest";

function parseHttpsUrl(value: unknown): { readonly href: string; readonly url: URL } | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed) || !/^https:\/\/[^/\s]/i.test(trimmed)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  return { href: trimmed, url };
}

export function resolveFireShortcutUrl(
  expoConfig:
    | {
        readonly extra?: Record<string, unknown> | null;
        readonly updates?: { readonly url?: string | null } | null;
      }
    | null
    | undefined,
): string | null {
  const configured = parseHttpsUrl(expoConfig?.extra?.fireShortcutUrl);
  if (configured) {
    return configured.href;
  }

  const updates = parseHttpsUrl(expoConfig?.updates?.url);
  if (
    !updates ||
    updates.url.hostname === "u.expo.dev" ||
    !updates.url.pathname.endsWith(OTA_MANIFEST_SUFFIX)
  ) {
    return null;
  }

  const prefix = updates.url.pathname.slice(0, -OTA_MANIFEST_SUFFIX.length).replace(/\/+$/, "");
  return `${updates.url.origin}${prefix}/shortcuts/${DEFAULT_FIRE_SHORTCUT_FILENAME}`;
}

export function isDirectShortcutLink(url: string): boolean {
  const parsed = parseHttpsUrl(url);
  if (!parsed) return false;
  return (
    (parsed.url.hostname === "www.icloud.com" || parsed.url.hostname === "icloud.com") &&
    parsed.url.pathname.startsWith("/shortcuts/")
  );
}
