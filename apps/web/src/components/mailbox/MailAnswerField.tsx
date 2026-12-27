import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { MAIL_COMMENT_MAX_CHARS, type MailAnswer } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type Ref, type RefObject, useImperativeHandle, useRef } from "react";
import { flushSync } from "react-dom";
import { create } from "zustand";

import { isEditableFocused } from "~/lib/editableFocus";
import {
  TextFieldDictationCover,
  TextFieldSpeechSetup,
  useTextFieldSpeech,
} from "~/speech/useTextFieldSpeech";
import { useVoiceOwner } from "~/speech/voiceInputSession";

import { ComposerSpeechControls } from "../chat/ComposerSpeechButton";
import { Textarea } from "../ui/textarea";
import { type AskedInMail, mailAnswerVoiceOwnerKey, useSpokenAnswer } from "./mailDictation";
import { useMailVoice } from "./MailVoice";

const useFieldInUse = create<{
  readonly focused: string | null;
  readonly reached: string | null;
}>(() => ({ focused: null, reached: null }));

type SetAnswer = (answer: MailAnswer | null) => void;

type Dictation = Pick<
  ReturnType<typeof useTextFieldSpeech>,
  "start" | "stop" | "cancel" | "prewarm" | "skipPostProcessing"
>;

export function MailAnswerField({
  asked,
  answer,
  disabled,
  setAnswer,
}: {
  readonly asked: AskedInMail;
  readonly answer: MailAnswer | undefined;
  readonly disabled: boolean;
  readonly setAnswer: SetAnswer;
}) {
  const gt = useGT();
  const voice = useMailVoice();
  const { question } = asked;
  const ownerKey = mailAnswerVoiceOwnerKey(asked);
  const isInUse = useFieldInUse(
    ({ focused, reached }) => focused === ownerKey || reached === ownerKey,
  );
  const owner = useVoiceOwner(ownerKey);
  const { phase } = owner.state;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<Dictation>(null);
  const canDictate = voice !== null && !disabled;
  const sendPending = voice?.sendPending === true;
  const text = answer !== undefined && "typed" in answer ? answer.typed : "";
  const write = (typed: string) => setAnswer(typed === "" ? null : { typed });
  const reach = () => flushSync(() => useFieldInUse.setState({ reached: ownerKey }));

  const controls =
    canDictate && (voice.isOffered || phase !== "idle") ? (
      <ComposerSpeechControls
        size="compact"
        state={owner.state}
        shortcutLabel={voice.shortcutLabel}
        fieldName={question.question}
        disabled={disabled || sendPending}
        hasRecordingToRetry={owner.hasRecordingToRetry}
        showErrorMessage={owner.wordsSetAside}
        onPrewarm={() => {
          reach();
          dictationRef.current?.prewarm();
        }}
        onStart={() => {
          reach();
          if (isEditableFocused()) fieldRef.current?.focus({ preventScroll: true });
          void dictationRef.current?.start();
        }}
        onStop={() => void dictationRef.current?.stop()}
        onCancel={() => dictationRef.current?.cancel()}
        onSkipPostProcessing={() => dictationRef.current?.skipPostProcessing()}
      />
    ) : null;
  const isNotice = phase === "error";

  return (
    <div className="mt-2">
      <TextFieldDictationCover speech={canDictate ? owner : undefined} inset="field-with-end">
        <Textarea
          ref={fieldRef}
          rows={1}
          maxLength={MAIL_COMMENT_MAX_CHARS}
          disabled={disabled || sendPending}
          readOnly={sendPending || (canDictate && voiceInputBlocksSubmission(owner.state))}
          aria-label={gt`Your answer to "${{ question: question.question }}"`}
          placeholder={question.options.length > 0 ? gt`Or type an answer…` : gt`Type an answer…`}
          value={text}
          onFocus={() => useFieldInUse.setState({ focused: ownerKey })}
          onChange={({ target: { value } }) => {
            if (isNotice && !owner.hasRecordingToRetry) dictationRef.current?.cancel();
            write(value);
          }}
          end={isNotice ? null : controls}
        />
      </TextFieldDictationCover>
      {isNotice && controls ? <div className="mt-1.5 flex justify-end">{controls}</div> : null}
      {canDictate && (isInUse || phase !== "idle") ? (
        <AnswerDictation
          ref={dictationRef}
          asked={asked}
          group={voice.group}
          fieldRef={fieldRef}
          text={text}
          write={write}
        />
      ) : null}
    </div>
  );
}

function AnswerDictation({
  ref,
  asked,
  group,
  fieldRef,
  text,
  write,
}: {
  readonly ref: Ref<Dictation>;
  readonly asked: AskedInMail;
  readonly group: string;
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
  readonly text: string;
  readonly write: (typed: string) => void;
}) {
  const { ownerKey, persistentDraft, fitsAnswer } = useSpokenAnswer(asked);
  const speech = useTextFieldSpeech({
    environmentId: asked.mailRef.environmentId,
    ownerKey,
    group,
    label: asked.mailTitle,
    persistentDraft,
    text,
    textareaRef: fieldRef,
    onTextChange: (words) => {
      if (!fitsAnswer(words)) return false;
      write(words);
    },
    reveal: () => {
      fieldRef.current?.focus({ preventScroll: true });
      fieldRef.current?.scrollIntoView({ block: "center" });
    },
  });
  useImperativeHandle(ref, () => speech);
  return <TextFieldSpeechSetup speech={speech} />;
}
