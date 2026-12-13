import type { EnvironmentId, PinTagSoundId, ThreadId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";
import alarmUrl from "./assets/pin-sound-alarm.mp3";
import bellUrl from "./assets/pin-sound-bell.mp3";
import chimeUrl from "./assets/pin-sound-chime.mp3";
import knockUrl from "./assets/pin-sound-knock.mp3";

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string | Msg>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

/** While the user is looking at this window, alerts go in-app instead of to the OS. */
export function isAppInForeground(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/** A silent OS notification while the app is in the background; a click brings the app forward. */
export function showBackgroundNotification(options: {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly requireInteraction?: boolean;
  readonly onClick?: () => void;
}): Notification | null {
  if (
    isAppInForeground() ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  ) {
    return null;
  }
  try {
    const notification = new Notification(options.title, {
      body: options.body,
      tag: options.tag,
      silent: true,
      requireInteraction: options.requireInteraction ?? false,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      options.onClick?.();
    });
    return notification;
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
    return null;
  }
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
const preloaded = new Set<string>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

export function loadAudioBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/**
 * Called from a gesture so browsers allow later background playback. Fetches and decodes `urls`
 * during interaction so the first sound is ready when it is needed.
 */
export function unlockAudio(urls: ReadonlyArray<string>) {
  // Firefox's dom.webaudio.enabled=false removes AudioContext.
  if (typeof AudioContext === "undefined") return;
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
  // Once per sound: a failed preload is retried when the sound plays, not on every keypress.
  for (const url of urls) {
    if (preloaded.has(url)) continue;
    preloaded.add(url);
    void loadAudioBuffer(audioContext, url).catch(() => undefined);
  }
}

/** The shared context once a gesture unlocked it, or null while playback is not allowed. */
export function runningAudioContext(): AudioContext | null {
  return audioContext?.state === "running" ? audioContext : null;
}

/** The built-in completion and input sounds, or one of the pin tag sounds bundled beside them. */
export type NotificationSoundId = "completion" | "input" | PinTagSoundId;

const SOUND_URLS = {
  completion: completionUrl,
  input: inputUrl,
  chime: chimeUrl,
  bell: bellUrl,
  alarm: alarmUrl,
  knock: knockUrl,
} satisfies Record<NotificationSoundId, string>;

export function unlockNotificationAudio() {
  unlockAudio(Object.values(SOUND_URLS));
}

/** Resolves true only when the sound actually started. */
export async function playNotificationSound(
  sound: NotificationSoundId,
  shouldPlay: () => boolean,
): Promise<boolean> {
  const context = runningAudioContext();
  if (!context) return false;
  const url = SOUND_URLS[sound];
  try {
    const decoded = await loadAudioBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return false;
    // Coalesce same-sound bursts after decode to avoid clipping; each sound keeps its own slot.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return false;
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    playingUntil.set(url, context.currentTime + decoded.duration);
    return true;
  } catch {
    // A failed load is retried on the next alert.
    return false;
  }
}
