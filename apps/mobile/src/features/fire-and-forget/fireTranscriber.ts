import {
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  getCloudSpeechKeys,
  getCloudSpeechModels,
  getEnvironmentSpeechStatus,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";

import { getLocalVoiceTranscriber } from "../../native/voiceTranscription";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceConnections } from "../../state/workspace";
import {
  cloudVoiceConnectionAtom,
  decodeRecording,
  runSpeech,
  storedGrant,
  voiceConnectionAtom,
  voiceGrantAtom,
  voiceRouteAtom,
} from "../voice-input/voiceDestination";

const AUTO_CLOUD_PROVIDER_PRIORITY: ReadonlyArray<CloudSpeechProvider> = [
  "openai",
  "openrouter",
  "elevenlabs",
  "xai",
];

export interface FireTranscriptionResult {
  readonly text: string;
  readonly modelLabel: string;
}

/**
 * Transcribes a high-quality saved voice note using the best speech model available:
 * 1. The user's configured computer/cloud voice destination (Settings -> Voice) when connected.
 * 2. Any connected operable computer's cloud speech provider or local Whisper/Parakeet model.
 * 3. On-device iOS 26 Apple Speech only if no connected environment offers speech transcription.
 */
export async function transcribeFireAudio(
  audioUri: string,
  preferredEnvironmentId: EnvironmentId | null,
): Promise<FireTranscriptionResult> {
  const controller = new AbortController();
  const { signal } = controller;

  // 1. User's explicit Voice destination (cloud or computer model), when connected.
  await Effect.runPromiseExit(
    AtomRegistry.getResult(appAtomRegistry, storedGrant, { suspendOnWaiting: true }),
  );
  const grant = appAtomRegistry.get(voiceGrantAtom);
  const configuredRoute = appAtomRegistry.get(voiceRouteAtom);
  if (grant && configuredRoute?.transcriber) {
    const prepared = await configuredRoute.transcriber.prepare({ signal });
    const text = await prepared.transcribe(audioUri, { signal });
    const label =
      grant.destination.kind === "cloud"
        ? `cloud:${grant.destination.provider}`
        : `computer:${grant.destination.environmentId}`;
    return { text: text.trim(), modelLabel: label };
  }

  // 2. Auto-pick the best connected computer's cloud or local speech model (high-quality PCM).
  const connectedEnvs = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .filter((env) => env.connectionState === "connected")
    .map((env) => env.environmentId);

  const orderedEnvIds =
    preferredEnvironmentId && connectedEnvs.includes(preferredEnvironmentId)
      ? [preferredEnvironmentId, ...connectedEnvs.filter((id) => id !== preferredEnvironmentId)]
      : connectedEnvs;

  let decodedPcm: Uint8Array | null = null;
  const loadPcm = async () => {
    if (decodedPcm !== null) return decodedPcm;
    const pcm = await decodeRecording(audioUri);
    if (!pcm.length || pcm.length % 2) {
      const m = await getMessages();
      throw new Error(m(msg("Could not read the recording.")));
    }
    decodedPcm = pcm;
    return pcm;
  };

  for (const environmentId of orderedEnvIds) {
    const cloudConn = appAtomRegistry.get(cloudVoiceConnectionAtom(environmentId));
    if (cloudConn) {
      try {
        const keys = await runSpeech(getCloudSpeechKeys(cloudConn), signal);
        for (const provider of AUTO_CLOUD_PROVIDER_PRIORITY) {
          if (!keys[provider]) continue;
          let modelId: CloudSpeechModelId | undefined;
          if (provider === "openrouter") {
            const models = await runSpeech(getCloudSpeechModels(cloudConn), signal).catch(
              () => null,
            );
            modelId = models?.models[0]?.id ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL;
          }
          const pcm = await loadPcm();
          const result = await runSpeech(
            transcribeCloudPcm(
              cloudConn,
              provider,
              { s16le: pcm },
              DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              () => true,
              modelId,
            ),
            signal,
          );
          return {
            text: result.text.trim(),
            modelLabel: modelId ? `cloud:${provider}:${modelId}` : `cloud:${provider}`,
          };
        }
      } catch {
        // Try local speech on this computer or the next connected computer.
      }
    }

    const envConn = appAtomRegistry.get(voiceConnectionAtom(environmentId));
    if (envConn) {
      try {
        const status = await runSpeech(getEnvironmentSpeechStatus(envConn), signal);
        if (status.supported && status.state !== "missing-model") {
          const pcm = await loadPcm();
          const result = await runSpeech(
            transcribeEnvironmentPcm(
              envConn,
              { s16le: pcm },
              DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              () => true,
            ),
            signal,
          );
          return {
            text: result.text.trim(),
            modelLabel: status.modelId ? `computer:${status.modelId}` : `computer:${environmentId}`,
          };
        }
      } catch {
        // Try next connected computer.
      }
    }
  }

  // 3. Fallback: on-device Apple Speech (iOS 26+).
  const local = await getLocalVoiceTranscriber();
  if (local) {
    const prepared = await local.prepare({ signal });
    const text = await prepared.transcribe(audioUri, { signal });
    return { text: text.trim(), modelLabel: "ios-apple-speech" };
  }

  const m = await getMessages();
  throw new Error(m(msg("No speech model is available to transcribe this note.")));
}
