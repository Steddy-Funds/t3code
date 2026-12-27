import { mailMachine } from "@t3tools/client-runtime/state/mailbox";
import {
  canAnswerMailQuestion,
  isNoneOfThese,
  isPicked,
  isPolicyAgentQuestion,
  mailOptionDescription,
  mailOptionValue,
  picksTooFew,
  toggleNoneOfThese,
  togglePicked,
} from "@t3tools/client-runtime/state/mailQuestions";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  MAIL_REPLY_MAX_CHARS,
  type MailAnswer,
  mailCardOf,
  mailCombinedAnswers,
  type MailComment,
  type MailId,
  mailOpenAsks,
  type MailProjectIcon,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  FileTextIcon,
  MessageSquareIcon,
  PaperclipIcon,
  ShieldIcon,
  XIcon,
} from "lucide-react";
import { type DragEvent, type RefObject, useEffect, useRef, useState } from "react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import ChatMarkdown from "../../ChatMarkdown";
import { OptionRadio } from "../../chat/ComposerPendingUserInputPanel";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { CheckboxMark } from "../../ui/checkbox";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import { MailCardPresetIcon, MailCardTrigger } from "../cards/MailCardPreview";
import {
  findMailCardForComment,
  MailCardsProvider,
  useOptionalMailCards,
} from "../cards/MailCardsContext";
import { DeliveryWaitLine, mailDeliveryWaits, MailUserMessage } from "../MailConversation";
import { MailAnswerField } from "../MailAnswerField";
import { type AskedInMail, useSetSpokenWordsAside } from "../mailDictation";
import { MailIcon } from "../MailIcon";
import { MailPinsProvider, useMailPins } from "../MailPins";
import { mailQuestionAnchor } from "../MailQuestionCount";
import { MailText } from "../MailText";
import {
  MailTextCommentsProvider,
  MailTextCommentViewport,
  useMailTextComments,
} from "../MailTextComments";
import {
  isSingleInlineRowQuestion,
  offeredBundleRowActions,
} from "@t3tools/client-runtime/state/mailBundle";
import { useMailVoice } from "../MailVoice";
import type { BundleRowState, MailBundleControl } from "./useMailBundle";

const isPolicyAgentHeading = (header: string, label: string) => {
  const normalized = header.trim().toLowerCase();
  return (
    normalized === "" || normalized === "policy agent" || normalized === label.trim().toLowerCase()
  );
};

export function MailBundleItemRow({
  row,
  icon,
  control,
  isBlockerRow,
}: {
  readonly row: BundleRowState;
  readonly icon: MailProjectIcon | null | undefined;
  readonly control: MailBundleControl;
  readonly isBlockerRow: boolean;
}) {
  const gt = useGT();
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const m = useMessages();
  const now = useNowMinuteMs();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const [isDropping, setIsDropping] = useState(false);
  const [rowViewport, setRowViewport] = useState<HTMLDivElement | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);

  const mailId = row.summary.id;
  const isExpanded = control.expandedMailIds.has(mailId);
  const isCommenting = control.commentingMailIds.has(mailId);
  const sendPending = useMailVoice()?.sendPending === true;
  const editingLocked = control.sending || sendPending;
  const locked = !control.canReply || editingLocked;
  const answerFieldLocked = !control.canReply || control.sending;
  const disabled = locked || !row.usersTurn;
  const isQuestionDisabled = (question: OpenMailQuestion) =>
    locked || row.detail === null || !canAnswerMailQuestion(row.detail, question);
  const isAnswerFieldDisabled = (question: OpenMailQuestion) =>
    answerFieldLocked || row.detail === null || !canAnswerMailQuestion(row.detail, question);
  const canComment = control.canReply && !editingLocked;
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

  const askedOf = (question: OpenMailQuestion): AskedInMail => ({
    mailRef: { environmentId: control.environmentId, mailId },
    mailTitle: row.summary.title,
    seq: messageForQuestion(question.id)?.seq ?? 0,
    question,
  });

  const inlineMessage = inlineQuestion === null ? undefined : messageForQuestion(inlineQuestion.id);
  const inlineCard =
    inlineQuestion?.card === undefined || inlineMessage === undefined
      ? undefined
      : mailCardOf(inlineMessage.cards, inlineQuestion.card);

  const mailTitle = showingOriginal
    ? row.detail.originalTitle
    : (row.detail?.title ?? row.summary.title);
  const title = inlineQuestion ? inlineQuestion.question : mailTitle;
  const showNote = row.note !== "" || isCommenting;
  const noteDisabled = disabled || !control.hasLoadedOnce || row.detail === null;
  const hasRowNoteOrComments = row.note !== "" || row.draft.comments.length > 0;
  const hasRowFiles = row.draft.files.length > 0 || row.uploads.length > 0;
  const policyAgentLabel = gt`Policy agent`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the row note field when opened
  useEffect(() => {
    if (!isCommenting) return;
    const input = commentInputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, [isCommenting]);

  const takesDrop = (event: DragEvent) =>
    !disabled && row.detail !== null && event.dataTransfer.types.includes("Files");

  const changeRowDraft = (update: (reply: MailReply) => MailReply): boolean => {
    if (editingLocked) return false;
    return control.changeRowDraft(mailId, update);
  };

  const inlinePicked =
    inlineQuestion === null
      ? []
      : inlineQuestion.options
          .map(mailOptionValue)
          .filter((value) => isPicked(row.draft.answers[inlineQuestion.id], value));

  const firstMessage = row.shownMessages[0];
  const laterMessages = row.shownMessages.slice(1);

  const rowBody = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        aria-label={gt`Attach file for ${{ agent: row.agent }}`}
        onChange={(event) => {
          const picked = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          control.addRowFiles(mailId, picked);
        }}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
        <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background">
            <MailIcon icon={icon} origin={row.summary.origin} />
          </span>
          <button
            type="button"
            aria-expanded={isExpanded}
            onClick={() => control.toggleExpanded(mailId)}
            className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <span
                className="min-w-0 text-sm font-medium text-foreground wrap-anywhere"
                dir={textDirection(title)}
              >
                {title}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  isExpanded && "rotate-180",
                )}
              />
            </span>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <span className="truncate">{row.agent}</span>
              {row.waitingCount > 0 ? (
                <Badge variant="warning" size="sm">
                  <T>New message</T>
                </Badge>
              ) : null}
            </span>
          </button>
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-1.5">
          {row.isLoading ? (
            <Skeleton className="h-7 w-20" />
          ) : row.hasError ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">
                <T>Couldn't load</T>
              </span>
              <Button size="xs" variant="outline" onClick={() => control.refreshMail(mailId)}>
                <T>Retry</T>
              </Button>
            </div>
          ) : (
            <>
              {inlineCard !== undefined &&
              inlineQuestion?.card !== undefined &&
              inlineMessage !== undefined ? (
                <MailCardTrigger
                  message={inlineMessage}
                  cardId={inlineQuestion.card}
                  card={inlineCard}
                  data-mail-question-card={inlineQuestion.card}
                  className="inline-flex h-6 max-w-44 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background px-2 text-2xs font-medium text-foreground transition-colors outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  openClassName="bg-muted/50"
                >
                  <MailCardPresetIcon card={inlineCard} />
                  <span className="truncate">{inlineCard.title}</span>
                </MailCardTrigger>
              ) : null}
              <Button
                size="icon-xs"
                variant={hasRowNoteOrComments || isCommenting ? "primary-outline" : "ghost-muted"}
                disabled={noteDisabled}
                aria-pressed={showNote}
                aria-label={gt`Comment for ${{ agent: row.agent }}`}
                onClick={() => {
                  if (row.note !== "") {
                    commentInputRef.current?.focus({ preventScroll: true });
                    return;
                  }
                  control.setCommenting(mailId, !isCommenting);
                }}
              >
                <MessageSquareIcon />
              </Button>
              <Button
                size="icon-xs"
                variant={hasRowFiles ? "primary-outline" : "ghost-muted"}
                disabled={disabled}
                aria-label={gt`Attach file for ${{ agent: row.agent }}`}
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon />
              </Button>
              {inlineQuestion !== null ? (
                <ToggleGroup
                  {...mailQuestionAnchor(inlineQuestion.id)}
                  aria-label={inlineQuestion.question}
                  disabled={isQuestionDisabled(inlineQuestion)}
                  value={inlinePicked}
                  onValueChange={([value]) =>
                    control.setRowAnswer(
                      mailId,
                      inlineQuestion.id,
                      value === undefined ? null : { picked: [String(value)] },
                    )
                  }
                >
                  {inlineQuestion.options.map((option) => (
                    <ToggleGroupItem
                      key={mailOptionValue(option)}
                      value={mailOptionValue(option)}
                      className="whitespace-nowrap"
                    >
                      {option.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              ) : null}
            </>
          )}
        </div>
      </div>

      {!isExpanded && deliveryWaits.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border/60 bg-muted/20 px-4 py-2">
          {deliveryWaits.map(({ id, wait, forPolicyAgent }) => (
            <DeliveryWaitLine
              key={`${id}:${forPolicyAgent ? "policy" : "agent"}`}
              wait={wait}
              forPolicyAgent={forPolicyAgent}
              align="start"
            />
          ))}
        </div>
      ) : null}

      {showNote ? (
        <BundleRowNoteField
          inputRef={commentInputRef}
          mailId={mailId}
          agent={row.agent}
          note={row.note}
          noteLimitError={row.noteLimitError}
          disabled={noteDisabled}
          control={control}
        />
      ) : null}

      {combinedChoices.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 border-t border-border/60 px-4 py-2.5">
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
              <Button
                key={choiceKey}
                size="xs"
                variant={selected ? "primary-outline" : "outline"}
                disabled={disabled}
                aria-pressed={selected}
                onClick={() => {
                  for (const question of row.openQuestions) {
                    if (question.id in answers) setSpokenWordsAside(askedOf(question));
                  }
                  control.toggleRowCombined(mailId, answers);
                }}
              >
                {choice.label}
              </Button>
            );
          })}
        </div>
      ) : null}

      {complexAgentQuestions.length > 0 ? (
        <div className="divide-y divide-border/60 border-t border-border/60">
          {complexAgentQuestions.map((question, index) => (
            <BundleComplexQuestion
              key={question.id}
              asked={askedOf(question)}
              message={messageForQuestion(question.id)}
              place={
                complexAgentQuestions.length > 1
                  ? `${index + 1}/${complexAgentQuestions.length}`
                  : null
              }
              answer={row.draft.answers[question.id]}
              disabled={isQuestionDisabled(question)}
              answerFieldDisabled={isAnswerFieldDisabled(question)}
              setAnswer={(next) => control.setRowAnswer(mailId, question.id, next)}
            />
          ))}
        </div>
      ) : null}

      {policyQuestions.length > 0 ? (
        <section
          aria-label={policyAgentLabel}
          className="divide-y divide-border/60 border-t border-border/60"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-muted/25 px-4 py-2 text-xs">
            <span className="flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap text-foreground">
              <ShieldIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              {policyAgentLabel}
            </span>
            <span className="min-w-0 text-muted-foreground wrap-anywhere">
              {gt`Goes to your policy thread, not ${{ agent: row.agent }}`}
            </span>
          </div>
          {policyQuestions.map((question, index) => (
            <BundleComplexQuestion
              key={question.id}
              asked={askedOf(question)}
              message={messageForQuestion(question.id)}
              place={policyQuestions.length > 1 ? `${index + 1}/${policyQuestions.length}` : null}
              omitHeader={isPolicyAgentHeading(question.header, policyAgentLabel)}
              answer={row.draft.answers[question.id]}
              disabled={isQuestionDisabled(question)}
              answerFieldDisabled={isAnswerFieldDisabled(question)}
              setAnswer={(next) => control.setRowAnswer(mailId, question.id, next)}
            />
          ))}
        </section>
      ) : null}

      {offeredActions.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 px-4 pb-3">
          {offeredActions.map((action) => {
            const selected = row.action?.id === action.id && row.action.label === action.label;
            return (
              <Button
                key={action.id}
                size="xs"
                variant={selected ? "primary-outline" : "outline"}
                disabled={disabled}
                aria-pressed={selected}
                onClick={() =>
                  control.setRowAction(
                    mailId,
                    selected ? undefined : { id: action.id, label: action.label },
                  )
                }
              >
                {action.label}
              </Button>
            );
          })}
        </div>
      ) : null}

      {isExpanded && row.detail !== null
        ? (() => {
            const detail = row.detail;
            return (
              <div className="border-t border-border/60 bg-background/40 px-4 py-3">
                <div ref={setRowViewport}>
                  <MailTextCommentViewport viewport={rowViewport}>
                    {showingOriginal ? (
                      <div
                        role="status"
                        className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-muted-foreground"
                      >
                        <span className="flex items-center gap-2">
                          <FileTextIcon aria-hidden className="size-3.5 shrink-0" />
                          <T>Showing original message</T>
                        </span>
                        <Button size="xs" variant="ghost" onClick={() => setShowOriginal(false)}>
                          <T>View summarized message</T>
                        </Button>
                      </div>
                    ) : canShowOriginal ? (
                      <div className="mb-2 flex justify-end">
                        <Button size="xs" variant="ghost" onClick={() => setShowOriginal(true)}>
                          <FileTextIcon />
                          <T>Original message</T>
                        </Button>
                      </div>
                    ) : null}
                    {inlineQuestion !== null && mailTitle !== inlineQuestion.question ? (
                      <p
                        className="mb-2 text-xs font-medium text-muted-foreground wrap-anywhere"
                        dir={textDirection(mailTitle)}
                      >
                        {mailTitle}
                      </p>
                    ) : null}
                    {firstMessage?.by === "agent" ? (
                      <MailText
                        environmentId={control.environmentId}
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
                        <div key={message.id} className="mt-3 border-t border-border/60 pt-3">
                          <p className="mb-1 truncate text-2xs text-muted-foreground">
                            {`${row.agent} · ${formatRelativeTimeLabel(message.at, now, m)}`}
                          </p>
                          <MailText environmentId={control.environmentId} message={message} />
                        </div>
                      ) : (
                        <div
                          key={message.id}
                          className="mt-3 flex flex-col border-t border-border/60 pt-3"
                        >
                          <MailUserMessage
                            mailRef={{ environmentId: control.environmentId, mailId }}
                            messages={row.shownMessages}
                            agent={row.agent}
                            canReply={control.canReply}
                            message={message}
                            machine={mailMachine(detail.origin)}
                            canUndo={false}
                          />
                        </div>
                      ),
                    )}
                    {row.waitingCount > 0 ? (
                      <div className="mt-3">
                        <Button
                          size="xs"
                          variant="warning-outline"
                          onClick={() => control.showRowWaiting(mailId)}
                        >
                          {gt`${{ agent: row.agent }} wrote`}
                        </Button>
                      </div>
                    ) : null}
                  </MailTextCommentViewport>
                </div>
              </div>
            );
          })()
        : null}
    </>
  );

  return (
    <div
      data-mail-bundle-item={mailId}
      className={cn(
        "transition-colors duration-150 motion-reduce:transition-none",
        isBlockerRow && "bg-error-surface/35",
        isDropping && "bg-primary/6",
      )}
      onDragOver={(event) => {
        if (!takesDrop(event)) return;
        event.preventDefault();
        setIsDropping(true);
      }}
      onDragLeave={({ currentTarget, relatedTarget }) => {
        if (!(relatedTarget instanceof Node && currentTarget.contains(relatedTarget))) {
          setIsDropping(false);
        }
      }}
      onDrop={(event) => {
        setIsDropping(false);
        if (!takesDrop(event)) return;
        event.preventDefault();
        control.addRowFiles(mailId, [...event.dataTransfer.files]);
      }}
    >
      {row.detail !== null ? (
        <MailPinsProvider
          mailRef={{ environmentId: control.environmentId, mailId }}
          machine={mailMachine(row.detail.origin)}
          messages={row.shownMessages}
          comments={row.draft.comments}
          canComment={canComment}
          onChange={changeRowDraft}
        >
          <MailTextCommentsProvider
            environmentId={control.environmentId}
            mailId={mailId}
            messages={row.shownMessages}
            comments={row.draft.comments}
            canComment={canComment}
            onChange={changeRowDraft}
          >
            <MailCardsProvider
              mail={row.detail}
              mailRef={{ environmentId: control.environmentId, mailId }}
              machine={mailMachine(row.detail.origin)}
              messages={row.shownMessages}
              comments={row.draft.comments}
              canComment={canComment}
              onChange={changeRowDraft}
            >
              <RowCommentBridge mailId={mailId} isExpanded={isExpanded} control={control} />
              {rowBody}
            </MailCardsProvider>
          </MailTextCommentsProvider>
        </MailPinsProvider>
      ) : (
        rowBody
      )}
    </div>
  );
}

function RowCommentBridge({
  mailId,
  isExpanded,
  control,
}: {
  readonly mailId: MailId;
  readonly isExpanded: boolean;
  readonly control: MailBundleControl;
}) {
  const pins = useMailPins();
  const textComments = useMailTextComments();
  const cards = useOptionalMailCards();

  const settle = useStableCallback(() => textComments.settleBeforeSend());
  const hasPending = useStableCallback(() => textComments.hasPendingComment);
  const openText = useStableCallback((commentId: string) => textComments.openComment(commentId));
  const openCardComment = useStableCallback((comment: MailComment): boolean => {
    if (comment.on.what === "picture") {
      pins.open(comment.seq, comment.on.file, comment.id);
      return true;
    }
    if (cards === null) return false;
    const target = findMailCardForComment(cards.messages, comment);
    if (target === null) return false;
    cards.openCard(comment.seq, target.cardId, target.focus);
    return true;
  });
  const register = useStableCallback((present: boolean) => {
    control.registerRowBridge(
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
    control.syncPendingRowComment();
  });
  const consumePending = useStableCallback(() => {
    if (!isExpanded) return;
    const comment = control.consumePendingRowComment(mailId);
    if (comment === null) return;
    if (openCardComment(comment)) return;
    if (comment.on.what === "text") {
      textComments.openComment(comment.id);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers per-row text/picture/card comment handlers with the bundle composer
  useEffect(() => {
    register(true);
    return () => register(false);
  }, [register]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors pending text comment state so the bundle Send button stays enabled
  useEffect(syncPending, [syncPending, textComments.hasPendingComment]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a pending text comment once the row expands and mounts its text sources
  useEffect(consumePending, [consumePending, control.pendingRowComment, isExpanded]);

  return null;
}

function BundleRowNoteField({
  inputRef,
  mailId,
  agent,
  note,
  noteLimitError,
  disabled,
  control,
}: {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly mailId: MailId;
  readonly agent: string;
  readonly note: string;
  readonly noteLimitError: string | null;
  readonly disabled: boolean;
  readonly control: MailBundleControl;
}) {
  const gt = useGT();

  return (
    <div className="flex flex-col gap-1 px-4 pb-3">
      <div className="flex items-start gap-2">
        <Textarea
          ref={inputRef}
          rows={1}
          maxLength={MAIL_REPLY_MAX_CHARS}
          disabled={disabled}
          aria-label={gt`Note for ${{ agent }}`}
          placeholder={gt`Note for ${{ agent }} only…`}
          value={note}
          onChange={(event) => control.setRowNote(mailId, event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              control.setCommenting(mailId, false);
              if (note !== "") event.currentTarget.blur();
              return;
            }
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.altKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              control.setCommenting(mailId, false);
              if (note !== "") event.currentTarget.blur();
            }
          }}
        />
        {note !== "" ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={disabled}
            aria-label={gt`Remove note for ${{ agent }}`}
            onClick={() => {
              control.setRowNote(mailId, "");
              control.setCommenting(mailId, false);
            }}
          >
            <XIcon />
          </Button>
        ) : null}
      </div>
      {noteLimitError !== null ? (
        <p role="alert" className="text-2xs text-destructive-foreground">
          {noteLimitError}
        </p>
      ) : null}
    </div>
  );
}

function BundleComplexQuestion({
  asked,
  message,
  place,
  omitHeader = false,
  answer,
  disabled,
  answerFieldDisabled,
  setAnswer,
}: {
  readonly asked: AskedInMail;
  readonly message: AgentMailMessage | undefined;
  readonly place: string | null;
  readonly omitHeader?: boolean;
  readonly answer: MailAnswer | undefined;
  readonly disabled: boolean;
  readonly answerFieldDisabled: boolean;
  readonly setAnswer: (answer: MailAnswer | null) => void;
}) {
  const gt = useGT();
  const setSpokenWordsAside = useSetSpokenWordsAside();
  const { question, mailRef } = asked;
  const { header, multiSelect, minSelections = 1 } = question;
  const howMany =
    multiSelect !== true
      ? null
      : minSelections > 1
        ? gt`Select at least ${{ count: minSelections }}`
        : gt`Select all that apply`;
  const heading = omitHeader ? howMany : howMany === null ? header : `${header} · ${howMany}`;
  const showMeta = heading !== null || place !== null;
  const card =
    question.card === undefined || message === undefined
      ? undefined
      : mailCardOf(message.cards, question.card);
  const options = question.options.map((option) => {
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
  const choices =
    question.multiSelect === true && options.length > 0
      ? [
          ...options,
          {
            key: "none-of-these",
            label: gt`None of these`,
            description: undefined,
            preview: undefined,
            isChosen: isNoneOfThese(answer),
            toggled: () => toggleNoneOfThese(answer),
          },
        ]
      : options;

  const promptContent = (
    <span
      className="min-w-0 flex-1 text-sm font-medium whitespace-pre-wrap wrap-anywhere"
      dir={textDirection(question.question)}
    >
      {question.question}
    </span>
  );

  return (
    <section {...mailQuestionAnchor(question.id)} className="px-4 pt-3 pb-3.5">
      {showMeta ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
          {heading === null ? <span /> : <span className="min-w-0 truncate">{heading}</span>}
          {place === null ? null : <span className="shrink-0 tabular-nums">{place}</span>}
        </div>
      ) : null}
      {card !== undefined && question.card !== undefined && message !== undefined ? (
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
        <p className={cn("flex items-center gap-3", showMeta && "mt-1.5")}>{promptContent}</p>
      )}
      {choices.length > 0 ? (
        <div role="group" aria-label={question.question} className="-mx-2 mt-1.5">
          {choices.map(({ key, label, description, preview, isChosen, toggled }) => (
            <div key={key}>
              <button
                type="button"
                aria-pressed={isChosen}
                disabled={disabled}
                onClick={() => {
                  setSpokenWordsAside(asked);
                  setAnswer(toggled());
                }}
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
              </button>
              {preview ? (
                <ChatMarkdown
                  text={preview}
                  cwd={undefined}
                  environmentId={mailRef.environmentId}
                  lineBreaks
                  className="ps-8.5 pe-2 pb-1.5 text-xs text-foreground/70"
                />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {picksTooFew(question, answer) ? (
        <p className="mt-1 text-2xs text-warning-foreground">
          {gt`Pick at least ${{ count: question.minSelections ?? 1 }}, or none of these.`}
        </p>
      ) : null}
      {question.allowCustomAnswer === true ? (
        <MailAnswerField
          asked={asked}
          answer={answer}
          disabled={answerFieldDisabled}
          setAnswer={setAnswer}
        />
      ) : null}
    </section>
  );
}
