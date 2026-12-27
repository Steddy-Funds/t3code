import {
  MAIL_REPLY_MAX_COMMENTS,
  mailCardOf,
  type MailCard,
  type MailResultRow,
} from "@t3tools/contracts";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import { part, plural, T, useGT } from "gt-react-native";
import { useImperativeHandle, useRef, useState, type RefObject } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type ViewInstance,
} from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { tryOpenWebLink } from "../../../lib/openExternalUrl";
import { uuidv4 } from "../../../lib/uuid";
import { SelectableMarkdownText } from "../../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../../files/FileMarkdownPreview";
import {
  sentMailCommentText,
  useAutosavedCommentEditor,
  useCommentEditorProblemMessage,
} from "../mailCommentEditor";
import { useMailCards, type MailCardOverlayActions } from "./MailCardsContext";
import {
  filterMailResultRows,
  isMailCardHref,
  mailCardResultCounts,
  mailResultCommentsOn,
  parseMailCardHref,
  stripUnknownCardLinks,
  type MailResultState,
  type ResultComment,
} from "./mailCardsLogic";

export function MailCardResultsSummaryBadge(props: {
  readonly rows: ReadonlyArray<MailResultRow>;
}) {
  const gt = useGT();
  const counts = mailCardResultCounts(props.rows);
  const parts = counts.states.map((state) => {
    const count = counts.byState[state];
    switch (state) {
      case "passed":
        return gt`${{ count }} passed`;
      case "failed":
        return gt`${{ count }} failed`;
      case "warning":
        return gt`${plural(
          { count },
          { one: part`${{ count }} warning`, other: part`${{ count }} warnings` },
        )}`;
      case "info":
        return gt`${{ count }} info`;
    }
  });
  return (
    <View className="shrink-0 rounded-md border border-border bg-subtle px-2 py-0.5">
      <Text
        textRole="caption"
        numberOfLines={1}
        className="font-t3-medium tabular-nums text-foreground-muted"
      >
        {parts.join(" · ")}
      </Text>
    </View>
  );
}

export function MailCardResultsView(props: {
  readonly seq: number;
  readonly cardId: string;
  readonly card: MailCard;
  readonly rows: ReadonlyArray<MailResultRow>;
  readonly initialRowId?: string | undefined;
  readonly onScrollToRow?: ((y: number) => void) | undefined;
  readonly onFocusEditor?: ((node: ViewInstance | null) => void) | undefined;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
}) {
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const {
    mailRef,
    messages,
    comments,
    canComment,
    sending,
    openPreview,
    saveResultComment,
    removeComments,
    flushDraft,
    registerEditor,
    notifyEditorClosed,
  } = useMailCards();
  const { seq, cardId, card, rows, initialRowId, onScrollToRow, onFocusEditor, actionsRef } = props;
  const counts = mailCardResultCounts(rows);
  const [stateFilter, setStateFilter] = useState<"all" | MailResultState>("all");
  const [groupFilter, setGroupFilter] = useState<string | null>(null);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(() =>
    initialRowId !== undefined && rows.some((row) => row.id === initialRowId) ? initialRowId : null,
  );
  const [limitRowId, setLimitRowId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    readonly rowId: string;
    readonly id: string;
    readonly text: string;
    readonly openedWith: string;
    readonly isNew: boolean;
  } | null>(null);

  const visible = filterMailResultRows(rows, stateFilter, groupFilter);
  const cardWaitingCount = mailResultCommentsOn(messages, comments, { seq, card: cardId }).waiting
    .length;
  const showStateFilter = counts.states.length > 1;
  const showGroupFilter = counts.groups.length > 1;
  const message = messages.find((each) => each.by === "agent" && each.seq === seq);
  const messageCards = message?.by === "agent" ? message.cards : undefined;

  const listYRef = useRef<number | null>(null);
  const targetRowYRef = useRef<number | null>(null);
  const scrolledToInitialRowRef = useRef(false);

  const maybeScrollToInitialRow = () => {
    if (
      scrolledToInitialRowRef.current ||
      onScrollToRow === undefined ||
      listYRef.current === null ||
      targetRowYRef.current === null
    ) {
      return;
    }
    scrolledToInitialRowRef.current = true;
    onScrollToRow(listYRef.current + targetRowYRef.current);
  };

  const editor = useAutosavedCommentEditor({
    mailId: mailRef.mailId,
    draft: editing,
    sending,
    atLimit: comments.length >= MAIL_REPLY_MAX_COMMENTS,
    storedText: (id) => comments.find((comment) => comment.id === id)?.text,
    sentText: (id) => sentMailCommentText(messages, id),
    save: (draft, text, options) =>
      saveResultComment(
        {
          id: draft.id,
          seq,
          card: cardId,
          row: draft.rowId,
          text,
        },
        options,
      ),
    remove: (draft) => removeComments([draft.id]),
    onClose: () => {
      onFocusEditor?.(null);
      setEditing(null);
      notifyEditorClosed();
    },
    flushDraft,
    registerEditor,
  });
  const problemMessage = useCommentEditorProblemMessage(editor.problem);

  useImperativeHandle(actionsRef, () => ({
    flush: () => editor.saveAndClose(),
    dismissActive: () => {
      if (!editor.hasActive()) return false;
      editor.saveAndClose();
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
    if (!editor.saveAndClose()) return;
    if (comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      setLimitRowId(rowId);
      return;
    }
    setLimitRowId(null);
    setEditing({ rowId, id: uuidv4(), text: "", openedWith: "", isNew: true });
  };

  const toggleRow = (rowId: string) => {
    if (!editor.saveAndClose()) return;
    setLimitRowId(null);
    setExpandedRowId((current) => (current === rowId ? null : rowId));
  };

  const handleDetailLinkPress = (href: string) => {
    const linkedCardId = parseMailCardHref(href);
    if (linkedCardId !== null && mailCardOf(messageCards, linkedCardId) !== undefined) {
      if (!editor.saveAndClose()) return;
      openPreview(seq, linkedCardId);
      return;
    }
    if (isMailCardHref(href)) return;
    void tryOpenWebLink(href, "markdown-link");
  };

  return (
    <View className="gap-3">
      {showStateFilter ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 6 }}
          accessibilityLabel={gt`Filter by state`}
        >
          <FilterPill
            active={stateFilter === "all"}
            label={gt`All ${{ count: counts.total }}`}
            onPress={() => {
              if (!editor.saveAndClose()) return;
              setStateFilter("all");
            }}
          />
          {counts.states.map((state) => (
            <FilterPill
              key={state}
              active={stateFilter === state}
              label={`${stateLabel(state)} ${counts.byState[state]}`}
              onPress={() => {
                if (!editor.saveAndClose()) return;
                setStateFilter(state);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      {showGroupFilter ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 6 }}
          accessibilityLabel={gt`Filter by group`}
        >
          <FilterPill
            active={groupFilter === null}
            label={showStateFilter ? gt`All groups` : gt`All ${{ count: counts.total }}`}
            onPress={() => {
              if (!editor.saveAndClose()) return;
              setGroupFilter(null);
            }}
          />
          {counts.groups.map(({ name, count }) => (
            <FilterPill
              key={name}
              active={groupFilter === name}
              label={`${name} ${count}`}
              onPress={() => {
                if (!editor.saveAndClose()) return;
                setGroupFilter(name);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      <View
        className="overflow-hidden rounded-2xl border border-border bg-card"
        onLayout={
          initialRowId !== undefined
            ? (event) => {
                listYRef.current = event.nativeEvent.layout.y;
                maybeScrollToInitialRow();
              }
            : undefined
        }
      >
        {visible.length === 0 ? (
          <View className="px-4 py-8">
            <Text textRole="footnote" className="text-center text-foreground-muted">
              <T>No matching rows.</T>
            </Text>
          </View>
        ) : (
          visible.map((row, index) => {
            const isOpen = expandedRowId === row.id;
            const rowComments = mailResultCommentsOn(messages, comments, {
              seq,
              card: cardId,
              row: row.id,
            });
            const commentCount = rowComments.waiting.length + rowComments.sent.length;
            const rowEditing = editing?.rowId === row.id ? editing : null;
            const titleDirection = textDirection(row.title);
            const showRowGroup =
              row.group !== undefined && groupFilter === null && counts.groups.length > 1;
            const detailMarkdown =
              row.detail === undefined
                ? undefined
                : stripUnknownCardLinks(row.detail, messageCards);

            return (
              <View
                key={row.id}
                style={index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
                className={cn(index > 0 && "border-border", isOpen && "bg-subtle/50")}
                onLayout={
                  initialRowId === row.id
                    ? (event) => {
                        targetRowYRef.current = event.nativeEvent.layout.y;
                        maybeScrollToInitialRow();
                      }
                    : undefined
                }
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isOpen }}
                  onPress={() => toggleRow(row.id)}
                  className="min-h-[48px] flex-row items-center gap-2.5 px-3.5 py-2.5 active:bg-subtle"
                >
                  <ResultStateIcon state={row.state} />
                  <View className="min-w-0 flex-1">
                    <Text
                      textRole="footnote"
                      numberOfLines={isOpen ? undefined : 1}
                      className={cn("text-foreground", isOpen && "font-t3-semibold")}
                      style={titleDirection ? { writingDirection: titleDirection } : undefined}
                    >
                      {row.title}
                    </Text>
                    {showRowGroup ? (
                      <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                        {row.group}
                      </Text>
                    ) : null}
                  </View>
                  {commentCount > 0 ? (
                    <View
                      className={cn(
                        "shrink-0 rounded-full px-2 py-0.5",
                        rowComments.waiting.length > 0 ? "bg-primary/15" : "bg-subtle-strong",
                      )}
                    >
                      <Text
                        textRole="caption"
                        numberOfLines={1}
                        className={cn(
                          "font-t3-medium tabular-nums",
                          rowComments.waiting.length > 0
                            ? "text-primary-text"
                            : "text-foreground-muted",
                        )}
                      >
                        {gt`${plural(
                          { count: commentCount },
                          {
                            one: part`${{ count: commentCount }} comment`,
                            other: part`${{ count: commentCount }} comments`,
                          },
                        )}`}
                      </Text>
                    </View>
                  ) : null}
                  {row.note !== undefined ? (
                    <Text
                      textRole="caption"
                      numberOfLines={1}
                      className="shrink-0 tabular-nums text-foreground-muted"
                    >
                      {row.note}
                    </Text>
                  ) : null}
                </Pressable>

                {isOpen ? (
                  <View className="gap-2.5 px-3.5 pb-3.5 pt-0.5">
                    {detailMarkdown !== undefined ? (
                      <View className="rounded-xl border border-border bg-screen px-3 py-2.5">
                        <SelectableMarkdownText
                          markdown={detailMarkdown}
                          textStyle={markdownStyles.nativeTextStyle}
                          writingDirection={markdownProseDirection(detailMarkdown)}
                          onLinkPress={handleDetailLinkPress}
                        />
                      </View>
                    ) : null}

                    {rowComments.sent.map((comment) => (
                      <RowCommentItem key={comment.id} comment={comment} sent />
                    ))}

                    {rowComments.waiting.map((comment) =>
                      rowEditing?.isNew && rowEditing.id === comment.id ? null : rowEditing?.id ===
                        comment.id ? (
                        <ResultCommentEditor
                          key={comment.id}
                          text={rowEditing.text}
                          canSave={editor.canSave}
                          problemMessage={problemMessage}
                          onFocusContainer={onFocusEditor}
                          onChangeText={(text) => setEditing({ ...rowEditing, text })}
                          onCancel={() => {
                            editor.cancel();
                          }}
                          onSave={() => {
                            if (!editor.canSave) return;
                            editor.save();
                          }}
                        />
                      ) : (
                        <RowCommentItem
                          key={comment.id}
                          comment={comment}
                          sent={false}
                          onEdit={
                            canComment
                              ? () => {
                                  if (!editor.saveAndClose()) return;
                                  setLimitRowId(null);
                                  setEditing({
                                    rowId: row.id,
                                    id: comment.id,
                                    text: comment.text,
                                    openedWith: comment.text,
                                    isNew: false,
                                  });
                                }
                              : undefined
                          }
                          onRemove={canComment ? () => removeComments([comment.id]) : undefined}
                        />
                      ),
                    )}

                    {limitRowId === row.id && rowEditing === null ? (
                      <View
                        accessibilityLiveRegion="polite"
                        className="rounded-xl border border-warning-border bg-warning px-3 py-2"
                      >
                        <Text textRole="caption" className="text-warning-foreground">
                          {`${gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`}. ${gt`Send these first, then go on.`}`}
                        </Text>
                      </View>
                    ) : null}

                    {rowEditing !== null &&
                    (rowEditing.isNew ||
                      !rowComments.waiting.some(({ id }) => id === rowEditing.id)) ? (
                      <ResultCommentEditor
                        key={rowEditing.id}
                        text={rowEditing.text}
                        canSave={editor.canSave}
                        problemMessage={problemMessage}
                        onFocusContainer={onFocusEditor}
                        onChangeText={(text) => setEditing({ ...rowEditing, text })}
                        onCancel={() => {
                          editor.cancel();
                        }}
                        onSave={() => {
                          if (!editor.canSave) return;
                          editor.save();
                        }}
                      />
                    ) : canComment && rowEditing === null ? (
                      <View className="self-start">
                        <Button
                          label={gt`Comment`}
                          icon="bubble.left"
                          size="compact"
                          tone="secondary"
                          onPress={() => startNewComment(row.id)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>

      {cardWaitingCount > 0 || card.preview.note !== undefined ? (
        <View className="flex-row flex-wrap items-center justify-between gap-2 px-1">
          {cardWaitingCount > 0 ? (
            <View className="flex-row items-center gap-1.5">
              <View accessible={false} importantForAccessibility="no-hide-descendants">
                <SymbolView name="bubble.left" size={13} tintColorClassName="accent-icon-muted" />
              </View>
              <Text textRole="caption" className="text-foreground-muted">
                {gt`${plural(
                  { count: cardWaitingCount },
                  {
                    one: part`${{ count: cardWaitingCount }} comment queued for reply`,
                    other: part`${{ count: cardWaitingCount }} comments queued for reply`,
                  },
                )}`}
              </Text>
            </View>
          ) : null}
          {card.preview.note !== undefined ? (
            <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
              {card.preview.note}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function FilterPill(props: {
  readonly active: boolean;
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      className={cn(
        "min-h-[34px] items-center justify-center rounded-full border px-3 py-1.5",
        props.active
          ? "border-foreground/30 bg-card"
          : "border-border bg-transparent active:bg-subtle",
      )}
    >
      <Text
        textRole="caption"
        numberOfLines={1}
        className={cn("font-t3-medium", props.active ? "text-foreground" : "text-foreground-muted")}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ResultStateIcon(props: { readonly state: MailResultState }) {
  switch (props.state) {
    case "passed":
      return (
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          className="size-5 shrink-0 items-center justify-center rounded-full bg-adaptive-emerald-500-a12-a16"
        >
          <SymbolView
            name="checkmark"
            size={11}
            weight="bold"
            tintColorClassName="accent-adaptive-emerald-600-400"
          />
        </View>
      );
    case "failed":
      return (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="xmark.circle" size={18} tintColorClassName="accent-danger-foreground" />
        </View>
      );
    case "warning":
      return (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView
            name="exclamationmark.triangle"
            size={17}
            tintColorClassName="accent-warning-foreground"
          />
        </View>
      );
    case "info":
      return (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="info.circle" size={18} tintColorClassName="accent-icon-muted" />
        </View>
      );
  }
}

function RowCommentItem(props: {
  readonly comment: ResultComment;
  readonly sent: boolean;
  readonly onEdit?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { comment, sent, onEdit, onRemove } = props;
  const direction = textDirection(comment.text);
  const body = (
    <Text
      textRole="footnote"
      className={cn("min-w-0 flex-1", sent ? "text-foreground-muted" : "text-foreground")}
      style={direction ? { writingDirection: direction } : undefined}
    >
      {comment.text}
    </Text>
  );

  return (
    <View
      className={cn(
        "flex-row items-start gap-2 rounded-xl border px-3 py-2.5",
        sent ? "border-border bg-subtle" : "border-primary/35 bg-primary/10",
      )}
    >
      <View className="pt-0.5" accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView
          name="bubble.left"
          size={14}
          tintColorClassName={sent ? "accent-icon-muted" : "accent-primary"}
        />
      </View>
      {onEdit !== undefined ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={comment.text}
          onPress={onEdit}
          className="min-w-0 flex-1 active:opacity-75"
        >
          {body}
        </Pressable>
      ) : (
        body
      )}
      {onRemove !== undefined ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Delete comment`}
          onPress={onRemove}
          hitSlop={8}
          className="size-7 shrink-0 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView name="trash" size={14} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
    </View>
  );
}

function ResultCommentEditor(props: {
  readonly text: string;
  readonly canSave: boolean;
  readonly problemMessage: string | null;
  readonly onFocusContainer?: ((node: ViewInstance | null) => void) | undefined;
  readonly onChangeText: (text: string) => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const gt = useGT();
  const containerRef = useRef<ViewInstance>(null);
  return (
    <View
      ref={containerRef}
      collapsable={false}
      className="gap-2.5 rounded-xl border border-border bg-screen p-3"
    >
      <TextInput
        multiline
        autoFocus
        accessibilityLabel={gt`Comment on this row…`}
        placeholder={gt`Comment on this row…`}
        placeholderTextColorClassName="accent-placeholder"
        selectionColorClassName="accent-focus/32"
        cursorColorClassName="accent-focus"
        selectionHandleColorClassName="accent-focus"
        value={props.text}
        onFocus={() => props.onFocusContainer?.(containerRef.current)}
        onBlur={() => props.onFocusContainer?.(null)}
        onChangeText={props.onChangeText}
        className="min-h-[60px] text-sm text-foreground"
      />
      {props.problemMessage !== null ? (
        <Text accessibilityRole="alert" textRole="caption" className="text-danger-foreground">
          {props.problemMessage}
        </Text>
      ) : null}
      <View className="flex-row items-center justify-end gap-2">
        <Button label={gt`Cancel`} size="compact" tone="text" onPress={props.onCancel} />
        <Button
          label={gt`Save comment`}
          size="compact"
          tone="primary"
          disabled={!props.canSave}
          onPress={props.onSave}
        />
      </View>
    </View>
  );
}
