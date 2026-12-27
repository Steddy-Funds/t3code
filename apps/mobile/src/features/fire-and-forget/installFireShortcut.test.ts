import { describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_FIRE_SHORTCUT_FILENAME } from "./fireShortcutUrl";
import { installFireShortcut, type CachedShortcutFile } from "./installFireShortcut";

const HOSTED_SHORTCUT_URL =
  "https://steddy-compute.tail43a582.ts.net:8444/shortcuts/akivabot-fire-and-forget.shortcut";

function createFakeCacheFile(options?: {
  initialExists?: boolean;
  readonly onDownload?: (
    url: string,
    state: { exists: boolean },
  ) => Promise<{ readonly uri: string }>;
  readonly onDelete?: () => void;
}) {
  const events: string[] = [];
  const state = { exists: options?.initialExists ?? false };
  const uri = `file:///sandbox/Cache/${DEFAULT_FIRE_SHORTCUT_FILENAME}`;
  const file: CachedShortcutFile = {
    get uri() {
      return uri;
    },
    get exists() {
      return state.exists;
    },
    delete() {
      events.push("delete");
      state.exists = false;
      options?.onDelete?.();
    },
    async download(url) {
      events.push(`download:${url}`);
      if (options?.onDownload) {
        return options.onDownload(url, state);
      }
      state.exists = true;
      return { uri };
    },
  };
  return { file, uri, events, state };
}

describe("installFireShortcut", () => {
  it("opens iCloud shortcut links directly without downloading or sharing", async () => {
    const openUrl = vi.fn(async () => undefined);
    const createCacheFile = vi.fn();
    const loadSharing = vi.fn();

    await installFireShortcut("https://www.icloud.com/shortcuts/abc123", {
      deps: { openUrl, createCacheFile, loadSharing },
    });

    expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://www.icloud.com/shortcuts/abc123");
    expect(createCacheFile).not.toHaveBeenCalled();
    expect(loadSharing).not.toHaveBeenCalled();
  });

  it("downloads a hosted shortcut and opens the share sheet with com.apple.shortcut", async () => {
    const cache = createFakeCacheFile();
    const openUrl = vi.fn(async () => undefined);
    const createCacheFile = vi.fn(async () => cache.file);
    const shareAsync = vi.fn(async () => undefined);
    const loadSharing = vi.fn(async () => ({
      isAvailableAsync: async () => true,
      shareAsync,
    }));

    await installFireShortcut(HOSTED_SHORTCUT_URL, {
      dialogTitle: "Add Fire & Forget Shortcut",
      deps: { openUrl, createCacheFile, loadSharing },
    });

    expect(createCacheFile).toHaveBeenCalledExactlyOnceWith(DEFAULT_FIRE_SHORTCUT_FILENAME);
    expect(cache.events).toEqual([`download:${HOSTED_SHORTCUT_URL}`]);
    expect(shareAsync).toHaveBeenCalledExactlyOnceWith(cache.uri, {
      UTI: "com.apple.shortcut",
      dialogTitle: "Add Fire & Forget Shortcut",
    });
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("deletes any previous cached copy before downloading so repeat taps succeed", async () => {
    const cache = createFakeCacheFile({ initialExists: true });
    const shareAsync = vi.fn(async () => undefined);

    await installFireShortcut(HOSTED_SHORTCUT_URL, {
      dialogTitle: "Add Fire & Forget Shortcut",
      deps: {
        openUrl: vi.fn(async () => undefined),
        createCacheFile: async () => cache.file,
        loadSharing: async () => ({
          isAvailableAsync: async () => true,
          shareAsync,
        }),
      },
    });

    expect(cache.events).toEqual(["delete", `download:${HOSTED_SHORTCUT_URL}`]);
    expect(shareAsync).toHaveBeenCalledTimes(1);
  });

  it("falls back to Linking.openURL when sharing is unavailable", async () => {
    const cache = createFakeCacheFile();
    const openUrl = vi.fn(async () => undefined);
    const shareAsync = vi.fn(async () => undefined);

    await installFireShortcut(HOSTED_SHORTCUT_URL, {
      deps: {
        openUrl,
        createCacheFile: async () => cache.file,
        loadSharing: async () => ({
          isAvailableAsync: async () => false,
          shareAsync,
        }),
      },
    });

    expect(openUrl).toHaveBeenCalledExactlyOnceWith(HOSTED_SHORTCUT_URL);
    expect(shareAsync).not.toHaveBeenCalled();
  });

  it("cleans up a partial cache file and rethrows the original error when download fails", async () => {
    const cache = createFakeCacheFile({
      onDownload: async (_url, state) => {
        state.exists = true;
        throw new Error("HTTP 503");
      },
      onDelete: () => {
        throw new Error("unlink failed");
      },
    });
    const loadSharing = vi.fn();

    await expect(
      installFireShortcut(HOSTED_SHORTCUT_URL, {
        deps: {
          openUrl: vi.fn(async () => undefined),
          createCacheFile: async () => cache.file,
          loadSharing,
        },
      }),
    ).rejects.toThrow("HTTP 503");

    expect(cache.events).toEqual([`download:${HOSTED_SHORTCUT_URL}`, "delete"]);
    expect(loadSharing).not.toHaveBeenCalled();
  });

  it("coalesces concurrent installs into a single download and share sheet, then allows a subsequent run", async () => {
    const firstDownload = Promise.withResolvers<{ readonly uri: string }>();
    let downloadCount = 0;
    const cache = createFakeCacheFile({
      onDownload: async (_url, state) => {
        downloadCount += 1;
        if (downloadCount === 1) {
          const result = await firstDownload.promise;
          state.exists = true;
          return result;
        }
        state.exists = true;
        return { uri: cache.uri };
      },
    });
    const createCacheFile = vi.fn(async () => cache.file);
    const shareAsync = vi.fn(async () => undefined);
    const deps = {
      openUrl: vi.fn(async () => undefined),
      createCacheFile,
      loadSharing: async () => ({
        isAvailableAsync: async () => true,
        shareAsync,
      }),
    };

    const first = installFireShortcut(HOSTED_SHORTCUT_URL, {
      dialogTitle: "Add Fire & Forget Shortcut",
      deps,
    });
    const second = installFireShortcut(HOSTED_SHORTCUT_URL, {
      dialogTitle: "Add Fire & Forget Shortcut",
      deps,
    });

    expect(second).toBe(first);
    firstDownload.resolve({ uri: cache.uri });
    await Promise.all([first, second]);

    expect(createCacheFile).toHaveBeenCalledTimes(1);
    expect(downloadCount).toBe(1);
    expect(shareAsync).toHaveBeenCalledTimes(1);

    await installFireShortcut(HOSTED_SHORTCUT_URL, {
      dialogTitle: "Add Fire & Forget Shortcut",
      deps,
    });
    expect(createCacheFile).toHaveBeenCalledTimes(2);
    expect(downloadCount).toBe(2);
    expect(shareAsync).toHaveBeenCalledTimes(2);
  });
});
