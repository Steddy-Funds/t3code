import { AudioModule, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";

type AudioSessionToken = {
  readonly kind: "playback" | "recording";
  readonly onCancel?: () => void;
  readonly onRelease?: () => void;
  released: boolean;
};

let owner: AudioSessionToken | null = null;
let pending = Promise.resolve();
const ownedListeners = new Set<() => void>();

/** Whether a player or recorder owns the session, so `playAmbientSound` would refuse. */
export function isAudioSessionOwned(): boolean {
  return owner !== null && !owner.released;
}

export function subscribeAudioSessionOwned(listener: () => void): () => void {
  ownedListeners.add(listener);
  return () => ownedListeners.delete(listener);
}

function notifyOwned(): void {
  for (const listener of ownedListeners) listener();
}

// Native session calls are async. Finish an old activation before releasing it
// or configuring its successor, so it cannot reactivate a released session.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
}

export function pauseAudioPlayer(player: { pause(deactivateSession?: boolean): void }): void {
  // Expo Audio otherwise deactivates iOS's shared session 100 ms after pause,
  // even when a video or recorder has already taken ownership.
  if (isAudioSessionOwned()) player.pause(false);
  else player.pause();
}

export function disposeAudioPlayer(player: {
  pause(deactivateSession?: boolean): void;
  release(): void;
}): void {
  void enqueue(async () => {
    try {
      pauseAudioPlayer(player);
    } finally {
      player.release();
    }
  }).catch(() => {});
}

export function acquireAudioSession(
  kind: AudioSessionToken["kind"],
  onCancel?: () => void,
  onRelease?: () => void,
) {
  const token: AudioSessionToken = { kind, onCancel, onRelease, released: false };
  if (owner?.kind === "recording" && !owner.released) return token;
  const previous = owner;
  // Publish before cancelling the old player, including callbacks already queued by Expo.
  AudioModule.setAudioSessionOwner?.(true);
  owner = token;
  notifyOwned();
  if (previous && !previous.released) previous.onCancel?.();
  return token;
}

export function isAudioSessionOwner(token: AudioSessionToken): boolean {
  return owner === token && !token.released;
}

export function activateAudioSession(
  token: AudioSessionToken,
  options: {
    readonly nativePlayback?: boolean;
    readonly allowBluetoothRecording?: boolean;
    readonly backgroundPlayback?: boolean;
    readonly backgroundRecording?: boolean;
    readonly mixWithOthers?: boolean;
  } = {},
): Promise<boolean> {
  return enqueue(async () => {
    if (!isAudioSessionOwner(token)) return false;
    // Video configures and activates its own native session, including moviePlayback on iOS.
    if (options.nativePlayback) return true;
    const allowBackgroundRecording =
      token.kind === "recording" && options.backgroundRecording === true;
    await setAudioModeAsync({
      allowsRecording: token.kind === "recording",
      allowsBackgroundRecording: allowBackgroundRecording,
      ...(token.kind === "recording" && options.allowBluetoothRecording === false
        ? { allowBluetoothRecording: false }
        : {}),
      interruptionMode: options.mixWithOthers ? "mixWithOthers" : "doNotMix",
      playsInSilentMode: true,
      shouldPlayInBackground: (options.backgroundPlayback ?? false) || allowBackgroundRecording,
    });
    if (!isAudioSessionOwner(token)) return false;
    await setIsAudioActiveAsync(true);
    return isAudioSessionOwner(token);
  });
}

export function releaseAudioSession(token: AudioSessionToken): Promise<void> {
  token.released = true;
  if (owner === token) notifyOwned();
  return enqueue(async () => {
    if (owner !== token) return;
    try {
      if (token.kind === "recording") {
        await setAudioModeAsync({
          allowsRecording: false,
          allowsBackgroundRecording: false,
        });
      }
    } finally {
      if (owner === token) {
        if (token.kind === "recording") await setIsAudioActiveAsync(false);
        // Expo pause releases the native session without disabling its global playback gate.
        // Repeat it after any pending activation, even if playback never started.
        token.onRelease?.();
        if (owner === token) {
          AudioModule.setAudioSessionOwner?.(false);
          owner = null;
        }
      }
    }
  });
}

/**
 * Starts a short sound that mixes with other apps' audio and follows the silent switch. False, and
 * nothing plays, while a player or recorder owns the session: iOS stops a recorder when the mode changes.
 */
export function playAmbientSound(player: { play(): void }): Promise<boolean> {
  return enqueue(async () => {
    if (isAudioSessionOwned()) return false;
    await setAudioModeAsync({
      allowsRecording: false,
      interruptionMode: "mixWithOthers",
      playsInSilentMode: false,
      shouldPlayInBackground: false,
    });
    if (isAudioSessionOwned()) return false;
    // Releasing a recorder turned playback off for the whole app.
    await setIsAudioActiveAsync(true);
    if (isAudioSessionOwned()) return false;
    player.play();
    return true;
  });
}

export function createAudioPlaybackSession(
  player: { play(): void; pause(deactivateSession?: boolean): void },
  nativePlayback = false,
  onRequestedChange?: (requested: boolean, reason?: "pause" | "focus-loss" | "stop") => void,
  backgroundPlayback = false,
  retainSessionOnPause = false,
) {
  let token: AudioSessionToken | null = null;
  const stopPlayer = () => {
    // useAudioPlayer/useVideoPlayer may have disposed the native ref during unmount.
    try {
      if (nativePlayback) player.pause();
      else pauseAudioPlayer(player);
    } catch {}
  };
  const pause = (reason: "pause" | "focus-loss" | "stop" = "pause") => {
    const previous = token;
    const retain = reason === "pause" && retainSessionOnPause;
    if (!retain) token = null;
    onRequestedChange?.(false, reason);
    stopPlayer();
    if (previous && !retain) void releaseAudioSession(previous).catch(() => {});
  };
  const acquire = () => {
    const next = acquireAudioSession("playback", () => pause("focus-loss"), stopPlayer);
    if (!isAudioSessionOwner(next)) {
      stopPlayer();
      return null;
    }
    token = next;
    onRequestedChange?.(true);
    return next;
  };
  return {
    pause: () => pause(),
    stop: () => pause("stop"),
    get requested() {
      return token !== null;
    },
    /** False when another owner refused playback; losing focus later pauses instead. */
    async play(prepare?: () => Promise<void>) {
      const current = token ?? acquire();
      if (!current) return false;
      try {
        await prepare?.();
        if (!(await activateAudioSession(current, { nativePlayback, backgroundPlayback })))
          return true;
        if (token !== current || !isAudioSessionOwner(current)) return true;
        player.play();
        return true;
      } catch (error) {
        if (token === current) pause("stop");
        throw error;
      }
    },
    // A stopped clock is also reported during buffering and seeks. Native
    // pause intent must call pause() separately from playingChange.
    playingChanged(playing: boolean) {
      if (playing && token === null) acquire();
    },
  };
}
