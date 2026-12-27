import type { MailPicture } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailCard } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { T, useGT } from "gt-react-native";
import { useImperativeHandle, useRef, useState, type RefObject } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewInstance,
  type ViewInstance,
} from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { EmptyState } from "../../../components/ui/EmptyState";
import { cn } from "../../../lib/cn";
import { useStableCallback } from "../../../lib/useStableCallback";
import { MailDocumentBody } from "../documents/MailDocumentBody";
import { MailPictureViewer } from "../MailPictureViewer";
import { useMailPins } from "../MailPins";
import { MailTextCommentModalHost, useMailTextCommentModalDismiss } from "../MailTextComments";
import { MailCardBeforeAfterView } from "./MailCardBeforeAfterView";
import { MailCardPresetIcon, MailCardPreviewCard } from "./MailCardPreview";
import { MailCardResultsSummaryBadge, MailCardResultsView } from "./MailCardResultsView";
import {
  useMailCards,
  type CardFocusTarget,
  type MailCardOverlayActions,
  type ResolvedCardLayer,
} from "./MailCardsContext";
import { mailCardGalleryPictures, mailHtmlCommentsOn, type HtmlComment } from "./mailCardsLogic";

interface EmbeddedPictureState {
  readonly forOpening: number;
  readonly seq: number;
  readonly file: string;
  readonly pictures?: ReadonlyArray<MailPicture> | undefined;
  readonly opening: number;
}

export function MailCardStackModal(props: {
  readonly stack: ReadonlyArray<ResolvedCardLayer>;
  readonly topActionsRef: RefObject<MailCardOverlayActions | null>;
  readonly onOpenFull: () => void;
  readonly onCloseTop: () => void;
}) {
  const { stack, topActionsRef, onOpenFull, onCloseTop } = props;
  const dismissTextComment = useMailTextCommentModalDismiss();

  const handleRequestClose = () => {
    if (dismissTextComment?.()) return;
    if (topActionsRef.current?.dismissActive?.()) return;
    if (topActionsRef.current !== null && !topActionsRef.current.flush()) return;
    onCloseTop();
  };

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={handleRequestClose}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1">
          {stack.map((layer, index) => {
            const active = index === stack.length - 1;
            return (
              <View
                key={layer.entry.opening}
                pointerEvents={active ? "auto" : "none"}
                accessibilityElementsHidden={!active}
                importantForAccessibility={active ? "auto" : "no-hide-descendants"}
                style={[StyleSheet.absoluteFill, { zIndex: index }]}
              >
                <MailCardLayer
                  active={active}
                  stage={layer.entry.stage}
                  message={layer.message}
                  cardId={layer.entry.cardId}
                  card={layer.card}
                  opening={layer.entry.opening}
                  focus={layer.entry.focus}
                  layerActionsRef={active ? topActionsRef : undefined}
                  onOpenFull={onOpenFull}
                  onClose={onCloseTop}
                />
              </View>
            );
          })}
          <MailTextCommentModalHost />
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

function MailCardLayer(props: {
  readonly active: boolean;
  readonly stage: "preview" | "full";
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly opening: number;
  readonly focus?: CardFocusTarget | undefined;
  readonly layerActionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
  readonly onOpenFull: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const pins = useMailPins();
  const { mail, mailRef, machine, notifyEditorClosed } = useMailCards();
  const {
    active,
    stage,
    message,
    cardId,
    card,
    opening,
    focus,
    layerActionsRef,
    onOpenFull,
    onClose,
  } = props;
  const actionsRef = useRef<MailCardOverlayActions | null>(null);
  const embeddedActionsRef = useRef<MailCardOverlayActions | null>(null);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const contentRef = useRef<ViewInstance>(null);
  const viewportHeightRef = useRef(0);
  const focusedEditorRef = useRef<ViewInstance | null>(null);
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));
  const [embeddedPicture, setEmbeddedPicture] = useState<EmbeddedPictureState | null>(null);

  const scrollEditorIntoView = useStableCallback((node: ViewInstance) => {
    const host = contentRef.current;
    if (!host || typeof node.measureLayout !== "function") return;
    node.measureLayout(
      host,
      (_x, y, _width, height) => {
        const viewport = viewportHeightRef.current;
        const target =
          viewport > 0
            ? Math.min(Math.max(0, y - 16), Math.max(0, y + height + 32 - viewport))
            : Math.max(0, y - 16);
        scrollRef.current?.scrollTo({ y: target, animated: true });
      },
      () => undefined,
    );
  });

  const handleFocusEditor = useStableCallback((node: ViewInstance | null) => {
    focusedEditorRef.current = node;
    if (node !== null) scrollEditorIntoView(node);
  });

  const openEmbeddedPicture = (
    seq: number,
    file: string,
    pictures?: ReadonlyArray<MailPicture>,
  ) => {
    setEmbeddedPicture((last) => ({
      forOpening: opening,
      seq,
      file,
      pictures,
      opening: (last?.opening ?? 0) + 1,
    }));
  };

  const activeEmbeddedPicture =
    stage === "full" && embeddedPicture !== null && embeddedPicture.forOpening === opening
      ? embeddedPicture
      : null;

  useImperativeHandle(layerActionsRef, () => ({
    flush: () => {
      if (stage === "preview") return true;
      if (activeEmbeddedPicture !== null) {
        return embeddedActionsRef.current?.flush() ?? true;
      }
      return actionsRef.current?.flush() ?? true;
    },
    dismissActive: () => {
      if (stage === "preview") return false;
      if (activeEmbeddedPicture !== null) {
        if (embeddedActionsRef.current?.dismissActive?.()) return true;
        if (embeddedActionsRef.current !== null && !embeddedActionsRef.current.flush()) return true;
        setEmbeddedPicture(null);
        return true;
      }
      return actionsRef.current?.dismissActive?.() ?? false;
    },
  }));

  const closeFull = () => {
    if (actionsRef.current !== null && !actionsRef.current.flush()) return;
    onClose();
  };

  const galleryPictures =
    stage === "full" && card.full.preset === "gallery"
      ? mailCardGalleryPictures(message, card.full.pictures)
      : null;
  const firstGalleryPicture = galleryPictures?.[0];
  const isHtmlPlaceholder = stage === "full" && card.full.preset === "html";
  const titleDirection = textDirection(card.title);

  const showingEmbeddedPicture = activeEmbeddedPicture !== null;

  if (stage === "preview") {
    return (
      <MailCardPreviewCard
        active={active}
        mail={mail}
        mailRef={mailRef}
        message={message}
        cardId={cardId}
        card={card}
        onOpenFull={onOpenFull}
        onClose={onClose}
      />
    );
  }

  if (firstGalleryPicture !== undefined && galleryPictures !== null) {
    return (
      <MailPictureViewer
        key={`gallery:${opening}`}
        embedded
        pins={pins}
        at={{
          mailId: pins.mailRef.mailId,
          seq: message.seq,
          file: firstGalleryPicture.file.name,
          opening,
        }}
        pictures={galleryPictures}
        actionsRef={actionsRef}
        onEditorClosed={notifyEditorClosed}
        onClosed={closeFull}
      />
    );
  }

  return (
    <View className="flex-1">
      <View
        pointerEvents={showingEmbeddedPicture ? "none" : "auto"}
        accessibilityElementsHidden={showingEmbeddedPicture}
        importantForAccessibility={showingEmbeddedPicture ? "no-hide-descendants" : "auto"}
        className="flex-1 bg-screen"
        style={keyboardHeight > 0 ? { paddingBottom: keyboardHeight } : undefined}
      >
        <View
          style={{
            paddingTop: Math.max(insets.top, 12),
            paddingLeft: Math.max(insets.left, 12),
            paddingRight: Math.max(insets.right, 12),
            borderBottomWidth: StyleSheet.hairlineWidth,
          }}
          className="flex-row items-center gap-2 border-border bg-header pb-2.5"
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={active ? gt`Close` : undefined}
            disabled={!active}
            onPress={closeFull}
            hitSlop={8}
            className="size-10 shrink-0 items-center justify-center rounded-full active:bg-subtle"
          >
            <SymbolView name="xmark" size={16} tintColorClassName="accent-icon" />
          </Pressable>
          {isHtmlPlaceholder ? (
            <View className="flex-1" />
          ) : (
            <>
              <MailCardPresetIcon card={card} size={16} />
              <Text
                accessibilityRole="header"
                textRole="headline"
                numberOfLines={1}
                className="min-w-0 flex-1 font-t3-semibold text-foreground"
                style={titleDirection ? { writingDirection: titleDirection } : undefined}
              >
                {card.title}
              </Text>
              {card.full.preset === "results" ? (
                <MailCardResultsSummaryBadge rows={card.full.rows} />
              ) : null}
            </>
          )}
        </View>

        <ScrollView
          ref={scrollRef}
          className="flex-1"
          keyboardShouldPersistTaps="always"
          keyboardDismissMode="interactive"
          onLayout={(event) => {
            const nextHeight = event.nativeEvent.layout.height;
            const prevHeight = viewportHeightRef.current;
            viewportHeightRef.current = nextHeight;
            if (
              focusedEditorRef.current !== null &&
              keyboardHeight > 0 &&
              Math.abs(nextHeight - prevHeight) >= 1
            ) {
              scrollEditorIntoView(focusedEditorRef.current);
            }
          }}
          contentContainerStyle={{
            paddingTop: 16,
            paddingBottom: keyboardHeight > 0 ? 24 : Math.max(insets.bottom, 24),
            paddingLeft: Math.max(insets.left, 16),
            paddingRight: Math.max(insets.right, 16),
            flexGrow: isHtmlPlaceholder ? 1 : undefined,
          }}
        >
          <View
            ref={contentRef}
            collapsable={false}
            className={cn(
              "w-full max-w-[720px] self-center",
              isHtmlPlaceholder && "flex-1 justify-center",
            )}
          >
            {card.full.preset === "gallery" ? (
              <View className="py-10">
                <Text textRole="footnote" className="text-center text-foreground-muted">
                  <T>No pictures in this card.</T>
                </Text>
              </View>
            ) : card.full.preset === "document" ? (
              <MailDocumentBody
                environmentId={mailRef.environmentId}
                mailId={mailRef.mailId}
                machine={machine}
                message={message}
                fileName={card.full.file}
                allowPlainText
                onOpenPicture={(seq, file) => openEmbeddedPicture(seq, file)}
              />
            ) : card.full.preset === "results" ? (
              <MailCardResultsView
                key={`results:${message.seq}:${cardId}:${opening}`}
                seq={message.seq}
                cardId={cardId}
                card={card}
                rows={card.full.rows}
                initialRowId={focus?.rowId}
                onScrollToRow={(y) =>
                  scrollRef.current?.scrollTo({ y: Math.max(0, y), animated: false })
                }
                onFocusEditor={handleFocusEditor}
                actionsRef={actionsRef}
              />
            ) : card.full.preset === "before_after" ? (
              <MailCardBeforeAfterView
                key={`before-after:${message.seq}:${cardId}:${opening}`}
                message={message}
                pairs={card.full.pairs}
                initialPairIndex={focus?.pairIndex}
                initialSide={focus?.side}
                onOpenPicture={openEmbeddedPicture}
              />
            ) : (
              <MailCardHtmlPlaceholder seq={message.seq} cardId={cardId} title={card.title} />
            )}
          </View>
        </ScrollView>
      </View>
      {activeEmbeddedPicture !== null ? (
        <View style={StyleSheet.absoluteFill}>
          <MailPictureViewer
            key={`embedded:${activeEmbeddedPicture.opening}`}
            embedded
            pins={pins}
            at={{
              mailId: pins.mailRef.mailId,
              seq: activeEmbeddedPicture.seq,
              file: activeEmbeddedPicture.file,
              opening: activeEmbeddedPicture.opening,
            }}
            pictures={activeEmbeddedPicture.pictures}
            actionsRef={embeddedActionsRef}
            onEditorClosed={notifyEditorClosed}
            onClosed={() => setEmbeddedPicture(null)}
          />
        </View>
      ) : null}
    </View>
  );
}

function MailCardHtmlPlaceholder(props: {
  readonly seq: number;
  readonly cardId: string;
  readonly title: string;
}) {
  const gt = useGT();
  const { messages, comments, canComment, removeComments } = useMailCards();
  const htmlComments = mailHtmlCommentsOn(messages, comments, {
    seq: props.seq,
    card: props.cardId,
  });

  return (
    <View className="gap-4">
      <EmptyState
        variant="plain"
        icon="desktopcomputer"
        title={props.title}
        detail={gt`Interactive views open on web or desktop.`}
      />
      {htmlComments.sent.length > 0 || htmlComments.waiting.length > 0 ? (
        <View className="gap-2">
          {htmlComments.sent.map((comment) => (
            <HtmlCommentRow key={comment.id} comment={comment} sent />
          ))}
          {htmlComments.waiting.map((comment) => (
            <HtmlCommentRow
              key={comment.id}
              comment={comment}
              sent={false}
              onRemove={canComment ? () => removeComments([comment.id]) : undefined}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function HtmlCommentRow(props: {
  readonly comment: HtmlComment;
  readonly sent: boolean;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { comment, sent, onRemove } = props;
  const textDir = textDirection(comment.text);
  const quoteDir = comment.on.quote === undefined ? undefined : textDirection(comment.on.quote);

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
      <View className="min-w-0 flex-1 gap-1">
        {comment.on.part !== undefined ? (
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {comment.on.part}
          </Text>
        ) : null}
        {comment.on.quote !== undefined ? (
          <View className="border-l-2 border-border pl-2">
            <Text
              textRole="caption"
              numberOfLines={2}
              className="italic text-foreground-muted"
              style={quoteDir ? { writingDirection: quoteDir } : undefined}
            >
              {comment.on.quote}
            </Text>
          </View>
        ) : null}
        <Text
          textRole="footnote"
          className={sent ? "text-foreground-muted" : "text-foreground"}
          style={textDir ? { writingDirection: textDir } : undefined}
        >
          {comment.text}
        </Text>
      </View>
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
