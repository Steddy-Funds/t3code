import { MAIL_COMMENT_MAX_CHARS, type MailAnswer } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, type TextInputInstance, View } from "react-native";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { cn } from "../../lib/cn";
import {
  CompactVoiceWaveform,
  ComposerDictationButton,
  ComposerDictationError,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import { type AskedInMail, useSpokenAnswer } from "./mailDictation";
import { useIsMailDictationEnabled, useMailVoice } from "./MailVoice";

type SetAnswer = (answer: MailAnswer | null) => void;

export function MailAnswerField(props: {
  readonly asked: AskedInMail;
  readonly answer: MailAnswer | undefined;
  readonly disabled: boolean;
  readonly setAnswer: SetAnswer;
  readonly onReveal?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const voice = useMailVoice();
  const inputRef = useRef<TextInputInstance>(null);
  const { asked, answer, disabled, setAnswer, onReveal } = props;
  const { question } = asked;
  const text = answer !== undefined && "typed" in answer ? answer.typed : "";
  const [selection, setSelection] = useState<ComposerEditorSelection | null>(null);
  const effectiveSelection =
    selection === null
      ? { start: text.length, end: text.length }
      : {
          start: Math.min(selection.start, text.length),
          end: Math.min(selection.end, text.length),
        };
  const dictationEnabled = useIsMailDictationEnabled();
  const canDictate = dictationEnabled && voice !== null && !disabled;
  const sendPending = voice?.sendPending === true;
  const { ownerKey, persistentDraft, fitsAnswer } = useSpokenAnswer(asked);
  const voiceInput = useVoiceInputController({
    ownerKey: canDictate ? ownerKey : null,
    group: voice?.group ?? null,
    endsOnLeave: true,
    label: asked.mailTitle,
    readDraftMessage: () => text,
    readResetGeneration: () => 0,
    persistentDraft,
    selection: effectiveSelection,
    readSelection: () => effectiveSelection,
    disabled,
    hidden: !canDictate,
    onReveal: () => {
      inputRef.current?.focus();
      onReveal?.();
    },
    onChangeDraftMessage: (words) => {
      if (!fitsAnswer(words)) return false;
      setAnswer(words === "" ? null : { typed: words });
    },
    onChangeSelection: setSelection,
  });
  const voicePresentation = resolveVoiceComposerPresentation(voiceInput.state, m);
  const dictationCoversDraft =
    !voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" ||
      voiceInput.state.phase === "transcribing" ||
      voiceInput.state.phase === "post-processing");
  const dictationShowsCompactLevel =
    voiceInput.draftHadText &&
    (voiceInput.state.phase === "recording" || voiceInput.state.phase === "transcribing");
  const showButton = canDictate && (voice.isOffered || voiceInput.state.phase !== "idle");
  const textDir = textDirection(text);

  return (
    <View className="mt-2 gap-1.5">
      <View
        className={cn(
          "flex-row items-end rounded-xl border border-border bg-screen pl-3",
          showButton ? "py-1 pr-1" : "pr-3",
        )}
      >
        <View className="relative min-w-0 flex-1 justify-center">
          <TextInput
            ref={inputRef}
            multiline
            maxLength={MAIL_COMMENT_MAX_CHARS}
            editable={!disabled && !sendPending && !voiceInput.freezesEditor}
            accessibilityLabel={gt`Your answer to "${{ question: question.question }}"`}
            placeholder={question.options.length > 0 ? gt`Or type an answer…` : gt`Type an answer…`}
            placeholderTextColorClassName="accent-placeholder"
            selectionColorClassName="accent-focus/32"
            cursorColorClassName="accent-focus"
            selectionHandleColorClassName="accent-focus"
            value={text}
            onChangeText={(value) => {
              setSelection({ start: value.length, end: value.length });
              setAnswer(value === "" ? null : { typed: value });
            }}
            onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
            className="min-h-[36px] py-2 text-sm text-foreground"
            style={[
              textDir ? { writingDirection: textDir } : undefined,
              dictationCoversDraft ? { opacity: 0 } : undefined,
            ]}
          />
          {dictationCoversDraft ? (
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              className="absolute inset-0 justify-center pr-1"
            >
              <VoiceWaveform audioLevels={voiceInput.audioLevels} height={22} />
            </View>
          ) : null}
        </View>
        {dictationShowsCompactLevel ? (
          <View className="mb-2.5 pr-1">
            <CompactVoiceWaveform audioLevels={voiceInput.audioLevels} />
          </View>
        ) : null}
        {showButton ? (
          <ComposerDictationButton
            size="compact"
            state={voiceInput.state}
            statusLabel={voicePresentation.statusLabel}
            fieldName={question.question}
            isAvailable={voiceInput.isAvailable}
            disabled={disabled}
            onStart={voiceInput.start}
            onStop={voiceInput.stop}
            onCancel={voiceInput.cancel}
          />
        ) : null}
      </View>
      <ComposerDictationError
        error={voiceInput.state.phase === "error" ? voiceInput.state.error : null}
        code={voiceInput.state.errorCode}
        onDismiss={voiceInput.cancel}
      />
    </View>
  );
}
