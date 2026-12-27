import { getMessages, msg } from "gt-react-native";

import { DEFAULT_FIRE_SHORTCUT_FILENAME, isDirectShortcutLink } from "./fireShortcutUrl";

const APPLE_SHORTCUT_UTI = "com.apple.shortcut";

export interface CachedShortcutFile {
  readonly uri: string;
  readonly exists: boolean;
  delete(): void;
  download(url: string): Promise<{ readonly uri: string }>;
}

export interface FireShortcutSharing {
  readonly isAvailableAsync: () => Promise<boolean>;
  readonly shareAsync: (
    url: string,
    options?: { readonly UTI?: string; readonly dialogTitle?: string },
  ) => Promise<void>;
}

export interface InstallFireShortcutDeps {
  readonly openUrl: (url: string) => Promise<unknown>;
  readonly createCacheFile: (filename: string) => Promise<CachedShortcutFile>;
  readonly loadSharing: () => Promise<FireShortcutSharing>;
  readonly resolveDefaultDialogTitle: () => Promise<string>;
}

const defaultDeps: InstallFireShortcutDeps = {
  openUrl: async (url) => {
    const { Linking } = await import("react-native");
    await Linking.openURL(url);
  },
  createCacheFile: async (filename) => {
    const { File, Paths } = await import("expo-file-system");
    const destination = new File(Paths.cache, filename);
    return {
      get uri() {
        return destination.uri;
      },
      get exists() {
        return destination.exists;
      },
      delete: () => destination.delete(),
      download: (url) => File.downloadFileAsync(url, destination),
    };
  },
  loadSharing: () => import("expo-sharing"),
  resolveDefaultDialogTitle: async () => (await getMessages())(msg("Add Fire & Forget Shortcut")),
};

export interface InstallFireShortcutOptions {
  readonly dialogTitle?: string;
  readonly deps?: Partial<InstallFireShortcutDeps>;
}

let inFlightInstall: Promise<void> | null = null;
const installListeners = new Set<() => void>();

function notifyInstallListeners(): void {
  for (const listener of installListeners) {
    listener();
  }
}

export function subscribeFireShortcutInstall(listener: () => void): () => void {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

export function isFireShortcutInstalling(): boolean {
  return inFlightInstall !== null;
}

async function runInstallFireShortcut(
  url: string,
  options?: InstallFireShortcutOptions,
): Promise<void> {
  const deps: InstallFireShortcutDeps = { ...defaultDeps, ...options?.deps };

  if (isDirectShortcutLink(url)) {
    await deps.openUrl(url);
    return;
  }

  const destination = await deps.createCacheFile(DEFAULT_FIRE_SHORTCUT_FILENAME);

  let downloadedUri: string;
  try {
    if (destination.exists) {
      destination.delete();
    }
    const downloaded = await destination.download(url);
    downloadedUri = downloaded.uri;
  } catch (error) {
    try {
      if (destination.exists) {
        destination.delete();
      }
    } catch {
      // Preserve the original download failure if temp-file cleanup also throws.
    }
    throw error;
  }

  const Sharing = await deps.loadSharing();
  if (!(await Sharing.isAvailableAsync())) {
    await deps.openUrl(url);
    return;
  }

  const dialogTitle = options?.dialogTitle ?? (await deps.resolveDefaultDialogTitle());
  await Sharing.shareAsync(downloadedUri, {
    UTI: APPLE_SHORTCUT_UTI,
    dialogTitle,
  });
}

export function installFireShortcut(
  url: string,
  options?: InstallFireShortcutOptions,
): Promise<void> {
  if (inFlightInstall !== null) {
    return inFlightInstall;
  }

  const run = runInstallFireShortcut(url, options).finally(() => {
    if (inFlightInstall === run) {
      inFlightInstall = null;
      notifyInstallListeners();
    }
  });
  inFlightInstall = run;
  notifyInstallListeners();
  return run;
}
