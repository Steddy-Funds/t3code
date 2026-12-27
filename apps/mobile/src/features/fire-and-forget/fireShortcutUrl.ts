export const DEFAULT_FIRE_SHORTCUT_FILENAME = "akivabot-fire-and-forget.shortcut";

const OTA_MANIFEST_SUFFIX = "/ota/manifest";
const ICLOUD_SHORTCUT_PATH_PATTERN = /^\/shortcuts\/([^/]+)\/?$/;

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function isIcloudHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return host === "icloud.com" || host.endsWith(".icloud.com");
}

function hasValidIcloudShortcutPath(pathname: string): boolean {
  const match = ICLOUD_SHORTCUT_PATH_PATTERN.exec(pathname);
  if (!match) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]!);
  } catch {
    return false;
  }
  const trimmed = decoded.trim();
  return trimmed.length > 0 && trimmed !== "." && trimmed !== "..";
}

function isValidDirectIcloudShortcutUrl(url: URL): boolean {
  const host = normalizeHostname(url.hostname);
  return (
    (host === "www.icloud.com" || host === "icloud.com") && hasValidIcloudShortcutPath(url.pathname)
  );
}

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
  if (
    configured &&
    (!isIcloudHost(configured.url.hostname) || isValidDirectIcloudShortcutUrl(configured.url))
  ) {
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
  return isValidDirectIcloudShortcutUrl(parsed.url);
}
