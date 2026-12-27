import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailMachine } from "@t3tools/client-runtime/state/mailbox";
import {
  isSingleInlineRowQuestion,
  offeredBundleRowActions,
} from "@t3tools/client-runtime/state/mailBundle";
import {
  canAnswerMailQuestion,
  isPolicyAgentQuestion,
  isPicked,
  mailOptionValue,
} from "@t3tools/client-runtime/state/mailQuestions";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_REPLY_MAX_CHARS,
  mailCardOf,
  mailCombinedAnswers,
  type MailCard,
  type MailComment,
  type MailId,
  mailOpenAsks,
  type MailProjectIcon,
  type MailReply,
  type OpenMailQuestion,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react-native";
import { memo, useEffect, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type TextInputInstance,
  type ViewInstance,
} from "react-native";

import { RelativeTime } from "../../../components/RelativeTime";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import {
  pickComposerFiles,
  pickComposerMedia,
  type ComposerMediaSource,
} from "../../../lib/composerImages";
import { useStableCallback } from "../../../lib/useStableCallback";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { ComposerAttachmentButton } from "../../threads/ComposerAttachmentButton";
import { MailCardPresetIcon } from "../cards/MailCardPreview";
import { findMailCardForComment, useOptionalMailCards } from "../cards/MailCardsContext";
import { MailCardsProvider } from "../cards/MailCardsProvider";
import { MailCommentEditorsProvider, useMailCommentSettlement } from "../mailCommentEditor";
import { toUploadFiles } from "../MailComposer";
import { DeliveryWaitLine, mailDeliveryWaits, MailUserMessage } from "../MailConversation";
import { useSetSpokenWordsAside } from "../mailDictation";
import { registerMailDraftEditor, saveMailDraft } from "../mailDraft";
import { MailIcon } from "../MailIcon";
import { useMailPins } from "../MailPins";
import { MailPinsProvider } from "../MailPinsProvider";
import { isPolicyAgentHeading, OpenQuestion, QuestionSection } from "../MailQuestions";
import { MailText } from "../MailText";
import { MailTextCommentsProvider, useMailTextComments } from "../MailTextComments";
import { beginMailUploadPrep } from "../mailUploads";
import { useMailVoice } from "../MailVoice";
import type { BundleRowActions, BundleRowState } from "./useMailBundle";

interface MailBundleItemRowProps {
  readonly environmentId: EnvironmentId;
  readonly row: BundleRowState;
  readonly icon: MailProjectIcon | null | undefined;
  readonly actions: BundleRowActions;
  readonly canReply: boolean;
  readonly sending: boolean;
  readonly hasLoadedOnce: boolean;
  readonly isExpanded: boolean;
  readonly isCommenting: boolean;
  readonly isBlockerRow: boolean;
  readonly pendingComment: MailComment | null;
  readonly rowWidth: number;
  readonly scrollToElement: (node: ViewInstance) => void;
  readonly onFocusInputNode?:
    | ((note: ViewInstance | null, row?: ViewInstance | null) => void)
    | undefined;
  readonly onScrollToQuestion?: ((mailId: MailId, questionId: string) => void) | undefined;
  readonly onRegisterNode: (mailId: MailId, node: ViewInstance | null) => void;
  readonly onRegisterQuestionNode: (
    mailId: MailId,
    questionId: string,
    node: ViewInstance | null,
  ) => void;
}

function sameMailReply(prev: MailReply, next: MailReply): boolean {
  if (prev === next) return true;
  if (prev.text !== next.text || prev.files !== next.files || prev.comments !== next.comments) {
    return false;
  }
  if (prev.answers === next.answers) return true;
  const prevKeys = Object.keys(prev.answers);
  const nextKeys = Object.keys(next.answers);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (!Equal.equals(prev.answers[key], next.answers[key])) return false;
  }
  return true;
}

function areBundleRowPropsEqual(
  prev: MailBundleItemRowProps,
  next: MailBundleItemRowProps,
): boolean {
  return (
    prev.environmentId === next.environmentId &&
    prev.icon === next.icon &&
    prev.actions === next.actions &&
    prev.canReply === next.canReply &&
    prev.sending === next.sending &&
    prev.hasLoadedOnce === next.hasLoadedOnce &&
    prev.isExpanded === next.isExpanded &&
    prev.isCommenting === next.isCommenting &&
    prev.isBlockerRow === next.isBlockerRow &&
    prev.pendingComment === next.pendingComment &&
    prev.rowWidth === next.rowWidth &&
    prev.scrollToElement === next.scrollToElement &&
    prev.onFocusInputNode === next.onFocusInputNode &&
    prev.onScrollToQuestion === next.onScrollToQuestion &&
    prev.onRegisterNode === next.onRegisterNode &&
    prev.onRegisterQuestionNode === next.onRegisterQuestionNode &&
    prev.row.index === next.row.index &&
    prev.row.summary === next.row.summary &&
    prev.row.detail === next.row.detail &&
    prev.row.isLoading === next.row.isLoading &&
    prev.row.hasError === next.row.hasError &&
    prev.row.seen === next.row.seen &&
    prev.row.waitingCount === next.row.waitingCount &&
    prev.row.usersTurn === next.row.usersTurn &&
    sameMailReply(prev.row.draft, next.row.draft) &&
    prev.row.action?.id === next.row.action?.id &&
    prev.row.action?.label === next.row.action?.label &&
    prev.row.note === next.row.note &&
    prev.row.noteLimitError === next.row.noteLimitError &&
    prev.row.uploads === next.row.uploads
  );
}

export const MailBundleItemRow = memo(function MailBundleItemRow(props: MailBundleItemRowProps) {
  const {
    environmentId,
    row,
    icon,
    actions,
    canReply,
    sending,
    hasLoadedOnce,
    isExpanded,
    isCommenting,
    isBlockerRow,
    pendingComment,
    rowWidth,
    scrollToElement,
    onFocusInputNode,
    onScrollToQuestion,
    onRegisterNode,
    onRegisterQuestionNode,
  } = props;
  const mailId = row.summary.id;
  const mailRef = { environmentId, mailId };
  const rowNodeRef = useRef<ViewInstance | null>(null);
  const sendPending = useMailVoice()?.sendPending === true;
  const editingLocked = sending || sendPending;
  const canComment = canReply && !editingLocked;

  const updateRowDraft = (update: (reply: MailReply) => MailReply): boolean => {
    if (editingLocked) return false;
    return actions.changeRowDraft(mailId, update);
  };

  const flushDraft = () => {
    void saveMailDraft(mailRef);
  };

  const registerDraftEditor = (flush: () => void) => registerMailDraftEditor(mailRef, flush);

  const content = (
    <BundleItemRowContent
      environmentId={environmentId}
      row={row}
      icon={icon}
      actions={actions}
      canReply={canReply}
      sending={sending}
      hasLoadedOnce={hasLoadedOnce}
      isExpanded={isExpanded}
      isCommenting={isCommenting}
      rowWidth={rowWidth}
      rowNodeRef={rowNodeRef}
      onFocusInputNode={onFocusInputNode}
      onScrollToQuestion={onScrollToQuestion}
      onRegisterQuestionNode={onRegisterQuestionNode}
    />
  );

  return (
    <View
      ref={(node) => {
        rowNodeRef.current = node;
        onRegisterNode(mailId, node);
      }}
      collapsable={false}
      className={cn(isBlockerRow && "bg-danger/45")}
    >
      {row.detail !== null ? (
        <MailCommentEditorsProvider mailId={mailId} sending={editingLocked}>
          <MailPinsProvider
            mailRef={mailRef}
            machine={mailMachine(row.detail.origin)}
            messages={row.shownMessages}
            comments={row.draft.comments}
            canComment={canComment}
            sending={editingLocked}
            onChange={updateRowDraft}
            onFlushDraft={flushDraft}
            onRegisterEditor={registerDraftEditor}
          >
            <MailTextCommentsProvider
              mailId={mailId}
              messages={row.shownMessages}
              comments={row.draft.comments}
              canComment={canComment}
              sending={editingLocked}
              onChange={updateRowDraft}
              onFlushDraft={flushDraft}
              onRegisterEditor={registerDraftEditor}
              scrollToElement={scrollToElement}
            >
              <MailCardsProvider
                mail={row.detail}
                mailRef={mailRef}
                machine={mailMachine(row.detail.origin)}
                messages={row.shownMessages}
                comments={row.draft.comments}
                canComment={canComment}
                sending={editingLocked}
                onChange={updateRowDraft}
                onFlushDraft={flushDraft}
                onRegisterEditor={registerDraftEditor}
              >
                <RowCommentBridge
                  mailId={mailId}
                  isExpanded={isExpanded}
                  pendingComment={pendingComment}
                  actions={actions}
                />
                {content}
              </MailCardsProvider>
            </MailTextCommentsProvider>
          </MailPinsProvider>
        </MailCommentEditorsProvider>
      ) : (
        content
      )}
    </View>
  );
}, areBundleRowPropsEqual);

function BundleItemRowContent(props: {
  readonly environmentId: EnvironmentId;
  readonly row: BundleRowState;
  readonly icon: MailProjectIcon | null | undefined;
  readonly actions: BundleRowActions;
  readonly canReply: boolean;
  readonly sending: boolean;
  readonly hasLoadedOnce: boolean;
  readonly isExpanded: boolean;
  readonly isCommenting: boolean;
  readonly rowWidth: number;
  readonly rowNodeRef: { readonly current: ViewInstance | null };
  readonly onFocusInputNode?:
    | ((note: ViewInstance | null, row?: ViewInstance | null) => void)
    | undefined;
  readonly onScrollToQuestion?: ((mailId: MailId, questionId: string) => void) | undefined;
  readonly onRegisterQuestionNode: (
    mailId: MailId,
    questionId: string,
    node: ViewInstance | null,
  ) => void;
}) {
  const gt = useGT();
  const { fontScale } = useWindowDimensions();
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const commentInputRef = useRef<TextInputInstance>(null);
  const noteContainerRef = useRef<ViewInstance>(null);
  const [showOriginal, setShowOriginal] = useState(false);

  const {
    environmentId,
    row,
    icon,
    actions,
    canReply,
    sending,
    hasLoadedOnce,
    isExpanded,
    isCommenting,
    rowWidth,
    rowNodeRef,
    onFocusInputNode,
    onScrollToQuestion,
    onRegisterQuestionNode,
  } = props;
  const mailId = row.summary.id;
  const sendPending = useMailVoice()?.sendPending === true;
  const locked = !canReply || sending;
  const disabled = locked || sendPending || !row.usersTurn;
  const { presentation } = useEnvironmentPresentation(environmentId);
  const maxUploadBytes =
    presentation?.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes ??
    PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  const supportsFiles =
    presentation?.serverConfig?.environment.capabilities.fileAttachments !== undefined;
  const isQuestionDisabled = (question: OpenMailQuestion) =>
    locked || row.detail === null || !canAnswerMailQuestion(row.detail, question);
  const canShowOriginal = row.detail?.written != null;
  const showingOriginal = showOriginal && canShowOriginal;

  const agentQuestions = row.openQuestions.filter((question) => !isPolicyAgentQuestion(question));
  const policyQuestions = row.openQuestions.filter(isPolicyAgentQuestion);
  const inlineQuestion = isSingleInlineRowQuestion(agentQuestions) ? agentQuestions[0]! : null;
  const complexAgentQuestions = inlineQuestion === null ? agentQuestions : [];
  const openAsks = row.usersTurn ? mailOpenAsks(row.shownMessages) : null;
  const combinedChoices = openAsks?.combined ?? [];
  const offeredActions =
    row.detail === null
      ? []
      : offeredBundleRowActions(row.detail, row.shownMessages, row.openQuestions);
  const deliveryWaits = mailDeliveryWaits(row.shownMessages);

  const messageForQuestion = (questionId: string): AgentMailMessage | undefined =>
    row.shownMessages.findLast(
      (message): message is AgentMailMessage =>
        message.by === "agent" &&
        message.questions?.some((question) => question.id === questionId) === true,
    );

  const inlineMessage = inlineQuestion === null ? undefined : messageForQuestion(inlineQuestion.id);
  const inlineCard =
    inlineQuestion?.card === undefined || inlineMessage === undefined
      ? undefined
      : mailCardOf(inlineMessage.cards, inlineQuestion.card);

  const mailTitle = showingOriginal
    ? row.detail.originalTitle
    : (row.detail?.title ?? row.summary.title);
  const title = inlineQuestion ? inlineQuestion.question : mailTitle;
  const titleDir = textDirection(title);
  const mailTitleDir = textDirection(mailTitle);
  const showNote = row.note !== "" || isCommenting;
  const noteDisabled = disabled || !hasLoadedOnce || row.detail === null;
  const attachDisabled = disabled || row.detail === null;
  const attachLabel = gt`Attach file for ${{ agent: row.agent }}`;
  const hasRowNoteOrComments = row.note !== "" || row.draft.comments.length > 0;
  const hasRowFiles = filesWithoutMarkedCopies(row.draft).length > 0 || row.uploads.length > 0;
  const policyAgentLabel = gt`Policy agent`;
  const stackControls =
    (rowWidth > 0 && rowWidth < (inlineQuestion !== null ? 420 : 300)) ||
    fontScale >= 1.3 ||
    (inlineCard !== undefined && inlineQuestion !== null);

  const handlePickMedia = (source: ComposerMediaSource): Promise<void> => {
    let releasePrep: (() => void) | null = null;
    return pickComposerMedia({
      source,
      existingCount: row.draft.files.length + row.uploads.length,
      maxVideoBytes: supportsFiles ? maxUploadBytes : undefined,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep({ environmentId, mailId }, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.attachments);
        if (ready.length > 0) actions.addRowFiles(mailId, ready, picked.error);
        else if (picked.error) actions.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  const handlePickFiles = (): Promise<void> => {
    let releasePrep: (() => void) | null = null;
    return pickComposerFiles({
      existingCount: row.draft.files.length + row.uploads.length,
      maxBytes: maxUploadBytes,
      onSelectionPicked: (count) => {
        releasePrep = beginMailUploadPrep({ environmentId, mailId }, count);
      },
    })
      .then((picked) => {
        const ready = toUploadFiles(picked.files);
        if (ready.length > 0) actions.addRowFiles(mailId, ready, picked.error);
        else if (picked.error) actions.setNoticeError(picked.error);
      })
      .finally(() => {
        releasePrep?.();
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the per-row note input when toggled open
  useEffect(() => {
    if (!isCommenting) return;
    commentInputRef.current?.focus();
  }, [isCommenting]);

  const firstMessage = row.shownMessages[0];
  const laterMessages = row.shownMessages.slice(1);

  return (
    <View>
      <View
        className={cn(
          "px-4 py-3",
          stackControls ? "gap-2.5" : "flex-row items-center justify-between gap-3",
        )}
      >
        <View className={cn("flex-row items-center gap-3", !stackControls && "min-w-0 flex-1")}>
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            className="size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-screen"
          >
            <MailIcon icon={icon} origin={row.summary.origin} size={20} />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${title}, ${row.agent}`}
            accessibilityState={{ expanded: isExpanded }}
            onPress={() => actions.toggleExpanded(mailId)}
            className="min-w-0 flex-1 gap-0.5 py-0.5 active:opacity-75"
          >
            <View className="flex-row items-center gap-1.5">
              <Text
                textRole="body"
                className="min-w-0 shrink font-t3-medium text-foreground"
                style={titleDir ? { writingDirection: titleDir } : undefined}
              >
                {title}
              </Text>
              <View accessible={false} importantForAccessibility="no-hide-descendants">
                <SymbolView
                  name={isExpanded ? "chevron.up" : "chevron.down"}
                  size={12}
                  tintColorClassName="accent-icon-muted"
                />
              </View>
            </View>
            <View className="flex-row flex-wrap items-center gap-1.5">
              <Text textRole="caption" numberOfLines={1} className="shrink text-foreground-muted">
                {row.agent}
              </Text>
              {row.waitingCount > 0 ? (
                <View className="rounded-md bg-warning/20 px-1.5 py-0.5">
                  <Text
                    textRole="caption"
                    numberOfLines={1}
                    className="font-t3-medium text-warning-foreground"
                  >
                    <T>New message</T>
                  </Text>
                </View>
              ) : null}
            </View>
          </Pressable>
        </View>

        <View
          className={cn(
            "flex-row flex-wrap items-center gap-1.5",
            stackControls ? "self-end" : "shrink-0",
          )}
        >
          {row.isLoading ? (
            <View
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={gt`Loading`}
              className="h-9 w-20 rounded-xl bg-subtle-strong"
            />
          ) : row.hasError ? (
            <View className="flex-row items-center gap-2">
              <Text textRole="caption" className="text-foreground-muted">
                <T>Couldn't load</T>
              </Text>
              <Button
                label={gt`Retry`}
                size="compact"
                tone="secondary"
                onPress={() => actions.refreshMail(mailId)}
              />
            </View>
          ) : (
            <>
              {inlineCard !== undefined &&
              inlineQuestion?.card !== undefined &&
              inlineMessage !== undefined ? (
                <InlineCardChip
                  seq={inlineMessage.seq}
                  cardId={inlineQuestion.card}
                  card={inlineCard}
                />
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Comment for ${{ agent: row.agent }}`}
                accessibilityState={{ selected: showNote, disabled: noteDisabled }}
                disabled={noteDisabled}
                hitSlop={4}
                onPress={() => {
                  if (row.note !== "") {
                    commentInputRef.current?.focus();
                    return;
                  }
                  actions.setCommenting(mailId, !isCommenting);
                }}
                className={cn(
                  "size-9 items-center justify-center rounded-xl border",
                  hasRowNoteOrComments || isCommenting
                    ? "border-primary/40 bg-primary/10"
                    : "border-transparent bg-transparent active:bg-subtle",
                  noteDisabled && "opacity-45",
                )}
              >
                <SymbolView
                  name="bubble.left"
                  size={15}
                  tintColorClassName={
                    hasRowNoteOrComments || isCommenting ? "accent-primary" : "accent-icon-muted"
                  }
                />
              </Pressable>
              <ComposerAttachmentButton
                accessibilityLabel={attachLabel}
                disabled={attachDisabled}
                supportsFiles={supportsFiles}
                onPickMedia={handlePickMedia}
                onPickFiles={handlePickFiles}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={attachLabel}
                  accessibilityState={{ selected: hasRowFiles, disabled: attachDisabled }}
                  disabled={attachDisabled}
                  hitSlop={4}
                  className={cn(
                    "size-9 items-center justify-center rounded-xl border",
                    hasRowFiles
                      ? "border-primary/40 bg-primary/10"
                      : "border-transparent bg-transparent active:bg-subtle",
                    attachDisabled && "opacity-45",
                  )}
                >
                  <SymbolView
                    name="paperclip"
                    size={15}
                    tintColorClassName={hasRowFiles ? "accent-primary" : "accent-icon-muted"}
                  />
                </Pressable>
              </ComposerAttachmentButton>
              {inlineQuestion !== null ? (
                <View
                  ref={(node) => onRegisterQuestionNode(mailId, inlineQuestion.id, node)}
                  collapsable={false}
                  accessibilityRole="radiogroup"
                  accessibilityLabel={inlineQuestion.question}
                  className="flex-row overflow-hidden rounded-xl border border-border bg-subtle"
                >
                  {inlineQuestion.options.map((option, index) => {
                    const value = mailOptionValue(option);
                    const selected = isPicked(row.draft.answers[inlineQuestion.id], value);
                    const choiceDisabled = isQuestionDisabled(inlineQuestion) || sendPending;
                    return (
                      <Pressable
                        key={value}
                        accessibilityRole="radio"
                        accessibilityLabel={option.label}
                        accessibilityState={{ selected, disabled: choiceDisabled }}
                        disabled={choiceDisabled}
                        onPress={() =>
                          actions.setRowAnswer(
                            mailId,
                            inlineQuestion.id,
                            selected ? null : { picked: [value] },
                          )
                        }
                        style={
                          index > 0 ? { borderLeftWidth: StyleSheet.hairlineWidth } : undefined
                        }
                        className={cn(
                          "min-h-[36px] min-w-[56px] items-center justify-center px-3 py-1.5",
                          index > 0 && "border-border",
                          selected ? "bg-primary" : "bg-transparent active:bg-subtle-strong",
                          choiceDisabled && !selected && "opacity-45",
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
              ) : null}
            </>
          )}
        </View>
      </View>

      {!isExpanded && deliveryWaits.length > 0 ? (
        <View
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="gap-1 border-border bg-subtle/40 px-4 py-2"
        >
          {deliveryWaits.map(({ id, wait, forPolicyAgent }) => (
            <DeliveryWaitLine
              key={`${id}:${forPolicyAgent ? "policy" : "agent"}`}
              environmentId={environmentId}
              wait={wait}
              forPolicyAgent={forPolicyAgent}
              align="start"
            />
          ))}
        </View>
      ) : null}

      {showNote ? (
        <View ref={noteContainerRef} collapsable={false} className="gap-1 px-4 pb-3">
          <View className="flex-row items-center gap-2">
            <TextInput
              ref={commentInputRef}
              multiline
              maxLength={MAIL_REPLY_MAX_CHARS}
              editable={!noteDisabled}
              accessibilityLabel={gt`Note for ${{ agent: row.agent }}`}
              placeholder={gt`Note for ${{ agent: row.agent }} only…`}
              placeholderTextColorClassName="accent-placeholder"
              selectionColorClassName="accent-focus/32"
              cursorColorClassName="accent-focus"
              selectionHandleColorClassName="accent-focus"
              value={row.note}
              onFocus={() => onFocusInputNode?.(noteContainerRef.current, rowNodeRef.current)}
              onBlur={() => onFocusInputNode?.(null)}
              onChangeText={(value) => actions.setRowNote(mailId, value)}
              className={cn(
                "min-h-[40px] flex-1 rounded-xl border border-border bg-screen px-3 py-2 text-sm text-foreground",
                noteDisabled && "opacity-60",
              )}
            />
            {row.note !== "" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove note for ${{ agent: row.agent }}`}
                accessibilityState={{ disabled: noteDisabled }}
                disabled={noteDisabled}
                hitSlop={6}
                onPress={() => {
                  actions.setRowNote(mailId, "");
                  actions.setCommenting(mailId, false);
                }}
                className="size-8 items-center justify-center rounded-full active:bg-subtle"
              >
                <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
              </Pressable>
            ) : null}
          </View>
          {row.noteLimitError !== null ? (
            <Text
              textRole="caption"
              accessibilityLiveRegion="polite"
              className="text-danger-foreground"
            >
              {row.noteLimitError}
            </Text>
          ) : null}
        </View>
      ) : null}

      {combinedChoices.length > 0 ? (
        <View
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="flex-row flex-wrap gap-1.5 border-border px-4 py-2.5"
        >
          {combinedChoices.map((choice) => {
            const answers = mailCombinedAnswers(choice);
            const entries = Object.entries(answers);
            const choiceKey = `${choice.label}:${entries
              .map(([questionId, value]) => `${questionId}=${JSON.stringify(value)}`)
              .join("&")}`;
            const selected =
              entries.length > 0 &&
              entries.every(([questionId, value]) =>
                Equal.equals(row.draft.answers[questionId], value),
              );
            return (
              <Pressable
                key={choiceKey}
                accessibilityRole="button"
                accessibilityLabel={choice.label}
                accessibilityState={{ selected, disabled }}
                disabled={disabled}
                onPress={() => {
                  for (const questionId of Object.keys(answers)) {
                    const question = row.openQuestions.find((each) => each.id === questionId);
                    const message = messageForQuestion(questionId);
                    if (question !== undefined && message !== undefined) {
                      setSpokenWordsAside({
                        mailRef: { environmentId, mailId },
                        mailTitle,
                        seq: message.seq,
                        question,
                      });
                    }
                  }
                  actions.toggleRowCombined(mailId, answers);
                }}
                className={cn(
                  "min-h-[34px] justify-center rounded-xl border px-3 py-1.5 active:opacity-75",
                  selected ? "border-primary/40 bg-primary/10" : "border-border bg-screen",
                  disabled && "opacity-45",
                )}
              >
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className={cn(
                    "font-t3-medium",
                    selected ? "text-primary-text" : "text-foreground",
                  )}
                >
                  {choice.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {complexAgentQuestions.length > 0 ? (
        <View style={{ borderTopWidth: StyleSheet.hairlineWidth }} className="border-border">
          {complexAgentQuestions.map((question, index) => {
            const message = messageForQuestion(question.id);
            if (message === undefined) return null;
            return (
              <View
                key={question.id}
                ref={(node) => onRegisterQuestionNode(mailId, question.id, node)}
                collapsable={false}
                style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                className={index > 0 ? "border-border" : undefined}
              >
                <QuestionSection
                  environmentId={environmentId}
                  mailId={mailId}
                  message={message}
                  question={question}
                  place={
                    complexAgentQuestions.length > 1
                      ? `${index + 1}/${complexAgentQuestions.length}`
                      : null
                  }
                >
                  <OpenQuestion
                    asked={{
                      mailRef: { environmentId, mailId },
                      mailTitle,
                      seq: message.seq,
                      question,
                    }}
                    answer={row.draft.answers[question.id]}
                    disabled={isQuestionDisabled(question)}
                    setAnswer={(next) => actions.setRowAnswer(mailId, question.id, next)}
                    onReveal={
                      onScrollToQuestion ? () => onScrollToQuestion(mailId, question.id) : undefined
                    }
                  />
                </QuestionSection>
              </View>
            );
          })}
        </View>
      ) : null}

      {policyQuestions.length > 0 ? (
        <View
          accessibilityLabel={policyAgentLabel}
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="border-border"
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
              {gt`Goes to your policy thread, not ${{ agent: row.agent }}`}
            </Text>
          </View>
          {policyQuestions.map((question, index) => {
            const message = messageForQuestion(question.id);
            if (message === undefined) return null;
            return (
              <View
                key={question.id}
                ref={(node) => onRegisterQuestionNode(mailId, question.id, node)}
                collapsable={false}
                style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                className="border-border"
              >
                <QuestionSection
                  environmentId={environmentId}
                  mailId={mailId}
                  message={message}
                  question={question}
                  place={
                    policyQuestions.length > 1 ? `${index + 1}/${policyQuestions.length}` : null
                  }
                  omitHeader={isPolicyAgentHeading(question.header, policyAgentLabel)}
                >
                  <OpenQuestion
                    asked={{
                      mailRef: { environmentId, mailId },
                      mailTitle,
                      seq: message.seq,
                      question,
                    }}
                    answer={row.draft.answers[question.id]}
                    disabled={isQuestionDisabled(question)}
                    setAnswer={(next) => actions.setRowAnswer(mailId, question.id, next)}
                    onReveal={
                      onScrollToQuestion ? () => onScrollToQuestion(mailId, question.id) : undefined
                    }
                  />
                </QuestionSection>
              </View>
            );
          })}
        </View>
      ) : null}

      {offeredActions.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5 px-4 pb-3">
          {offeredActions.map((action) => {
            const selected = row.action?.id === action.id && row.action.label === action.label;
            return (
              <Pressable
                key={action.id}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                accessibilityState={{ selected, disabled }}
                disabled={disabled}
                onPress={() =>
                  actions.setRowAction(
                    mailId,
                    selected ? undefined : { id: action.id, label: action.label },
                  )
                }
                className={cn(
                  "min-h-[34px] justify-center rounded-xl border px-3 py-1.5 active:opacity-75",
                  selected ? "border-primary/40 bg-primary/10" : "border-border bg-screen",
                  disabled && "opacity-45",
                )}
              >
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className={cn(
                    "font-t3-medium",
                    selected ? "text-primary-text" : "text-foreground",
                  )}
                >
                  {action.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {isExpanded && row.detail !== null
        ? (() => {
            const detail = row.detail;
            return (
              <View
                style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                className="gap-3 border-border bg-screen/60 px-4 py-3"
              >
                {showingOriginal ? (
                  <View className="flex-row flex-wrap items-center justify-between gap-2">
                    <View className="flex-row items-center gap-1.5">
                      <SymbolView
                        name="doc.text"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Showing original message</T>
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowOriginal(false)}
                      hitSlop={6}
                    >
                      <Text textRole="caption" className="font-t3-semibold text-primary-text">
                        <T>View summarized message</T>
                      </Text>
                    </Pressable>
                  </View>
                ) : canShowOriginal ? (
                  <View className="flex-row justify-end">
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setShowOriginal(true)}
                      hitSlop={6}
                      className="flex-row items-center gap-1.5 active:opacity-70"
                    >
                      <SymbolView
                        name="doc.text"
                        size={14}
                        tintColorClassName="accent-icon-muted"
                      />
                      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                        <T>Original message</T>
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {inlineQuestion !== null && mailTitle !== inlineQuestion.question ? (
                  <Text
                    textRole="caption"
                    className="font-t3-medium text-foreground-muted"
                    style={mailTitleDir ? { writingDirection: mailTitleDir } : undefined}
                  >
                    {mailTitle}
                  </Text>
                ) : null}

                {firstMessage?.by === "agent" ? (
                  <MailText
                    message={firstMessage}
                    text={
                      showingOriginal || detail.written === null
                        ? firstMessage.body
                        : detail.written.message
                    }
                  />
                ) : null}

                {laterMessages.map((message) =>
                  message.by === "agent" ? (
                    <View
                      key={message.id}
                      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                      className="gap-1.5 border-border pt-3"
                    >
                      <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                        {row.agent}
                        {" · "}
                        <RelativeTime timestamp={message.at} />
                      </Text>
                      <MailText message={message} />
                    </View>
                  ) : (
                    <View
                      key={message.id}
                      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
                      className="border-border pt-3"
                    >
                      <MailUserMessage
                        mailRef={{ environmentId, mailId }}
                        messages={row.shownMessages}
                        agent={row.agent}
                        canReply={canReply}
                        message={message}
                        machine={mailMachine(detail.origin)}
                        canUndo={false}
                      />
                    </View>
                  ),
                )}

                {row.waitingCount > 0 ? (
                  <View className="self-start">
                    <Button
                      label={gt`${{ agent: row.agent }} wrote`}
                      size="compact"
                      tone="secondary"
                      onPress={() => actions.showRowWaiting(mailId)}
                    />
                  </View>
                ) : null}
              </View>
            );
          })()
        : null}
    </View>
  );
}

function InlineCardChip(props: {
  readonly seq: number;
  readonly cardId: string;
  readonly card: MailCard;
}) {
  const gt = useGT();
  const cards = useOptionalMailCards();
  if (cards === null) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Preview ${{ title: props.card.title }}`}
      onPress={() => cards.openPreview(props.seq, props.cardId)}
      className="min-h-[34px] max-w-[160px] flex-row items-center gap-1.5 rounded-xl border border-border bg-screen px-2.5 py-1 active:bg-subtle"
    >
      <MailCardPresetIcon card={props.card} size={13} />
      <Text textRole="caption" numberOfLines={1} className="shrink font-t3-medium text-foreground">
        {props.card.title}
      </Text>
    </Pressable>
  );
}

function RowCommentBridge(props: {
  readonly mailId: MailId;
  readonly isExpanded: boolean;
  readonly pendingComment: MailComment | null;
  readonly actions: BundleRowActions;
}) {
  const { mailId, isExpanded, pendingComment, actions } = props;
  const settlement = useMailCommentSettlement();
  const pins = useMailPins();
  const textComments = useMailTextComments();
  const cards = useOptionalMailCards();

  const settle = useStableCallback(() => settlement.settleBeforeSend());
  const hasPending = useStableCallback(() => settlement.hasPendingComment);
  const openText = useStableCallback((commentId: string) => textComments.openComment(commentId));
  const openCardComment = useStableCallback((comment: MailComment): boolean => {
    if (comment.on.what === "picture") {
      pins.open(comment.seq, comment.on.file, comment.id);
      return true;
    }
    if (cards === null) return false;
    const target = findMailCardForComment(cards.messages, comment);
    if (target === null) return false;
    cards.openFull(comment.seq, target.cardId, target.focus);
    return true;
  });

  const register = useStableCallback((present: boolean) => {
    actions.registerRowBridge(
      mailId,
      present
        ? {
            settleBeforeSend: settle,
            hasPendingComment: hasPending,
            openTextComment: openText,
            openCardComment,
          }
        : null,
    );
  });

  const syncPending = useStableCallback(() => {
    actions.syncPendingRowComment();
  });

  const consumePending = useStableCallback(() => {
    if (!isExpanded) return;
    const comment = actions.consumePendingRowComment(mailId);
    if (comment === null) return;
    if (openCardComment(comment)) return;
    if (comment.on.what === "text") {
      textComments.openComment(comment.id);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers per-row comment settlement and jump handlers with the bundle composer
  useEffect(() => {
    register(true);
    return () => register(false);
  }, [register]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors pending comment state so the bundle Send button stays enabled
  useEffect(syncPending, [syncPending, settlement.hasPendingComment]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a pending text comment once the row expands and mounts its text blocks
  useEffect(consumePending, [consumePending, pendingComment, isExpanded]);

  return null;
}
