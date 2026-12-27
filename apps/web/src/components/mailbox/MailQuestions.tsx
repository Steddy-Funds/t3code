import {
  answeredMailQuestions,
  canAnswerMailQuestion,
  isNoneOfThese,
  isPicked,
  isPolicyAgentQuestion,
  mailOptionDescription,
  mailOptionValue,
  mailQuestionsAreRows,
  picksTooFew,
  saidAnswer,
  toggleNoneOfThese,
  togglePicked,
} from "@t3tools/client-runtime/state/mailQuestions";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  type MailAnswer,
  type MailFileView,
  type MailId,
  type OpenMailQuestion,
  mailCardOf,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckIcon, ImageIcon, ShieldIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useState, useSyncExternalStore } from "react";

import {
  FireReminderQuestionStatus,
  isFireReminderQuestion,
} from "~/fire/drafts/FireReminderMailStatus";
import { useAssetUrlState, useShownImageAssetUrlState } from "~/assets/assetUrls";
import { useStableCallback } from "~/hooks/useStableCallback";
import { isEditableFocused } from "~/lib/editableFocus";
import { cn } from "~/lib/utils";
import { hasActiveVoiceInput } from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";
import { useEnvironmentQuery } from "~/state/query";
import { textDirection } from "~/textDirection";

import ChatMarkdown from "../ChatMarkdown";
import {
  answerBoxShortcutDigit,
  answerBoxShortcutPrefix,
  OptionRadio,
  subscribeToDocumentFocus,
} from "../chat/ComposerPendingUserInputPanel";
import { CheckboxMark } from "../ui/checkbox";
import { Kbd } from "../ui/kbd";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { MailCardTrigger } from "./cards/MailCardPreview";
import { MailAnswerField } from "./MailAnswerField";
import { type AskedInMail, mailAnswerVoiceOwnerKey, useSetSpokenWordsAside } from "./mailDictation";
import { mailQuestionAnchor } from "./MailQuestionCount";
import { useMailVoice } from "./MailVoice";
import type { MailReplyControl } from "./useMailReply";

type SetAnswer = (answer: MailAnswer | null) => void;

const isPolicyAgentHeading = (header: string, label: string) => {
  const normalized = header.trim().toLowerCase();
  return (
    normalized === "" || normalized === "policy agent" || normalized === label.trim().toLowerCase()
  );
};

export function MailQuestions({
  control,
  message,
}: {
  control: MailReplyControl;
  message: AgentMailMessage;
}) {
  const gt = useGT();
  const sendPending = useMailVoice()?.sendPending === true;
  const { questions = [] } = message;
  const answered = answeredMailQuestions(message, control.messages);
  const shown = questions.filter(
    (question) =>
      control.questions.includes(question) || answered.some((each) => each.question === question),
  );
  if (shown.length === 0) return null;
  const agentQuestions = shown.filter((question) => !isPolicyAgentQuestion(question));
  const policyQuestions = shown.filter(isPolicyAgentQuestion);
  const asRows = mailQuestionsAreRows(agentQuestions);
  const locked = !control.canReply || control.sending;
  const isQuestionDisabled = (question: OpenMailQuestion) =>
    locked || !canAnswerMailQuestion(control.mail, question);
  const policyAgentLabel = gt`Policy agent`;

  const renderSection = (question: OpenMailQuestion, place: string | null, omitHeader: boolean) => {
    const said = answered.find((each) => each.question === question)?.answer;
    const answer = said ?? control.reply.answers[question.id];
    const disabled = isQuestionDisabled(question);
    const setAnswer: SetAnswer = (next) => control.setAnswer(question.id, next);
    return (
      <QuestionSection
        key={question.id}
        environmentId={control.mailRef.environmentId}
        mailId={control.mailRef.mailId}
        message={message}
        question={question}
        place={place}
        omitHeader={omitHeader}
      >
        {said === undefined ? (
          <OpenQuestion
            asked={{
              mailRef: control.mailRef,
              mailTitle: control.mail.title,
              seq: message.seq,
              question,
            }}
            answer={answer}
            disabled={disabled}
            isOnlyOne={!disabled && !sendPending && control.answerableQuestions.length === 1}
            setAnswer={setAnswer}
          />
        ) : isFireReminderQuestion(question.id) ? (
          <FireReminderQuestionStatus
            mailId={control.mailRef.mailId}
            question={question}
            answer={said}
          />
        ) : (
          <p className="mt-1.5 flex items-start gap-2 text-sm">
            <span className="flex h-5 shrink-0 items-center">
              <CheckIcon aria-hidden className="size-4 text-primary" />
            </span>
            <AnswerWords question={question} answer={said} />
          </p>
        )}
      </QuestionSection>
    );
  };

  return (
    <>
      {agentQuestions.length > 0 ? (
        <div className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {agentQuestions.map((question, index) => {
            if (asRows) {
              const said = answered.find((each) => each.question === question)?.answer;
              const answer = said ?? control.reply.answers[question.id];
              return (
                <QuestionRow
                  key={question.id}
                  environmentId={control.mailRef.environmentId}
                  mailId={control.mailRef.mailId}
                  message={message}
                  question={question}
                  answer={answer}
                  isSaid={said !== undefined}
                  disabled={isQuestionDisabled(question) || sendPending}
                  setAnswer={(next) => control.setAnswer(question.id, next)}
                />
              );
            }
            return renderSection(
              question,
              agentQuestions.length > 1 ? `${index + 1}/${agentQuestions.length}` : null,
              false,
            );
          })}
        </div>
      ) : null}
      {policyQuestions.length > 0 ? (
        <section
          aria-label={policyAgentLabel}
          className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-muted/25 px-4 py-2 text-xs">
            <span className="flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap text-foreground">
              <ShieldIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              {policyAgentLabel}
            </span>
            <span className="min-w-0 text-muted-foreground wrap-anywhere">
              {gt`Goes to your policy thread, not ${{ agent: control.agent }}`}
            </span>
          </div>
          {policyQuestions.map((question, index) =>
            renderSection(
              question,
              policyQuestions.length > 1 ? `${index + 1}/${policyQuestions.length}` : null,
              isPolicyAgentHeading(question.header, policyAgentLabel),
            ),
          )}
        </section>
      ) : null}
    </>
  );
}

export function AnswerWords({
  question,
  answer,
}: {
  question: OpenMailQuestion | undefined;
  answer: MailAnswer;
}) {
  const gt = useGT();
  const said = saidAnswer(question, answer);
  const words =
    said.said === "typed"
      ? said.words
      : said.labels.length === 0
        ? gt`None of these`
        : said.labels.join(", ");
  return (
    <span className="min-w-0 whitespace-pre-wrap wrap-anywhere" dir={textDirection(words)}>
      {words}
    </span>
  );
}

function QuestionLogoIcon({
  environmentId,
  mailId,
  domain,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly domain: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { data } = useEnvironmentQuery(
    mailboxEnvironment.logo({ environmentId, input: { mailId, domain } }),
  );
  const iconUrl =
    data?.icon !== null && data?.icon !== undefined && data.icon.startsWith("data:image/")
      ? data.icon
      : null;
  const letter = /[a-z0-9]/i.exec(domain)?.[0]?.toUpperCase() ?? "?";
  return (
    <span
      aria-hidden
      data-mail-question-logo={domain}
      className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40 text-xs font-semibold text-muted-foreground select-none"
    >
      {iconUrl !== null && failedUrl !== iconUrl ? (
        <img
          src={iconUrl}
          alt=""
          decoding="async"
          className="size-4.5 object-contain"
          onError={() => setFailedUrl(iconUrl)}
        />
      ) : (
        letter
      )}
    </span>
  );
}

function QuestionPictureIcon({
  environmentId,
  mailId,
  file,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly file: MailFileView | undefined;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useShownImageAssetUrlState(
    environmentId,
    resource,
    useAssetUrlState(environmentId, resource),
  );
  const url = asset._tag === "Success" ? asset.url : null;
  return (
    <span
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40 text-muted-foreground"
    >
      {url !== null && failedUrl !== url ? (
        <img
          src={url}
          alt=""
          decoding="async"
          className="size-full object-cover"
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <ImageIcon className="size-3.5" />
      )}
    </span>
  );
}

function QuestionIcon({
  environmentId,
  mailId,
  message,
  icon,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly icon: OpenMailQuestion["icon"];
}) {
  if (icon === undefined) return null;
  if ("logo" in icon) {
    return <QuestionLogoIcon environmentId={environmentId} mailId={mailId} domain={icon.logo} />;
  }
  const file = message.files.find(({ name }) => name === icon.picture);
  return <QuestionPictureIcon environmentId={environmentId} mailId={mailId} file={file} />;
}

function QuestionRow({
  environmentId,
  mailId,
  message,
  question,
  answer,
  isSaid,
  disabled,
  setAnswer,
}: {
  environmentId: EnvironmentId;
  mailId: MailId;
  message: AgentMailMessage;
  question: OpenMailQuestion;
  answer: MailAnswer | undefined;
  isSaid: boolean;
  disabled: boolean;
  setAnswer: SetAnswer;
}) {
  const questionId = useId();
  const picked = question.options.map(mailOptionValue).filter((value) => isPicked(answer, value));
  const card = question.card === undefined ? undefined : mailCardOf(message.cards, question.card);
  const promptContent = (
    <>
      <QuestionIcon
        environmentId={environmentId}
        mailId={mailId}
        message={message}
        icon={question.icon}
      />
      <span
        id={questionId}
        className="min-w-0 flex-1 text-sm font-medium wrap-anywhere"
        dir={textDirection(question.question)}
      >
        {question.question}
      </span>
    </>
  );
  return (
    <div {...mailQuestionAnchor(question.id)} className="flex items-center gap-4 px-4 py-3">
      {card !== undefined && question.card !== undefined ? (
        <MailCardTrigger
          message={message}
          cardId={question.card}
          card={card}
          data-mail-question-card={question.card}
          className="-my-1 -ms-1.5 flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-1.5 py-1 text-start transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          openClassName="bg-muted/40"
        >
          {promptContent}
        </MailCardTrigger>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3">{promptContent}</div>
      )}
      <ToggleGroup
        aria-labelledby={questionId}
        disabled={disabled || isSaid}
        value={picked}
        onValueChange={([value]) =>
          setAnswer(value === undefined ? null : { picked: [String(value)] })
        }
      >
        {question.options.map((option) => (
          <ToggleGroupItem key={mailOptionValue(option)} value={mailOptionValue(option)}>
            {option.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}

function QuestionSection({
  environmentId,
  mailId,
  message,
  question,
  place,
  omitHeader = false,
  children,
}: {
  environmentId: EnvironmentId;
  mailId: MailId;
  message: AgentMailMessage;
  question: OpenMailQuestion;
  place: string | null;
  omitHeader?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const { header, multiSelect, minSelections = 1 } = question;
  const howMany =
    multiSelect !== true
      ? null
      : minSelections > 1
        ? gt`Select at least ${{ count: minSelections }}`
        : gt`Select all that apply`;
  const redundantHeader = header.trim() === question.question.trim();
  const heading =
    omitHeader || redundantHeader ? howMany : howMany === null ? header : `${header} · ${howMany}`;
  const showMeta = heading !== null || place !== null;
  const card = question.card === undefined ? undefined : mailCardOf(message.cards, question.card);
  const promptContent = (
    <>
      <QuestionIcon
        environmentId={environmentId}
        mailId={mailId}
        message={message}
        icon={question.icon}
      />
      <span
        className="min-w-0 flex-1 text-sm font-medium whitespace-pre-wrap wrap-anywhere"
        dir={textDirection(question.question)}
      >
        {question.question}
      </span>
    </>
  );
  return (
    <section {...mailQuestionAnchor(question.id)} className="group/mail-question px-4 pt-3 pb-3.5">
      {showMeta ? (
        <p className="flex items-baseline justify-between gap-3 text-2xs text-muted-foreground">
          {heading === null ? <span /> : <span className="min-w-0 truncate">{heading}</span>}
          {place === null ? null : <span className="shrink-0 tabular-nums">{place}</span>}
        </p>
      ) : null}
      {card !== undefined && question.card !== undefined ? (
        <MailCardTrigger
          message={message}
          cardId={question.card}
          card={card}
          data-mail-question-card={question.card}
          className={cn(
            "-ms-1.5 flex w-full cursor-pointer items-center gap-3 rounded-lg px-1.5 py-1 text-start transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            showMeta && "mt-1.5",
          )}
          openClassName="bg-muted/40"
        >
          {promptContent}
        </MailCardTrigger>
      ) : (
        <div className={cn("flex items-center gap-3", showMeta && "mt-1.5")}>{promptContent}</div>
      )}
      {children}
    </section>
  );
}

interface Choice {
  readonly key: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly preview?: string | undefined;
  readonly isChosen: boolean;
  readonly toggled: () => MailAnswer | null;
}

function choicesOf(
  question: OpenMailQuestion,
  answer: MailAnswer | undefined,
  noneOfThese: string,
): ReadonlyArray<Choice> {
  const options = question.options.map((option): Choice => {
    const value = mailOptionValue(option);
    return {
      key: `option:${value}`,
      label: option.label,
      description: mailOptionDescription(option),
      preview: option.preview,
      isChosen: isPicked(answer, value),
      toggled: () => togglePicked(question, answer, value),
    };
  });
  if (question.multiSelect !== true || options.length === 0) return options;
  const none: Choice = {
    key: "none-of-these",
    label: noneOfThese,
    isChosen: isNoneOfThese(answer),
    toggled: () => toggleNoneOfThese(answer),
  };
  return [...options, none];
}

const isMailComposerFocused = () =>
  document.activeElement?.matches("[data-mail-composer]") === true;

const useIsMailComposerFocused = () =>
  useSyncExternalStore(
    (onChange) => subscribeToDocumentFocus(document, onChange),
    isMailComposerFocused,
  );

function digitPressed(event: globalThis.KeyboardEvent): number | null {
  if (isMailComposerFocused()) return answerBoxShortcutDigit(event) || null;
  if (event.metaKey || event.ctrlKey || event.altKey || isEditableFocused()) return null;
  return /^[1-9]$/.test(event.key) ? Number(event.key) : null;
}

const isPopupOpen = () => document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;

function OpenQuestion({
  asked,
  answer,
  disabled,
  isOnlyOne,
  setAnswer,
}: {
  asked: AskedInMail;
  answer: MailAnswer | undefined;
  disabled: boolean;
  isOnlyOne: boolean;
  setAnswer: SetAnswer;
}) {
  const gt = useGT();
  const {
    question,
    mailRef: { environmentId },
  } = asked;
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const sendPending = useMailVoice()?.sendPending === true;
  const choiceDisabled = disabled || sendPending;
  const choices = choicesOf(question, answer, gt`None of these`);
  const choose = (choice: Choice) => {
    setSpokenWordsAside(asked);
    setAnswer(choice.toggled());
  };
  const pickByDigit = (event: globalThis.KeyboardEvent) => {
    const digit = digitPressed(event);
    const choice = digit === null ? undefined : choices[digit - 1];
    const isDictating = hasActiveVoiceInput(mailAnswerVoiceOwnerKey(asked));
    if (choiceDisabled || choice === undefined || isDictating || isPopupOpen()) return;
    event.preventDefault();
    choose(choice);
  };
  const picksFromComposer = useIsMailComposerFocused() && isOnlyOne;
  const pickAnywhere = useStableCallback((event: globalThis.KeyboardEvent) => {
    if (!event.defaultPrevented) pickByDigit(event);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a mail's only open question takes the number keys wherever the focus is
  useEffect(() => {
    if (!isOnlyOne) return;
    document.addEventListener("keydown", pickAnywhere);
    return () => document.removeEventListener("keydown", pickAnywhere);
  }, [isOnlyOne, pickAnywhere]);

  return (
    <>
      {choices.length > 0 ? (
        <div
          role="group"
          aria-label={question.question}
          className="-mx-2 mt-1.5"
          onKeyDown={({ nativeEvent }) => pickByDigit(nativeEvent)}
        >
          {choices.map((choice, index) => {
            const { key, label, description, preview, isChosen } = choice;
            return (
              <div key={key}>
                <button
                  type="button"
                  aria-pressed={isChosen}
                  disabled={choiceDisabled}
                  onClick={() => choose(choice)}
                  className={cn(
                    "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-start outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 enabled:cursor-pointer enabled:hover:bg-muted/30 disabled:opacity-50",
                    isChosen ? "text-foreground" : "text-foreground/70",
                  )}
                >
                  <span className="flex h-5 shrink-0 items-center">
                    {question.multiSelect === true ? (
                      <CheckboxMark checked={isChosen} variant="contrast" />
                    ) : (
                      <OptionRadio checked={isChosen} />
                    )}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium wrap-anywhere" dir={textDirection(label)}>
                      {label}
                    </span>
                    {description === undefined ? null : (
                      <span
                        className="text-2xs text-secondary-label wrap-anywhere"
                        dir={textDirection(description)}
                      >
                        {description}
                      </span>
                    )}
                  </span>
                  {index < 9 && !choiceDisabled ? (
                    <span
                      className={cn(
                        "flex h-5 min-w-6 shrink-0 items-center justify-end pointer-coarse:hidden",
                        !isOnlyOne && "invisible group-focus-within/mail-question:visible",
                      )}
                    >
                      <Kbd aria-hidden>
                        {`${picksFromComposer ? answerBoxShortcutPrefix() : ""}${index + 1}`}
                      </Kbd>
                    </span>
                  ) : null}
                </button>
                {preview ? (
                  <ChatMarkdown
                    text={preview}
                    cwd={undefined}
                    environmentId={environmentId}
                    lineBreaks
                    className="ps-8.5 pe-2 pb-1.5 text-xs text-foreground/70"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {picksTooFew(question, answer) ? (
        <p className="mt-1 text-2xs text-warning-foreground">
          {gt`Pick at least ${{ count: question.minSelections ?? 1 }}, or none of these.`}
        </p>
      ) : null}
      {question.allowCustomAnswer === true ? (
        <MailAnswerField asked={asked} answer={answer} disabled={disabled} setAnswer={setAnswer} />
      ) : null}
    </>
  );
}
