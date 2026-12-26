import { mailMachine } from "@t3tools/client-runtime/state/mailbox";
import {
  isNoneOfThese,
  isPicked,
  mailOptionDescription,
  mailOptionValue,
  picksTooFew,
  toggleNoneOfThese,
  togglePicked,
} from "@t3tools/client-runtime/state/mailQuestions";
import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  type MailAnswer,
  type MailId,
  mailOpenAsks,
  type MailProjectIcon,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, MessageSquareIcon, PaperclipIcon, XIcon } from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";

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
import { MailIcon } from "../MailIcon";
import { MailPinsProvider, useMailPins } from "../MailPins";
import { mailQuestionAnchor } from "../MailQuestionCount";
import { MailText } from "../MailText";
import {
  MailTextCommentsProvider,
  MailTextCommentViewport,
  useMailTextComments,
} from "../MailTextComments";
import { isSingleInlineRowQuestion } from "./mailBundle.logic";
import type { BundleRowState, MailBundleControl } from "./useMailBundle";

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
  const m = useMessages();
  const now = useNowMinuteMs();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);
  const [isDropping, setIsDropping] = useState(false);
  const [rowViewport, setRowViewport] = useState<HTMLDivElement | null>(null);

  const mailId = row.summary.id;
  const isExpanded = control.expandedMailIds.has(mailId);
  const isCommenting = control.commentingMailIds.has(mailId);
  const disabled = !control.canReply || control.sending || !row.usersTurn;
  const canComment = control.canReply && !control.sending;

  const inlineQuestion = isSingleInlineRowQuestion(row.openQuestions)
    ? row.openQuestions[0]!
    : null;
  const complexQuestions = inlineQuestion === null ? row.openQuestions : [];
  const offeredActions =
    row.openQuestions.length === 0 && row.usersTurn ? mailOpenAsks(row.shownMessages).actions : [];

  const title = inlineQuestion ? inlineQuestion.question : (row.detail?.title ?? row.summary.title);
  const showNote = row.note !== "" || isCommenting;
  const noteDisabled = disabled || !control.allLoaded;
  const hasRowNoteOrComments = row.note !== "" || row.draft.comments.length > 0;
  const hasRowFiles = row.draft.files.length > 0 || row.uploads.length > 0;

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

  const changeRowDraft = (update: (reply: MailReply) => MailReply): boolean =>
    control.changeRowDraft(mailId, update);

  const inlinePicked =
    inlineQuestion === null
      ? []
      : inlineQuestion.options
          .map(mailOptionValue)
          .filter((value) => isPicked(row.draft.answers[inlineQuestion.id], value));

  const firstMessage = row.shownMessages[0];
  const laterAgentMessages = row.shownMessages.slice(1).filter((message) => message.by === "agent");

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
                  disabled={disabled}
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

      {showNote ? (
        <div className="flex flex-col gap-1 px-4 pb-3">
          <div className="flex items-start gap-2">
            <Textarea
              ref={commentInputRef}
              rows={1}
              maxLength={MAIL_REPLY_MAX_CHARS}
              disabled={noteDisabled}
              aria-label={gt`Note for ${{ agent: row.agent }}`}
              placeholder={gt`Note for ${{ agent: row.agent }} only…`}
              value={row.note}
              onFocus={() => control.beginRowNoteEdit(mailId)}
              onBlur={() => control.endRowNoteEdit(mailId)}
              onChange={(event) => control.setRowNote(mailId, event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  control.setCommenting(mailId, false);
                  if (row.note !== "") event.currentTarget.blur();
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
                  if (row.note !== "") event.currentTarget.blur();
                }
              }}
            />
            {row.note !== "" ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                disabled={noteDisabled}
                aria-label={gt`Remove note for ${{ agent: row.agent }}`}
                onClick={() => {
                  control.setRowNote(mailId, "");
                  control.setCommenting(mailId, false);
                }}
              >
                <XIcon />
              </Button>
            ) : null}
          </div>
          {row.noteLimitError !== null ? (
            <p role="alert" className="text-2xs text-destructive-foreground">
              {row.noteLimitError}
            </p>
          ) : null}
        </div>
      ) : null}

      {complexQuestions.length > 0 ? (
        <div className="divide-y divide-border/60 border-t border-border/60">
          {complexQuestions.map((question, index) => (
            <BundleComplexQuestion
              key={question.id}
              environmentId={control.environmentId}
              question={question}
              place={complexQuestions.length > 1 ? `${index + 1}/${complexQuestions.length}` : null}
              answer={row.draft.answers[question.id]}
              disabled={disabled}
              setAnswer={(next) => control.setRowAnswer(mailId, question.id, next)}
            />
          ))}
        </div>
      ) : null}

      {offeredActions.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 px-4 pb-3">
          {offeredActions.map((action) => {
            const selected =
              row.draft.action?.id === action.id && row.draft.action.label === action.label;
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

      {isExpanded && row.detail !== null ? (
        <div className="border-t border-border/60 bg-background/40 px-4 py-3">
          <MailPinsProvider
            mailRef={{ environmentId: control.environmentId, mailId }}
            machine={mailMachine(row.detail.origin)}
            messages={row.detail.messages}
            comments={row.draft.comments}
            canComment={canComment}
            onChange={changeRowDraft}
          >
            <MailTextCommentsProvider
              environmentId={control.environmentId}
              mailId={mailId}
              messages={row.detail.messages}
              comments={row.draft.comments}
              canComment={canComment}
              onChange={changeRowDraft}
            >
              <RowCommentBridge mailId={mailId} control={control} />
              <div ref={setRowViewport}>
                <MailTextCommentViewport viewport={rowViewport}>
                  {inlineQuestion !== null && row.detail.title !== inlineQuestion.question ? (
                    <p
                      className="mb-2 text-xs font-medium text-muted-foreground wrap-anywhere"
                      dir={textDirection(row.detail.title)}
                    >
                      {row.detail.title}
                    </p>
                  ) : null}
                  {firstMessage?.by === "agent" ? (
                    <MailText
                      environmentId={control.environmentId}
                      message={firstMessage}
                      text={row.detail.written?.message ?? firstMessage.body}
                    />
                  ) : null}
                  {laterAgentMessages.map((message) => (
                    <div key={message.id} className="mt-3 border-t border-border/60 pt-3">
                      <p className="mb-1 truncate text-2xs text-muted-foreground">
                        {`${row.agent} · ${formatRelativeTimeLabel(message.at, now, m)}`}
                      </p>
                      <MailText environmentId={control.environmentId} message={message} />
                    </div>
                  ))}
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
            </MailTextCommentsProvider>
          </MailPinsProvider>
        </div>
      ) : null}
    </div>
  );
}

function RowCommentBridge({
  mailId,
  control,
}: {
  readonly mailId: MailId;
  readonly control: MailBundleControl;
}) {
  const pins = useMailPins();
  const textComments = useMailTextComments();

  const settle = useStableCallback(() => textComments.settleBeforeSend());
  const hasPending = useStableCallback(() => textComments.hasPendingComment);
  const openText = useStableCallback((commentId: string) => textComments.openComment(commentId));
  const openPicture = useStableCallback((seq: number, file: string, commentId: string) =>
    pins.open(seq, file, commentId),
  );
  const register = useStableCallback((present: boolean) => {
    control.registerRowBridge(
      mailId,
      present
        ? {
            settleBeforeSend: settle,
            hasPendingComment: hasPending,
            openTextComment: openText,
            openPicturePin: openPicture,
          }
        : null,
    );
  });
  const syncPending = useStableCallback(() => {
    control.syncPendingRowComment();
  });
  const consumePending = useStableCallback(() => {
    const comment = control.consumePendingRowComment(mailId);
    if (comment === null) return;
    if (comment.on.what === "picture") {
      pins.open(comment.seq, comment.on.file, comment.id);
    } else if (comment.on.what === "text") {
      textComments.openComment(comment.id);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers per-row text/picture comment handlers with the bundle composer
  useEffect(() => {
    register(true);
    return () => register(false);
  }, [register]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors pending text comment state so the bundle Send button stays enabled
  useEffect(syncPending, [syncPending, textComments.hasPendingComment]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens a pending text or picture comment once the row expands and mounts its providers
  useEffect(consumePending, [consumePending, control.pendingRowComment]);

  return null;
}

function BundleComplexQuestion({
  environmentId,
  question,
  place,
  answer,
  disabled,
  setAnswer,
}: {
  readonly environmentId: MailBundleControl["environmentId"];
  readonly question: OpenMailQuestion;
  readonly place: string | null;
  readonly answer: MailAnswer | undefined;
  readonly disabled: boolean;
  readonly setAnswer: (answer: MailAnswer | null) => void;
}) {
  const gt = useGT();
  const { header, multiSelect, minSelections = 1 } = question;
  const howMany =
    multiSelect !== true
      ? null
      : minSelections > 1
        ? gt`Select at least ${{ count: minSelections }}`
        : gt`Select all that apply`;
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

  return (
    <section {...mailQuestionAnchor(question.id)} className="px-4 pt-3 pb-3.5">
      <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {howMany === null ? header : `${header} · ${howMany}`}
        </span>
        {place === null ? null : <span className="shrink-0 tabular-nums">{place}</span>}
      </div>
      <p
        className="mt-1.5 text-sm font-medium whitespace-pre-wrap wrap-anywhere"
        dir={textDirection(question.question)}
      >
        {question.question}
      </p>
      {choices.length > 0 ? (
        <div role="group" aria-label={question.question} className="-mx-2 mt-1.5">
          {choices.map(({ key, label, description, preview, isChosen, toggled }) => (
            <div key={key}>
              <button
                type="button"
                aria-pressed={isChosen}
                disabled={disabled}
                onClick={() => setAnswer(toggled())}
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
                  environmentId={environmentId}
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
        <div className="mt-2">
          <Textarea
            rows={1}
            maxLength={MAIL_COMMENT_MAX_CHARS}
            disabled={disabled}
            aria-label={gt`Your answer to "${{ question: question.question }}"`}
            placeholder={choices.length > 0 ? gt`Or type an answer…` : gt`Type an answer…`}
            value={answer !== undefined && "typed" in answer ? answer.typed : ""}
            onChange={({ target: { value } }) => setAnswer(value === "" ? null : { typed: value })}
          />
        </div>
      ) : null}
    </section>
  );
}
