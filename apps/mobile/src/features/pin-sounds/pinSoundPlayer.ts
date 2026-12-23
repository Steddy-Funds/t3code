import type { NotificationSoundId } from "@t3tools/client-runtime/state/thread-notifications";
import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { AppState } from "react-native";

import { disposeAudioPlayer, playAmbientSound } from "../../lib/audioSession";

// The web app's own files: Metro bundles them from there, so every client plays the same sounds.
const SOURCES: Readonly<Record<NotificationSoundId, () => number>> = {
  completion: () => require("../../../../web/src/assets/notification-completion.mp3"),
  input: () => require("../../../../web/src/assets/notification-input.mp3"),
  chime: () => require("../../../../web/src/assets/pin-sound-chime.mp3"),
  bell: () => require("../../../../web/src/assets/pin-sound-bell.mp3"),
  alarm: () => require("../../../../web/src/assets/pin-sound-alarm.mp3"),
  knock: () => require("../../../../web/src/assets/pin-sound-knock.mp3"),
};

const playing = new Map<NotificationSoundId, AudioPlayer>();
let watchesAppState = false;

function stop(id: NotificationSoundId): void {
  const player = playing.get(id);
  if (player === undefined) return;
  playing.delete(id);
  disposeAudioPlayer(player);
}

export function stopPinSounds(): void {
  for (const id of playing.keys()) stop(id);
}

/** Resolves true once the sound has started. Nothing plays unless the app is still in front. */
export async function playPinSound(
  id: NotificationSoundId,
  mayPlay: () => boolean = () => true,
): Promise<boolean> {
  if (!watchesAppState) {
    watchesAppState = true;
    // iOS starts an interrupted player again on return, which would ring for something old.
    AppState.addEventListener("change", (state) => {
      if (state === "background") stopPinSounds();
    });
  }
  if (AppState.currentState === "background" || !mayPlay()) return false;
  // Two threads finishing together ring once; the second counts as not played.
  if (playing.get(id)?.playing) return false;
  stop(id);
  let player: AudioPlayer;
  try {
    player = createAudioPlayer(SOURCES[id]());
  } catch {
    return false;
  }
  playing.set(id, player);
  player.addListener("playbackStatusUpdate", (status) => {
    if (status.didJustFinish && playing.get(id) === player) stop(id);
  });
  let started = false;
  await playAmbientSound({
    play: () => {
      if (playing.get(id) !== player || !mayPlay()) return;
      player.play();
      started = true;
    },
  }).catch(() => false);
  if (!started && playing.get(id) === player) stop(id);
  return started;
}

/** The editor's play button: one sound at a time, whatever this device's switch says. */
export function previewPinSound(id: NotificationSoundId): Promise<boolean> {
  stopPinSounds();
  return playPinSound(id);
}
