import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCard,
  type MailResultRow,
} from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  InfoIcon,
  MessageCircleIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { type RefObject, useImperativeHandle, useState } from "react";

import { DiffCommentAnnotation } from "~/components/diffs/DiffCommentAnnotation";
import { cn, randomUUID } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import ChatMarkdown from "../../ChatMarkdown";
import { Button } from "../../ui/button";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { type MailCardOverlayActions, useMailCards } from "./MailCardsContext";
import {
  filterMailResultRows,
  mailCardResultCounts,
  mailResultCommentsOn,
  type MailResultState,
  type ResultComment,
} from "./mailCards.logic";

export function MailCardResultsSummaryBadge({
  rows,
}: {
  readonly rows: ReadonlyArray<MailResultRow>;
}) {
  const gt = useGT();
  const counts = mailCardResultCounts(rows);
  const parts = counts.states.map((state) => {
    const count = counts.byState[state];
    switch (state) {
      case "passed":
        return gt`${{ count }} passed`;
      case "failed":
        return gt`${{ count }} failed`;
      case "warning":
        return gt`${plural({ count }, { one: part`${{ count }} warning`, other: part`${{ count }} warnings` })}`;
      case "info":
        return gt`${{ count }} info`;
    }
  });
  return (
    <span className="shrink-0 whitespace-nowrap rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
      {parts.join(" · ")}
    </span>
  );
}

export function MailCardResultsView({
  seq,
  cardId,
  card,
  rows,
  initialRowId,
  actionsRef,
}: {
  readonly seq: number;
  readonly cardId: string;
  readonly card: MailCard;
  readonly rows: ReadonlyArray<MailResultRow>;
  readonly initialRowId?: string | undefined;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
}) {
  const gt = useGT();
  const { mailRef, messages, comments, canComment, saveResultComment, removeComments } =
    useMailCards();
  const counts = mailCardResultCounts(rows);
  const [stateFilter, setStateFilter] = useState<"all" | MailResultState>("all");
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(initialRowId ?? null);
  const [editing, setEditing] = useState<{
    readonly rowId: string;
    readonly id: string;
    readonly text: string;
    readonly openedWith: string;
  } | null>(null);

  const visible = filterMailResultRows(rows, stateFilter, groupFilter);
  const cardWaitingCount = mailResultCommentsOn(messages, comments, { seq, card: cardId }).waiting
    .length;
  const showStateFilter = counts.states.length > 1;
  const showGroupFilter = counts.groups.length > 1;

  const flushEditing = () => {
    if (editing === null) return;
    const trimmed = editing.text.trim();
    if (trimmed !== "" && trimmed !== editing.openedWith.trim()) {
      saveResultComment({
        id: editing.id,
        seq,
        card: cardId,
        row: editing.rowId,
        text: trimmed,
      });
    }
    setEditing(null);
  };

  useImperativeHandle(actionsRef, () => ({
    flush: flushEditing,
    dismissActive: () => {
      if (editing === null) return false;
      setEditing(null);
      return true;
    },
  }));

  const stateLabel = (state: MailResultState): string => {
    switch (state) {
      case "passed":
        return gt({ context: "check result state" })`Passed`;
      case "failed":
        return gt({ context: "check result state" })`Failed`;
      case "warning":
        return gt({ context: "check result state" })`Warning`;
      case "info":
        return gt({ context: "check result state" })`Info`;
    }
  };

  const startNewComment = (rowId: string) => {
    flushEditing();
    if (comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`,
          description: gt`Send these first, then go on.`,
        }),
      );
      return;
    }
    setEditing({ rowId, id: randomUUID(), text: "", openedWith: "" });
  };

  const toggleRow = (rowId: string) => {
    flushEditing();
    setExpandedRowId((current) => (current === rowId ? null : rowId));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {showStateFilter || showGroupFilter ? (
        <div className="flex flex-wrap items-center gap-2">
          {showStateFilter ? (
            <div role="group" aria-label={gt`Filter by state`} className="flex flex-wrap gap-1.5">
              <FilterPill
                active={stateFilter === "all"}
                onClick={() => setStateFilter("all")}
                label={gt`All ${{ count: counts.total }}`}
              />
              {counts.states.map((state) => (
                <FilterPill
                  key={state}
                  active={stateFilter === state}
                  onClick={() => setStateFilter(state)}
                  label={`${stateLabel(state)} ${counts.byState[state]}`}
                />
              ))}
            </div>
          ) : null}
          {showGroupFilter ? (
            <div role="group" aria-label={gt`Filter by group`} className="flex flex-wrap gap-1.5">
              <FilterPill
                active={groupFilter === null}
                onClick={() => setGroupFilter(null)}
                label={showStateFilter ? gt`All groups` : gt`All ${{ count: counts.total }}`}
              />
              {counts.groups.map(({ name, count }) => (
                <FilterPill
                  key={name}
                  active={groupFilter === name}
                  onClick={() => setGroupFilter(name)}
                  label={`${name} ${count}`}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card/50">
        {visible.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">
            <T>No matching rows.</T>
          </p>
        ) : (
          visible.map((row) => {
            const isOpen = expandedRowId === row.id;
            const rowComments = mailResultCommentsOn(messages, comments, {
              seq,
              card: cardId,
              row: row.id,
            });
            const commentCount = rowComments.waiting.length + rowComments.sent.length;
            const rowEditing = editing?.rowId === row.id ? editing : null;
            return (
              <div key={row.id} className={cn(isOpen && "bg-muted/20")}>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggleRow(row.id)}
                  className="flex w-full cursor-pointer items-center gap-2.5 px-3.5 py-2.5 text-start text-sm outline-none hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <ResultStateIcon state={row.state} />
                  <span
                    className={cn(
                      "min-w-0 flex-1",
                      isOpen ? "font-semibold wrap-anywhere" : "truncate",
                    )}
                    dir={textDirection(row.title)}
                  >
                    {row.title}
                  </span>
                  {row.group !== undefined && groupFilter === null && counts.groups.length > 1 ? (
                    <span className="hidden shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground sm:inline">
                      {row.group}
                    </span>
                  ) : null}
                  {commentCount > 0 ? (
                    <span
                      className={cn(
                        "shrink-0 rounded-md px-1.5 py-0.5 text-2xs font-medium tabular-nums",
                        rowComments.waiting.length > 0
                          ? "bg-primary/15 text-primary"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {gt`${plural({ count: commentCount }, { one: part`${{ count: commentCount }} comment`, other: part`${{ count: commentCount }} comments` })}`}
                    </span>
                  ) : null}
                  {row.note !== undefined ? (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {row.note}
                    </span>
                  ) : null}
                </button>
                {isOpen ? (
                  <div className="flex flex-col gap-2.5 px-3.5 pt-0.5 pb-3 sm:ps-9">
                    {row.detail !== undefined ? (
                      <div className="rounded-md border border-border bg-background/80 px-3 py-2 text-xs">
                        <ChatMarkdown
                          text={row.detail}
                          cwd={undefined}
                          environmentId={mailRef.environmentId}
                          className="text-xs"
                        />
                      </div>
                    ) : null}
                    {rowComments.sent.map((comment) => (
                      <RowCommentItem key={comment.id} comment={comment} sent />
                    ))}
                    {rowComments.waiting.map((comment) =>
                      rowEditing?.id === comment.id ? (
                        <div
                          key={comment.id}
                          className="overflow-hidden rounded-lg border border-border bg-card"
                        >
                          <DiffCommentAnnotation
                            kind="draft"
                            rangeLabel={row.title}
                            text={rowEditing.text}
                            onTextChange={(text) =>
                              setEditing({
                                ...rowEditing,
                                text: text.slice(0, MAIL_COMMENT_MAX_CHARS),
                              })
                            }
                            placeholder={gt`Comment on this row…`}
                            submitLabel={gt`Save comment`}
                            shortcutHint=""
                            onCancel={() => setEditing(null)}
                            onComment={(text) => {
                              saveResultComment({
                                id: comment.id,
                                seq,
                                card: cardId,
                                row: row.id,
                                text,
                              });
                              setEditing(null);
                            }}
                          />
                        </div>
                      ) : (
                        <RowCommentItem
                          key={comment.id}
                          comment={comment}
                          sent={false}
                          onEdit={
                            canComment
                              ? () => {
                                  flushEditing();
                                  setEditing({
                                    rowId: row.id,
                                    id: comment.id,
                                    text: comment.text,
                                    openedWith: comment.text,
                                  });
                                }
                              : undefined
                          }
                          onRemove={canComment ? () => removeComments([comment.id]) : undefined}
                        />
                      ),
                    )}
                    {canComment &&
                    rowEditing !== null &&
                    !rowComments.waiting.some(({ id }) => id === rowEditing.id) ? (
                      <div className="overflow-hidden rounded-lg border border-border bg-card">
                        <DiffCommentAnnotation
                          kind="draft"
                          rangeLabel={row.title}
                          text={rowEditing.text}
                          onTextChange={(text) =>
                            setEditing({
                              ...rowEditing,
                              text: text.slice(0, MAIL_COMMENT_MAX_CHARS),
                            })
                          }
                          placeholder={gt`Comment on this row…`}
                          submitLabel={gt`Save comment`}
                          shortcutHint=""
                          onCancel={() => setEditing(null)}
                          onComment={(text) => {
                            saveResultComment({
                              id: rowEditing.id,
                              seq,
                              card: cardId,
                              row: row.id,
                              text,
                            });
                            setEditing(null);
                          }}
                        />
                      </div>
                    ) : canComment && rowEditing === null ? (
                      <div>
                        <Button size="xs" variant="outline" onClick={() => startNewComment(row.id)}>
                          <MessageCircleIcon />
                          <T>Comment</T>
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {cardWaitingCount > 0 || card.preview.note !== undefined ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground">
          {cardWaitingCount > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <MessageCircleIcon aria-hidden className="size-3.5" />
              {gt`${plural({ count: cardWaitingCount }, { one: part`${{ count: cardWaitingCount }} comment queued for reply`, other: part`${{ count: cardWaitingCount }} comments queued for reply` })}`}
            </span>
          ) : (
            <span />
          )}
          {card.preview.note !== undefined ? (
            <span className="truncate">{card.preview.note}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function FilterPill({
  active,
  label,
  onClick,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 cursor-pointer items-center rounded-full border px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        active
          ? "border-foreground/30 bg-muted text-foreground"
          : "border-border bg-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}

function ResultStateIcon({ state }: { readonly state: MailResultState }) {
  switch (state) {
    case "passed":
      return (
        <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-success/15 text-success">
          <CheckIcon aria-hidden className="size-3" />
        </span>
      );
    case "failed":
      return <XCircleIcon aria-hidden className="size-4 shrink-0 text-destructive" />;
    case "warning":
      return <AlertTriangleIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />;
    case "info":
      return <InfoIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  }
}

function RowCommentItem({
  comment,
  sent,
  onEdit,
  onRemove,
}: {
  readonly comment: ResultComment;
  readonly sent: boolean;
  readonly onEdit?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs leading-relaxed",
        sent
          ? "border-border bg-muted/40 text-muted-foreground"
          : "border-primary/35 bg-primary/[0.08] text-foreground",
      )}
    >
      <MessageCircleIcon
        aria-hidden
        className={cn("mt-0.5 size-3.5 shrink-0", sent ? "text-muted-foreground" : "text-primary")}
      />
      {onEdit !== undefined ? (
        <button
          type="button"
          onClick={onEdit}
          className="min-w-0 flex-1 cursor-pointer rounded-sm text-start whitespace-pre-wrap wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          dir={textDirection(comment.text)}
        >
          {comment.text}
        </button>
      ) : (
        <p
          className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere"
          dir={textDirection(comment.text)}
        >
          {comment.text}
        </p>
      )}
      {onRemove !== undefined ? (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Delete comment`}
          onClick={onRemove}
        >
          <Trash2Icon className="size-3" />
        </Button>
      ) : null}
    </div>
  );
}
