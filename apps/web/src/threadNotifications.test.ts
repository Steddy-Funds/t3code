import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads all six bundled sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(6);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(6);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(6);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
  const SOUND_FILES = {
    completion: "notification-completion",
    input: "notification-input",
    chime: "pin-sound-chime",
    bell: "pin-sound-bell",
    alarm: "pin-sound-alarm",
    knock: "pin-sound-knock",
  } as const;

  it("preloads a distinct URL for each of the six sounds", async () => {
    await loadUnlocked();
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(new Set(urls).size).toBe(6);
  });

  it.each(Object.entries(SOUND_FILES))(
    "plays the %s sound from its own URL and resolves true",
    async (sound, file) => {
      const { playNotificationSound } = await loadUnlocked();
      const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
      expect(urls.filter((url) => url.includes(file))).toHaveLength(1);
      vi.mocked(fetch).mockClear();

      expect(await playNotificationSound(sound as keyof typeof SOUND_FILES, () => true)).toBe(true);

      expect(audio.started).toBe(1);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("fetches a sound's own URL when it was never preloaded", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("first preload fails"));
    const { loadAudioBuffer, playNotificationSound } = await loadUnlocked();
    const preloadUrls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    // The first preload (completion) failed: the cache drops it before its promise rejects, and
    // playing it again fetches the same URL once more.
    await loadAudioBuffer(new AudioContext(), preloadUrls[0]!).catch(() => undefined);
    vi.mocked(fetch).mockClear();
    expect(await playNotificationSound("completion", () => true)).toBe(true);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([preloadUrls[0]]);
  });

  it("resolves true when the sound starts", async () => {
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("chime", () => true)).toBe(true);
  });

  it("resolves false when audio was never unlocked", async () => {
    const { playNotificationSound } = await import("./threadNotifications");
    expect(await playNotificationSound("chime", () => true)).toBe(false);
    expect(audio.started).toBe(0);
  });

  it("resolves false when the audio context is not running", async () => {
    vi.stubGlobal(
      "AudioContext",
      class extends FakeAudioContext {
        override state = "suspended";
      },
    );
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("chime", () => true)).toBe(false);
    expect(audio.started).toBe(0);
  });

  it("resolves false when shouldPlay turns false after decode", async () => {
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("bell", () => false)).toBe(false);
    expect(audio.started).toBe(0);
  });

  it("resolves false while the same sound is still playing and true once it ends", async () => {
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("alarm", () => true)).toBe(true);
    expect(await playNotificationSound("alarm", () => true)).toBe(false);
    expect(audio.started).toBe(1);

    audio.currentTime = SOUND_SECONDS;
    expect(await playNotificationSound("alarm", () => true)).toBe(true);
    expect(audio.started).toBe(2);
  });

  it("does not coalesce two different sounds with each other", async () => {
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("chime", () => true)).toBe(true);
    expect(await playNotificationSound("bell", () => true)).toBe(true);
    expect(await playNotificationSound("knock", () => true)).toBe(true);
    expect(audio.started).toBe(3);
  });

  it("coalesces the same pin sound played twice at once into one start", async () => {
    const { playNotificationSound } = await loadUnlocked();
    const results = await Promise.all([
      playNotificationSound("knock", () => true),
      playNotificationSound("knock", () => true),
    ]);
    expect(results.toSorted()).toEqual([false, true]);
    expect(audio.started).toBe(1);
  });

  it("resolves false when the sound fails to load, and plays it on the next alert", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { playNotificationSound } = await loadUnlocked();
    expect(await playNotificationSound("bell", () => true)).toBe(false);
    expect(audio.started).toBe(0);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    expect(await playNotificationSound("bell", () => true)).toBe(true);
    expect(audio.started).toBe(1);
  });
});
