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
  mailCardOf,
  type EnvironmentId,
  type MailAnswer,
  type MailFileView,
  type MailId,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { RadioIndicator } from "../../components/ui/RadioIndicator";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useImageAssetUrlState } from "../../state/assets";
import { useEnvironmentQuery } from "../../state/query";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useOptionalMailCards } from "./cards/MailCardsContext";
import { MailAnswerField } from "./MailAnswerField";
import { type AskedInMail, useSetSpokenWordsAside } from "./mailDictation";
import { useMailVoice } from "./MailVoice";
import { mailboxEnvironment } from "./mailboxState";
import type { MailReplyControl } from "./useMailReply";

type SetAnswer = (answer: MailAnswer | null) => void;

export const isPolicyAgentHeading = (header: string, label: string) => {
  const normalized = header.trim().toLowerCase();
  return (
    normalized === "" || normalized === "policy agent" || normalized === label.trim().toLowerCase()
  );
};

export function MailQuestions(props: {
  readonly control: MailReplyControl;
  readonly message: AgentMailMessage;
  readonly scrollToElement?: ((node: ViewInstance) => void) | undefined;
}) {
  const gt = useGT();
  const questionNodesRef = useRef<Map<string, ViewInstance>>(new Map());
  const { control, message, scrollToElement } = props;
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
    const asked: AskedInMail = {
      mailRef: control.mailRef,
      mailTitle: control.mail.title,
      seq: message.seq,
      question,
    };
    return (
      <View
        ref={(node) => {
          if (node === null) questionNodesRef.current.delete(question.id);
          else questionNodesRef.current.set(question.id, node);
        }}
        collapsable={false}
      >
        <QuestionSection
          environmentId={control.mailRef.environmentId}
          mailId={control.mailRef.mailId}
          message={message}
          question={question}
          place={place}
          omitHeader={omitHeader}
        >
          {said === undefined ? (
            <OpenQuestion
              asked={asked}
              answer={answer}
              disabled={disabled}
              setAnswer={setAnswer}
              onReveal={
                scrollToElement
                  ? () => {
                      const node = questionNodesRef.current.get(question.id);
                      if (node !== undefined) scrollToElement(node);
                    }
                  : undefined
              }
            />
          ) : (
            <View className="mt-2 flex-row items-start gap-2">
              <View
                className="pt-0.5"
                accessible={false}
                importantForAccessibility="no-hide-descendants"
              >
                <SymbolView name="checkmark" size={15} tintColorClassName="accent-primary" />
              </View>
              <View className="min-w-0 flex-1">
                <AnswerWords question={question} answer={said} />
              </View>
            </View>
          )}
        </QuestionSection>
      </View>
    );
  };

  return (
    <>
      {agentQuestions.length > 0 ? (
        <View className="overflow-hidden rounded-2xl border border-border bg-card">
          {agentQuestions.map((question, index) => {
            const said = answered.find((each) => each.question === question)?.answer;
            const answer = said ?? control.reply.answers[question.id];
            const setAnswer: SetAnswer = (next) => control.setAnswer(question.id, next);
            return (
              <View
                key={question.id}
                style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                className={index > 0 ? "border-border" : undefined}
              >
                {asRows ? (
                  <QuestionRow
                    environmentId={control.mailRef.environmentId}
                    mailId={control.mailRef.mailId}
                    message={message}
                    question={question}
                    answer={answer}
                    isSaid={said !== undefined}
                    disabled={isQuestionDisabled(question)}
                    setAnswer={setAnswer}
                  />
                ) : (
                  renderSection(
                    question,
                    agentQuestions.length > 1 ? `${index + 1}/${agentQuestions.length}` : null,
                    false,
                  )
                )}
              </View>
            );
          })}
        </View>
      ) : null}
      {policyQuestions.length > 0 ? (
        <View
          accessibilityLabel={policyAgentLabel}
          className="overflow-hidden rounded-2xl border border-border bg-card"
        >
          <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-subtle/60 px-4 py-2.5">
            <View className="flex-row items-center gap-1.5">
              <View accessible={false} importantForAccessibility="no-hide-descendants">
                <SymbolView name="shield" size={14} tintColorClassName="accent-icon-muted" />
              </View>
              <Text textRole="caption" className="font-t3-semibold text-foreground">
                {policyAgentLabel}
              </Text>
            </View>
            <Text textRole="caption" className="min-w-0 shrink text-foreground-muted">
              {gt`Goes to your policy thread, not ${{ agent: control.agent }}`}
            </Text>
          </View>
          {policyQuestions.map((question, index) => (
            <View
              key={question.id}
              style={{ borderTopWidth: StyleSheet.hairlineWidth }}
              className="border-border"
            >
              {renderSection(
                question,
                policyQuestions.length > 1 ? `${index + 1}/${policyQuestions.length}` : null,
                isPolicyAgentHeading(question.header, policyAgentLabel),
              )}
            </View>
          ))}
        </View>
      ) : null}
    </>
  );
}

export function AnswerWords(props: {
  readonly question: OpenMailQuestion | undefined;
  readonly answer: MailAnswer;
  readonly textRole?: "body" | "footnote";
  readonly className?: string;
}) {
  const gt = useGT();
  const said = saidAnswer(props.question, props.answer);
  const words =
    said.said === "typed"
      ? said.words
      : said.labels.length === 0
        ? gt`None of these`
        : said.labels.join(", ");
  const direction = textDirection(words);
  return (
    <Text
      selectable
      textRole={props.textRole ?? "footnote"}
      className={cn("text-foreground", props.className)}
      style={direction ? { writingDirection: direction } : undefined}
    >
      {words}
    </Text>
  );
}

function QuestionLogoIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly domain: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { data } = useEnvironmentQuery(
    mailboxEnvironment.logo({
      environmentId: props.environmentId,
      input: { mailId: props.mailId, domain: props.domain },
    }),
  );
  const iconUrl =
    data?.icon !== null && data?.icon !== undefined && data.icon.startsWith("data:image/")
      ? data.icon
      : null;
  const letter = /[a-z0-9]/i.exec(props.domain)?.[0]?.toUpperCase() ?? "?";

  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className="size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-subtle"
    >
      {iconUrl !== null && failedUrl !== iconUrl ? (
        <Image
          source={{ uri: iconUrl }}
          contentFit="contain"
          accessible={false}
          style={{ width: 18, height: 18 }}
          onError={() => setFailedUrl(iconUrl)}
        />
      ) : (
        <Text textRole="caption" className="font-t3-semibold text-foreground-muted">
          {letter}
        </Text>
      )}
    </View>
  );
}

function QuestionPictureIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly file: MailFileView | undefined;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { environmentId, mailId, file } = props;
  const resource =
    file !== undefined && file.state === "here"
      ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useImageAssetUrlState(environmentId, resource);
  const url = asset._tag === "Success" ? asset.url : null;

  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className="size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-subtle"
    >
      {url !== null && failedUrl !== url ? (
        <Image
          source={{
            uri: url,
            cacheKey: resource ? assetImageCacheKey(environmentId, resource) : undefined,
          }}
          contentFit="cover"
          cachePolicy="memory-disk"
          accessible={false}
          style={StyleSheet.absoluteFill}
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <SymbolView name="photo" size={14} tintColorClassName="accent-icon-muted" />
      )}
    </View>
  );
}

function QuestionIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly icon: OpenMailQuestion["icon"];
}) {
  const { environmentId, mailId, message, icon } = props;
  if (icon === undefined) return null;
  if ("logo" in icon) {
    return <QuestionLogoIcon environmentId={environmentId} mailId={mailId} domain={icon.logo} />;
  }
  const file = message.files.find(({ name }) => name === icon.picture);
  return <QuestionPictureIcon environmentId={environmentId} mailId={mailId} file={file} />;
}

export function QuestionPrompt(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly question: OpenMailQuestion;
  readonly textClassName: string;
  readonly containerClassName?: string | undefined;
}) {
  const gt = useGT();
  const cards = useOptionalMailCards();
  const { environmentId, mailId, message, question, textClassName, containerClassName } = props;
  const direction = textDirection(question.question);
  const card =
    cards === null || question.card === undefined
      ? undefined
      : mailCardOf(message.cards, question.card);

  const inner = (
    <>
      <QuestionIcon
        environmentId={environmentId}
        mailId={mailId}
        message={message}
        icon={question.icon}
      />
      <Text
        textRole="body"
        className={cn("min-w-0 flex-1", textClassName)}
        style={direction ? { writingDirection: direction } : undefined}
      >
        {question.question}
      </Text>
      {card !== undefined ? (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
        </View>
      ) : null}
    </>
  );

  if (card !== undefined && question.card !== undefined && cards !== null) {
    const cardId = question.card;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Preview ${{ title: card.title }}`}
        onPress={() => cards.openPreview(message.seq, cardId)}
        className={cn(
          "-mx-1.5 min-h-[36px] flex-row items-center gap-2.5 rounded-xl px-1.5 py-1 active:bg-subtle",
          containerClassName,
        )}
      >
        {inner}
      </Pressable>
    );
  }

  return <View className={cn("flex-row items-center gap-2.5", containerClassName)}>{inner}</View>;
}

function QuestionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly question: OpenMailQuestion;
  readonly answer: MailAnswer | undefined;
  readonly isSaid: boolean;
  readonly disabled: boolean;
  readonly setAnswer: SetAnswer;
}) {
  const { environmentId, mailId, message, question, answer, isSaid, disabled, setAnswer } = props;
  const { fontScale } = useWindowDimensions();
  const [containerWidth, setContainerWidth] = useState(0);
  const sendPending = useMailVoice()?.sendPending === true;
  const stackChoices = (containerWidth > 0 && containerWidth < 340) || fontScale >= 1.3;
  const locked = disabled || isSaid || sendPending;

  return (
    <View
      onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}
      className={cn(
        "px-4 py-3",
        stackChoices ? "gap-2.5" : "flex-row items-center justify-between gap-3",
      )}
    >
      <QuestionPrompt
        environmentId={environmentId}
        mailId={mailId}
        message={message}
        question={question}
        textClassName="font-t3-medium text-foreground"
        containerClassName={stackChoices ? undefined : "min-w-0 flex-1"}
      />
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={question.question}
        className={cn(
          "flex-row overflow-hidden rounded-xl border border-border bg-subtle",
          stackChoices ? "self-start" : "shrink-0",
        )}
      >
        {question.options.map((option, index) => {
          const value = mailOptionValue(option);
          const selected = isPicked(answer, value);
          return (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ selected, disabled: locked }}
              disabled={locked}
              onPress={() => setAnswer(selected ? null : { picked: [value] })}
              style={index > 0 ? { borderLeftWidth: StyleSheet.hairlineWidth } : undefined}
              className={cn(
                "min-h-[36px] min-w-[56px] items-center justify-center px-3 py-1.5",
                index > 0 && "border-border",
                selected ? "bg-primary" : "bg-transparent active:bg-subtle-strong",
                locked && !selected && "opacity-45",
              )}
            >
              <Text
                textRole="footnote"
                numberOfLines={1}
                className={cn(
                  "font-t3-medium",
                  selected ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function QuestionSection(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly question: OpenMailQuestion;
  readonly place: string | null;
  readonly omitHeader?: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { environmentId, mailId, message, question, place, omitHeader = false, children } = props;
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

  return (
    <View className="px-4 py-3.5">
      {showMeta ? (
        <View className="flex-row items-baseline justify-between gap-3">
          {heading === null ? (
            <View className="flex-1" />
          ) : (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="min-w-0 flex-1 text-foreground-muted"
            >
              {heading}
            </Text>
          )}
          {place === null ? null : (
            <Text
              textRole="caption"
              numberOfLines={1}
              className="shrink-0 tabular-nums text-foreground-muted"
            >
              {place}
            </Text>
          )}
        </View>
      ) : null}
      <QuestionPrompt
        environmentId={environmentId}
        mailId={mailId}
        message={message}
        question={question}
        textClassName="font-t3-semibold text-foreground"
        containerClassName={showMeta ? "mt-1.5" : undefined}
      />
      {children}
    </View>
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
  return [
    ...options,
    {
      key: "none-of-these",
      label: noneOfThese,
      isChosen: isNoneOfThese(answer),
      toggled: () => toggleNoneOfThese(answer),
    },
  ];
}

function CheckboxIndicator(props: { readonly checked: boolean }) {
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className={cn(
        "size-5 items-center justify-center rounded-md border",
        props.checked ? "border-primary bg-primary" : "border-border-strong bg-transparent",
      )}
    >
      {props.checked ? (
        <SymbolView
          name="checkmark"
          size={12}
          weight="bold"
          tintColorClassName="accent-primary-foreground"
        />
      ) : null}
    </View>
  );
}

export function OpenQuestion(props: {
  readonly asked: AskedInMail;
  readonly answer: MailAnswer | undefined;
  readonly disabled: boolean;
  readonly setAnswer: SetAnswer;
  readonly onReveal?: (() => void) | undefined;
}) {
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const sendPending = useMailVoice()?.sendPending === true;
  const { asked, answer, disabled, setAnswer, onReveal } = props;
  const { question } = asked;
  const choices = choicesOf(question, answer, gt`None of these`);
  const multi = question.multiSelect === true;
  const choiceDisabled = disabled || sendPending;

  return (
    <View className="mt-2 gap-1">
      {choices.length > 0 ? (
        <View
          accessibilityRole={multi ? "none" : "radiogroup"}
          accessibilityLabel={question.question}
          className="-mx-2 gap-0.5"
        >
          {choices.map(({ key, label, description, preview, isChosen, toggled }) => {
            const labelDirection = textDirection(label);
            const descriptionDirection =
              description === undefined ? undefined : textDirection(description);
            return (
              <View key={key}>
                <Pressable
                  accessibilityRole={multi ? "checkbox" : "radio"}
                  accessibilityLabel={
                    description === undefined ? label : `${label}. ${description}`
                  }
                  accessibilityState={
                    multi
                      ? { checked: isChosen, disabled: choiceDisabled }
                      : { selected: isChosen, disabled: choiceDisabled }
                  }
                  disabled={choiceDisabled}
                  onPress={() => {
                    setSpokenWordsAside(asked);
                    setAnswer(toggled());
                  }}
                  className={cn(
                    "min-h-[44px] flex-row items-start gap-3 rounded-xl px-2 py-2 active:bg-subtle/70",
                    choiceDisabled && "opacity-50",
                  )}
                >
                  <View className="pt-0.5">
                    {multi ? (
                      <CheckboxIndicator checked={isChosen} />
                    ) : (
                      <RadioIndicator selected={isChosen} />
                    )}
                  </View>
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      textRole="body"
                      className={cn(
                        "font-t3-medium",
                        isChosen ? "text-foreground" : "text-foreground/80",
                      )}
                      style={labelDirection ? { writingDirection: labelDirection } : undefined}
                    >
                      {label}
                    </Text>
                    {description === undefined ? null : (
                      <Text
                        textRole="footnote"
                        className="text-foreground-muted"
                        style={
                          descriptionDirection
                            ? { writingDirection: descriptionDirection }
                            : undefined
                        }
                      >
                        {description}
                      </Text>
                    )}
                  </View>
                </Pressable>
                {preview ? (
                  <View className="pb-2 pl-10 pr-2">
                    <SelectableMarkdownText
                      markdown={preview}
                      preserveSoftBreaks
                      textStyle={markdownStyles.nativeTextStyle}
                      onLinkPress={(href) => void tryOpenWebLink(href, "markdown-link")}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {picksTooFew(question, answer) ? (
        <Text
          textRole="caption"
          accessibilityLiveRegion="polite"
          className="mt-1 text-warning-foreground"
        >
          {gt`Pick at least ${{ count: question.minSelections ?? 1 }}, or none of these.`}
        </Text>
      ) : null}
      {question.allowCustomAnswer === true ? (
        <MailAnswerField
          asked={asked}
          answer={answer}
          disabled={disabled}
          setAnswer={setAnswer}
          onReveal={onReveal}
        />
      ) : null}
    </View>
  );
}
