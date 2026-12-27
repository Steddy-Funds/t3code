import { encodeSpeechPcm16 } from "@t3tools/shared/speech";
import { transcribeCloudPcm, transcribeEnvironmentPcm } from "@t3tools/client-runtime/voice-input";
import { mSource, msg } from "gt-react";
import { getClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { createAppleSpeechVoiceInputPlatform } from "~/speech/browserVoiceInput";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { useVoiceTranscriptionDestination } from "~/speech/useEnvironmentSpeechInput";
import { bindAudioGrant } from "~/speech/voiceConsent";
import type { FireTranscriber } from "./runner";

export function useFireTranscriber(): FireTranscriber {
  const destination = useVoiceTranscriptionDestination();
  return useStableCallback((recording: Blob, grantId: string, signal: AbortSignal) =>
    transcribe(destination, recording, grantId, signal),
  );
}

async function transcribe(
  destination: ReturnType<typeof useVoiceTranscriptionDestination>,
  recording: Blob,
  grantId: string,
  signal: AbortSignal,
) {
  const hasAudioConsent = bindAudioGrant(grantId);
  if (!hasAudioConsent() || destination.grantId !== grantId) {
    throw new Error(mSource(msg("Voice transcription was cancelled.")));
  }
  const settings = getClientSettings();
  const options = {
    speechLanguage: settings.speechLanguage,
    speechTranslateToEnglish: settings.speechTranslateToEnglish,
    speechCustomWords: settings.speechCustomWords,
    speechRemoveFillerWords: settings.speechRemoveFillerWords,
    speechSilenceFiltering: settings.speechSilenceFiltering,
  };
  if (destination.onDevice) {
    const platform = createAppleSpeechVoiceInputPlatform({
      hasAudioConsent,
      getTranscriptionOptions: () => options,
      getMicrophoneId: () => "",
      onLevel: () => {},
      onError: () => {},
    });
    const url = URL.createObjectURL(recording);
    try {
      const prepared = await platform.transcriber.prepare({ signal });
      return await prepared.transcribe(url, { signal });
    } finally {
      platform.cancelRecording();
      URL.revokeObjectURL(url);
    }
  }
  const { prepared, cloudProvider, cloudModel } = destination;
  if (!prepared || (cloudProvider === "openrouter" && !cloudModel)) {
    throw new Error(
      mSource(msg("Voice transcription failed. Check the destination in Settings → Voice.")),
    );
  }
  const data = await recording.arrayBuffer();
  signal.throwIfAborted();
  const pcm = prepared.descriptor?.capabilities.voicePcm16
    ? { s16le: encodeSpeechPcm16(new Float32Array(data)) }
    : new Uint8Array(data);
  const result = await runEnvironmentSpeech(
    cloudProvider
      ? transcribeCloudPcm(prepared, cloudProvider, pcm, options, hasAudioConsent, cloudModel)
      : transcribeEnvironmentPcm(prepared, pcm, options, hasAudioConsent),
    { signal },
  );
  return result.text;
}
