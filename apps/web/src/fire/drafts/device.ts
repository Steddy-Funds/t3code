import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";

export const FIRE_DEVICE_STORAGE_KEY = "t3:fire:device-name";

function fallbackDeviceName(): string {
  if (typeof navigator !== "undefined") {
    const platform = navigator.platform || "";
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stable device identifier sent in fire.remind
    if (/mac/i.test(platform)) return "Mac";
    if (/win/i.test(platform)) return "Windows";
    if (/linux/i.test(platform)) return "Linux";
  }
  // oxlint-disable-next-line t3code/no-untranslated-copy -- stable device identifier sent in fire.remind
  return "This device";
}

function readStoredDeviceName(): string | null {
  try {
    const value =
      typeof localStorage !== "undefined" ? localStorage.getItem(FIRE_DEVICE_STORAGE_KEY) : null;
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function writeStoredDeviceName(name: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(FIRE_DEVICE_STORAGE_KEY, name);
    }
  } catch {
    return;
  }
}

export function resolveFireDeviceName(): string {
  const stored = readStoredDeviceName();
  if (stored) return stored;
  const localId = appAtomRegistry.get(localEnvironmentIdAtom);
  const localLabel = localId
    ? appAtomRegistry
        .get(environmentPresentations.presentationsAtom)
        .get(localId)
        ?.entry.target.label.trim()
    : undefined;
  const base = localLabel || fallbackDeviceName();
  const suffix = randomUUID().slice(0, 4);
  const unique = `${base} (${suffix})`;
  writeStoredDeviceName(unique);
  return unique;
}
