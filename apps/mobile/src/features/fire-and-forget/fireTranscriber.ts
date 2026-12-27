import { translatableMessage } from "@t3tools/client-runtime/errors";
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
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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

const isTranscriptionError = Schema.is(VoiceTranscriptionError);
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

export async function transcribeFireAudio(
  audioUri: string,
  preferredEnvironmentId: EnvironmentId | null,
): Promise<FireTranscriptionResult> {
  const { signal } = new AbortController();
  await Effect.runPromiseExit(
    AtomRegistry.getResult(appAtomRegistry, storedGrant, { suspendOnWaiting: true }),
  );
  const grant = appAtomRegistry.get(voiceGrantAtom);
  const canSend = () => appAtomRegistry.get(voiceGrantAtom) === grant;
  const attemptedProviders = new Set<CloudSpeechProvider>();
  let firstFailure: unknown;
  async function attempt<A>(run: () => Promise<A>) {
    let result: A | null = null;
    try {
      result = await run();
    } catch (error) {
      if (isTranscriptionError(error) && error.code === "cancelled") throw error;
      firstFailure ??= error;
    }
    if (!canSend()) {
      throw new VoiceTranscriptionError({
        code: "cancelled",
        ...translatableMessage(msg("Your transcription choice changed.")),
      });
    }
    return result;
  }

  const configured = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
  if (grant && configured) {
    const { destination } = grant;
    const transcript = await attempt(async () => {
      const prepared = await configured.prepare({ signal });
      const started = await prepared.start?.(audioUri, { signal });
      if (destination.kind === "cloud") attemptedProviders.add(destination.provider);
      const text = started ?? (await prepared.transcribe(audioUri, { signal }));
      const modelLabel =
        destination.kind === "cloud"
          ? `cloud:${destination.provider}`
          : `computer:${destination.environmentId}`;
      return { text: text.trim(), modelLabel };
    });
    if (transcript) return transcript;
  }

  const connectedEnvs = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .filter((env) => env.connectionState === "connected")
    .map((env) => env.environmentId);

  const orderedEnvIds =
    preferredEnvironmentId && connectedEnvs.includes(preferredEnvironmentId)
      ? [preferredEnvironmentId, ...connectedEnvs.filter((id) => id !== preferredEnvironmentId)]
      : connectedEnvs;

  let decodedPcm: Uint8Array | null = null;
  let decodeFailed = false;
  const loadPcm = async () => {
    if (decodedPcm !== null) return decodedPcm;
    try {
      const pcm = await decodeRecording(audioUri);
      if (!pcm.length || pcm.length % 2) {
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          ...translatableMessage(msg("This recording couldn’t be read. Try recording again.")),
        });
      }
      decodedPcm = pcm;
      return pcm;
    } catch (error) {
      decodeFailed = true;
      throw error;
    }
  };

  for (const environmentId of orderedEnvIds) {
    if (decodeFailed) break;
    const cloudConn = appAtomRegistry.get(cloudVoiceConnectionAtom(environmentId));
    if (cloudConn) {
      const keys = await attempt(() => runSpeech(getCloudSpeechKeys(cloudConn), signal, canSend));
      for (const provider of AUTO_CLOUD_PROVIDER_PRIORITY) {
        if (decodeFailed) break;
        if (!keys?.[provider] || attemptedProviders.has(provider)) continue;
        const transcript = await attempt(async () => {
          let modelId: CloudSpeechModelId | undefined;
          if (provider === "openrouter") {
            const models = await runSpeech(getCloudSpeechModels(cloudConn), signal, canSend).catch(
              () => null,
            );
            modelId = models?.models[0]?.id ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL;
          }
          const pcm = await loadPcm();
          attemptedProviders.add(provider);
          const result = await runSpeech(
            transcribeCloudPcm(
              cloudConn,
              provider,
              { s16le: pcm },
              DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              canSend,
              modelId,
            ),
            signal,
            canSend,
          );
          return {
            text: result.text.trim(),
            modelLabel: modelId ? `cloud:${provider}:${modelId}` : `cloud:${provider}`,
          };
        });
        if (transcript) return transcript;
      }
    }

    if (decodeFailed) break;
    if (
      configured &&
      grant?.destination.kind === "environment" &&
      grant.destination.environmentId === environmentId
    )
      continue;
    const envConn = appAtomRegistry.get(voiceConnectionAtom(environmentId));
    if (envConn) {
      const transcript = await attempt(async () => {
        const status = await runSpeech(getEnvironmentSpeechStatus(envConn), signal, canSend);
        if (status.supported && status.state !== "missing-model") {
          const pcm = await loadPcm();
          const result = await runSpeech(
            transcribeEnvironmentPcm(
              envConn,
              { s16le: pcm },
              DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              canSend,
            ),
            signal,
            canSend,
          );
          return {
            text: result.text.trim(),
            modelLabel: status.modelId ? `computer:${status.modelId}` : `computer:${environmentId}`,
          };
        }
        return null;
      });
      if (transcript) return transcript;
    }
  }

  const device = await attempt(async () => {
    const local = await getLocalVoiceTranscriber();
    if (!local) return null;
    const prepared = await local.prepare({ signal });
    const text = await prepared.transcribe(audioUri, { signal });
    return { text: text.trim(), modelLabel: "ios-apple-speech" };
  });
  if (device) return device;
  if (firstFailure != null) throw firstFailure;

  const m = await getMessages();
  throw new Error(m(msg("No speech model is available to transcribe this note.")));
}
