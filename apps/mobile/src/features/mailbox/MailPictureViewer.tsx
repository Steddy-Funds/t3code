import {
  type MailPicture,
  mailPicturesOf,
  mailPictureTitle,
  type MailPin,
  mailPinsOn,
} from "@t3tools/client-runtime/mail-pins";
import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailFileView,
} from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { MediaVideoPlayer } from "../../components/MediaVideoPlayer";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { uuidv4 } from "../../lib/uuid";
import { useImageAssetUrlState, useRefreshAssetUrl } from "../../state/assets";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import type { MailCardOverlayActions } from "./cards/MailCardsContext";
import type { MailPins, OpenedMailPicture } from "./MailPins";

type VariantSide = "desktop" | "mobile";

interface PinCard {
  readonly kind: "new" | "waiting" | "sent";
  readonly id: string;
  readonly file: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
}

const PIN_MARKER_SIZE = 28;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function initialSideOf(
  picture: MailPicture | undefined,
  at: OpenedMailPicture,
  preferMobile: boolean,
): VariantSide {
  if (picture?.mobile === undefined) return "desktop";
  if (at.file === picture.mobile.name) return "mobile";
  if (at.pinId !== undefined && at.file === picture.file.name) return "desktop";
  return preferMobile ? "mobile" : "desktop";
}

function findPictureIndex(pictures: ReadonlyArray<MailPicture>, fileName: string): number {
  const index = pictures.findIndex(
    ({ file, mobile }) => file.name === fileName || mobile?.name === fileName,
  );
  return index < 0 ? 0 : index;
}

function initialPinCard(pins: MailPins, at: OpenedMailPicture): PinCard | null {
  if (at.pinId === undefined) return null;
  const { sent, waiting } = mailPinsOn(pins.messages, pins.comments, at);
  const waitingPin = waiting.find(({ id }) => id === at.pinId);
  if (waitingPin !== undefined) return { ...waitingPin, kind: "waiting", file: at.file };
  const sentPin = sent.find(({ id }) => id === at.pinId);
  if (sentPin !== undefined) return { ...sentPin, kind: "sent", file: at.file };
  return null;
}

export function MailPictureViewer(props: {
  readonly pins: MailPins;
  readonly at: OpenedMailPicture;
  readonly pictures?: ReadonlyArray<MailPicture> | undefined;
  readonly embedded?: boolean | undefined;
  readonly actionsRef?: RefObject<MailCardOverlayActions | null> | undefined;
  readonly onClosed: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { pins, at, onClosed } = props;
  const { seq } = at;
  const pictures = props.pictures ?? mailPicturesOf(pins.messages, seq);
  const startIndex = findPictureIndex(pictures, at.file);
  const preferMobile = !layout.usesSplitView;
  const [pageIndex, setPageIndex] = useState(startIndex);
  const [pageWidth, setPageWidth] = useState(windowWidth);
  const [sideByName, setSideByName] = useState<Readonly<Record<string, VariantSide>>>(() => {
    const first = pictures[startIndex];
    if (first === undefined) return {};
    return { [first.file.name]: initialSideOf(first, at, preferMobile) };
  });
  const [limitNotice, setLimitNotice] = useState(false);
  const [card, setCard] = useState<PinCard | null>(() => initialPinCard(pins, at));
  const scrollRef = useRef<ScrollViewInstance>(null);
  const alignedWidthRef = useRef(0);

  const savedRef = useRef<{ readonly id: string; readonly text: string } | null>(null);
  const latestRef = useRef({ card, pins, seq });
  latestRef.current = { card, pins, seq };

  const clearCard = () => {
    latestRef.current = { ...latestRef.current, card: null };
    setCard(null);
  };

  const savePendingCard = (clearEditor: boolean): boolean => {
    const current = latestRef.current;
    const active = current.card;
    if (active === null) return false;
    const { kind, id, file, x, y, text } = active;
    const trimmed = text.trim();
    const savedText =
      savedRef.current?.id === id
        ? savedRef.current.text
        : current.pins.comments.find((comment) => comment.id === id)?.text;
    let saved = false;
    if (current.pins.canComment && kind !== "sent" && trimmed !== "" && trimmed !== savedText) {
      saved = current.pins.save({ id, seq: current.seq, file, x, y, text: trimmed });
      if (saved) savedRef.current = { id, text: trimmed };
    }
    if (clearEditor) {
      latestRef.current = { ...current, card: null };
      setCard(null);
    } else if (saved && kind === "new") {
      const waitingCard: PinCard = { ...active, kind: "waiting" };
      latestRef.current = { ...current, card: waitingCard };
      setCard(waitingCard);
    }
    return saved;
  };

  const commitDraftCard = () => {
    savePendingCard(true);
  };

  const registerEditorRef = useRef(pins.registerEditor);
  registerEditorRef.current = pins.registerEditor;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes an unsaved pin comment to the mail draft when backgrounded, delayed, or unmounted
  useEffect(() => {
    const unregister = registerEditorRef.current?.(() => {
      savePendingCard(false);
    });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" && savePendingCard(false)) latestRef.current.pins.flushDraft?.();
    });
    return () => {
      subscription.remove();
      unregister?.();
      if (savePendingCard(false)) latestRef.current.pins.flushDraft?.();
    };
  }, []);

  useImperativeHandle(props.actionsRef, () => ({
    flush: commitDraftCard,
    dismissActive: () => {
      if (latestRef.current.card === null) return false;
      commitDraftCard();
      return true;
    },
  }));

  const currentPicture = pictures[pageIndex];
  if (currentPicture === undefined) return null;

  const sideFor = (picture: MailPicture): VariantSide => {
    if (picture.mobile === undefined) return "desktop";
    return sideByName[picture.file.name] ?? (preferMobile ? "mobile" : "desktop");
  };

  const currentSide = sideFor(currentPicture);
  const currentFile =
    currentSide === "mobile" && currentPicture.mobile !== undefined
      ? currentPicture.mobile
      : currentPicture.file;
  const title = mailPictureTitle(currentPicture);
  const captionText = [currentPicture.file.caption?.trim() || title, currentPicture.file.group]
    .filter(Boolean)
    .join(" · ");

  const closeViewer = () => {
    commitDraftCard();
    onClosed();
  };

  const switchSide = (next: VariantSide) => {
    if (next === currentSide) return;
    commitDraftCard();
    setSideByName((current) => ({ ...current, [currentPicture.file.name]: next }));
  };

  const jumpTo = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= pictures.length || nextIndex === pageIndex) return;
    commitDraftCard();
    setLimitNotice(false);
    setPageIndex(nextIndex);
    scrollRef.current?.scrollTo({ x: nextIndex * pageWidth, animated: true });
  };

  const handleMomentumEnd = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const width = event.nativeEvent.layoutMeasurement.width || pageWidth;
    if (width <= 0) return;
    const next = Math.max(
      0,
      Math.min(pictures.length - 1, Math.round(event.nativeEvent.contentOffset.x / width)),
    );
    if (next !== pageIndex) {
      commitDraftCard();
      setLimitNotice(false);
      setPageIndex(next);
    }
  };

  const startPin = (file: string, point: { readonly x: number; readonly y: number }) => {
    if (!pins.canComment) return;
    if (pins.comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      setLimitNotice(true);
      return;
    }
    setLimitNotice(false);
    commitDraftCard();
    setCard({ kind: "new", id: uuidv4(), file, ...point, text: "" });
  };

  const activePins = mailPinsOn(pins.messages, pins.comments, { seq, file: currentFile.name });
  const nextPinNumber =
    Math.max(0, ...[...activePins.sent, ...activePins.waiting].map(({ pin }) => pin)) + 1;
  const activeCardNumber =
    [...activePins.sent, ...activePins.waiting].find(({ id }) => id === card?.id)?.pin ??
    nextPinNumber;
  const cardHeading =
    currentPicture.mobile === undefined
      ? gt`Pin ${{ number: activeCardNumber }} · ${{ title }}`
      : currentSide === "mobile"
        ? gt`Pin ${{ number: activeCardNumber }} · ${{ title }} (Mobile)`
        : gt`Pin ${{ number: activeCardNumber }} · ${{ title }} (Desktop)`;

  const content = (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      className="flex-1 bg-black"
    >
      <View
        style={{
          paddingTop: Math.max(insets.top, 12),
          paddingLeft: Math.max(insets.left, 12),
          paddingRight: Math.max(insets.right, 12),
        }}
        className="flex-row items-center justify-between gap-2 pb-2"
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close picture`}
          onPress={closeViewer}
          hitSlop={8}
          className="size-[44px] items-center justify-center rounded-full bg-white/12 active:opacity-70"
        >
          <SymbolView name="xmark" size={18} tintColor="#ffffff" />
        </Pressable>

        {currentPicture.mobile !== undefined ? (
          <View
            accessibilityRole="tablist"
            accessibilityLabel={gt`Desktop and mobile`}
            className="flex-row rounded-full bg-white/14 p-0.5"
          >
            <VariantButton
              label={gt`Mobile`}
              active={currentSide === "mobile"}
              onPress={() => switchSide("mobile")}
            />
            <VariantButton
              label={gt`Desktop`}
              active={currentSide === "desktop"}
              onPress={() => switchSide("desktop")}
            />
          </View>
        ) : (
          <View className="flex-1" />
        )}

        <View
          accessibilityLiveRegion="polite"
          className="min-w-[44px] items-end justify-center px-1"
        >
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="font-t3-semibold tabular-nums text-white"
          >
            {`${pageIndex + 1} / ${pictures.length}`}
          </Text>
        </View>
      </View>

      {limitNotice ? (
        <View
          accessibilityLiveRegion="polite"
          className="mx-4 mb-2 flex-row items-center gap-2 rounded-xl bg-amber-950/90 px-3 py-2"
        >
          <Text textRole="caption" className="min-w-0 flex-1 text-amber-200">
            {`${gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`}. ${gt`Send these first, then go on.`}`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss message`}
            onPress={() => setLimitNotice(false)}
            hitSlop={8}
            className="size-6 items-center justify-center"
          >
            <SymbolView name="xmark" size={13} tintColor="#fde68a" />
          </Pressable>
        </View>
      ) : null}

      <View
        className="min-h-0 flex-1"
        onLayout={(event) => {
          const nextWidth = event.nativeEvent.layout.width;
          if (nextWidth <= 0) return;
          if (nextWidth !== pageWidth) setPageWidth(nextWidth);
          if (alignedWidthRef.current !== nextWidth) {
            alignedWidthRef.current = nextWidth;
            if (pageIndex > 0) {
              requestAnimationFrame(() =>
                scrollRef.current?.scrollTo({ x: pageIndex * nextWidth, animated: false }),
              );
            }
          }
        }}
      >
        <ScrollView
          ref={scrollRef}
          horizontal
          pagingEnabled
          scrollEnabled={card === null && pictures.length > 1}
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: startIndex * pageWidth, y: 0 }}
          onMomentumScrollEnd={handleMomentumEnd}
        >
          {pictures.map((item, index) => {
            const side = sideFor(item);
            const file = side === "mobile" && item.mobile !== undefined ? item.mobile : item.file;
            return (
              <View key={item.file.name} style={{ width: pageWidth, flex: 1 }}>
                <ViewerStage
                  pins={pins}
                  seq={seq}
                  file={file}
                  active={index === pageIndex}
                  card={card?.file === file.name ? card : null}
                  onSelectPin={(pin, kind) => {
                    if (card?.id === pin.id) return;
                    commitDraftCard();
                    setCard({ ...pin, kind, file: file.name });
                  }}
                  onPlacePin={(point) => startPin(file.name, point)}
                />
              </View>
            );
          })}
        </ScrollView>
      </View>

      {card !== null ? (
        <View
          style={{
            paddingBottom: Math.max(insets.bottom, 12),
            paddingLeft: Math.max(insets.left, 16),
            paddingRight: Math.max(insets.right, 16),
          }}
          className="border-t border-white/15 bg-neutral-950 pt-3"
        >
          <View className="flex-row items-center justify-between gap-2 pb-2">
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-semibold text-white/80"
            >
              {cardHeading}
            </Text>
            {card.kind === "waiting" && pins.canComment ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Delete pin`}
                onPress={() => {
                  if (pins.remove([card.id])) clearCard();
                }}
                hitSlop={8}
                className="size-9 items-center justify-center rounded-full bg-white/10 active:opacity-70"
              >
                <SymbolView name="trash" size={16} tintColor="#f87171" />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close`}
              onPress={clearCard}
              hitSlop={8}
              className="size-9 items-center justify-center rounded-full bg-white/10 active:opacity-70"
            >
              <SymbolView name="xmark" size={15} tintColor="#ffffff" />
            </Pressable>
          </View>
          {card.kind === "sent" || !pins.canComment ? (
            <Text
              selectable
              textRole="body"
              className="pb-1 text-white"
              style={
                textDirection(card.text)
                  ? { writingDirection: textDirection(card.text) }
                  : undefined
              }
            >
              {card.text}
            </Text>
          ) : (
            <View className="gap-2.5">
              <TextInput
                autoFocus
                multiline
                maxLength={MAIL_COMMENT_MAX_CHARS}
                accessibilityLabel={gt`Comment on this spot…`}
                placeholder={gt`Comment on this spot…`}
                placeholderTextColor="rgba(255, 255, 255, 0.48)"
                value={card.text}
                onChangeText={(text) =>
                  setCard({ ...card, text: text.slice(0, MAIL_COMMENT_MAX_CHARS) })
                }
                className="max-h-28 min-h-[44px] rounded-xl border border-white/15 bg-white/8 px-3 py-2.5 text-sm text-white"
                style={{ color: "#ffffff" }}
              />
              <View className="flex-row items-center justify-end gap-2">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Cancel`}
                  onPress={clearCard}
                  className="min-h-10 items-center justify-center rounded-full bg-white/12 px-5 active:opacity-70"
                >
                  <Text textRole="body" className="font-t3-medium text-white">
                    {gt`Cancel`}
                  </Text>
                </Pressable>
                <Button
                  label={gt`Save comment`}
                  tone="primary"
                  size="compact"
                  disabled={card.text.trim() === ""}
                  onPress={() => {
                    if (
                      pins.save({
                        id: card.id,
                        seq,
                        file: card.file,
                        x: card.x,
                        y: card.y,
                        text: card.text,
                      })
                    ) {
                      savedRef.current = { id: card.id, text: card.text.trim() };
                      clearCard();
                    }
                  }}
                />
              </View>
            </View>
          )}
        </View>
      ) : (
        <View
          style={{
            paddingBottom: Math.max(insets.bottom, 12),
            paddingLeft: Math.max(insets.left, 16),
            paddingRight: Math.max(insets.right, 16),
          }}
          className="flex-row items-center gap-2 border-t border-white/10 bg-black/90 pt-2.5"
        >
          {pictures.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Previous picture`}
              accessibilityState={{ disabled: pageIndex === 0 }}
              disabled={pageIndex === 0}
              onPress={() => jumpTo(pageIndex - 1)}
              hitSlop={8}
              className={cn(
                "size-10 items-center justify-center rounded-full bg-white/10",
                pageIndex === 0 ? "opacity-30" : "active:opacity-70",
              )}
            >
              <SymbolView name="chevron.left" size={16} tintColor="#ffffff" />
            </Pressable>
          ) : null}
          <View className="min-w-0 flex-1 items-center">
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="text-center font-t3-medium text-white/85"
            >
              {captionText}
            </Text>
          </View>
          {pictures.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Next picture`}
              accessibilityState={{ disabled: pageIndex === pictures.length - 1 }}
              disabled={pageIndex === pictures.length - 1}
              onPress={() => jumpTo(pageIndex + 1)}
              hitSlop={8}
              className={cn(
                "size-10 items-center justify-center rounded-full bg-white/10",
                pageIndex === pictures.length - 1 ? "opacity-30" : "active:opacity-70",
              )}
            >
              <SymbolView name="chevron.right" size={16} tintColor="#ffffff" />
            </Pressable>
          ) : null}
        </View>
      )}
    </KeyboardAvoidingView>
  );

  if (props.embedded) return content;

  return (
    <Modal
      visible
      animationType="fade"
      presentationStyle="fullScreen"
      statusBarTranslucent
      onRequestClose={() => {
        if (card !== null) commitDraftCard();
        else closeViewer();
      }}
    >
      {content}
    </Modal>
  );
}

function VariantButton(props: {
  readonly label: string;
  readonly active: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      className={cn(
        "min-h-[34px] justify-center rounded-full px-3.5 py-1",
        props.active ? "bg-white" : "bg-transparent active:opacity-70",
      )}
    >
      <Text
        textRole="footnote"
        numberOfLines={1}
        className={cn("font-t3-semibold", props.active ? "text-black" : "text-white/80")}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ViewerStage(props: {
  readonly pins: MailPins;
  readonly seq: number;
  readonly file: MailFileView;
  readonly active: boolean;
  readonly card: PinCard | null;
  readonly onSelectPin: (pin: MailPin, kind: "sent" | "waiting") => void;
  readonly onPlacePin: (point: { readonly x: number; readonly y: number }) => void;
}) {
  const gt = useGT();
  const { pins, seq, file, active, card, onSelectPin, onPlacePin } = props;
  const { environmentId, mailId } = pins.mailRef;
  const isVideo = mailFileShows(file) === "video";
  const resource =
    file.state === "here" ? ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const) : null;
  const asset = useImageAssetUrlState(environmentId, resource);
  const refreshAssetUrl = useRefreshAssetUrl(environmentId, isVideo ? resource : null);
  const src = asset._tag === "Success" ? asset.url : null;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [imageSize, setImageSize] = useState<{
    readonly src: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);

  const problem =
    file.state === "arriving"
      ? gt`This picture is still on its way.`
      : file.state === "failed"
        ? gt`This picture didn't arrive.`
        : file.state === "left_with_sender"
          ? gt`The mailbox machine is out of space, so this picture stayed with its sender.`
          : asset._tag === "Failure" || (src !== null && failedSrc === src)
            ? gt`This picture couldn't be loaded.`
            : null;

  if (problem !== null) {
    return (
      <View className="flex-1 items-center justify-center px-6">
        <Text accessibilityRole="alert" textRole="body" className="text-center text-white/75">
          {problem}
        </Text>
      </View>
    );
  }

  if (isVideo && resource !== null) {
    return (
      <View className="flex-1 items-center justify-center px-3">
        <MediaVideoPlayer
          uri={src}
          resolvePlaybackUri={refreshAssetUrl}
          name={file.caption ?? file.name}
          thumbnailKey={`mail-video:${environmentId}:${mailId}:${file.sha256}`}
          thumbnailVisible={active}
          visible={active}
          fitToVideo
          unavailable={asset._tag === "Failure"}
        />
      </View>
    );
  }

  if (src === null) {
    return (
      <View className="flex-1 items-center justify-center">
        <AppActivityIndicator color="#ffffff" />
      </View>
    );
  }

  const decoded = imageSize?.src === src ? imageSize : null;
  const fitted =
    decoded !== null &&
    decoded.width > 0 &&
    decoded.height > 0 &&
    stageSize.width > 0 &&
    stageSize.height > 0
      ? (() => {
          const scale = Math.min(
            stageSize.width / decoded.width,
            stageSize.height / decoded.height,
          );
          return {
            width: Math.max(1, decoded.width * scale),
            height: Math.max(1, decoded.height * scale),
          };
        })()
      : null;

  const { sent, waiting } = mailPinsOn(pins.messages, pins.comments, { seq, file: file.name });
  const nextNumber = Math.max(0, ...[...sent, ...waiting].map(({ pin }) => pin)) + 1;

  const handlePressImage = (event: GestureResponderEvent) => {
    if (!pins.canComment || fitted === null) return;
    const { locationX, locationY } = event.nativeEvent;
    onPlacePin({
      x: clamp01(locationX / fitted.width),
      y: clamp01(locationY / fitted.height),
    });
  };

  return (
    <View
      className="flex-1 items-center justify-center px-2 py-1"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        if (width > 0 && height > 0) setStageSize({ width: width - 16, height: height - 8 });
      }}
    >
      <View
        style={
          fitted !== null
            ? { width: fitted.width, height: fitted.height }
            : { width: "100%", height: "100%" }
        }
        className="relative items-center justify-center"
      >
        <Image
          source={{
            uri: src,
            cacheKey: resource ? assetImageCacheKey(environmentId, resource) : undefined,
          }}
          contentFit="contain"
          cachePolicy="memory-disk"
          accessible={false}
          style={StyleSheet.absoluteFill}
          onLoad={(event) => {
            if (event.source.width > 0 && event.source.height > 0) {
              setImageSize({ src, width: event.source.width, height: event.source.height });
            }
          }}
          onError={() => setFailedSrc(src)}
        />
        {fitted !== null ? (
          <>
            <Pressable
              accessibilityRole={pins.canComment ? "button" : "image"}
              accessibilityLabel={
                pins.canComment
                  ? gt`Tap to place a comment pin on ${{ name: file.caption ?? file.name }}`
                  : (file.caption ?? file.name)
              }
              onPress={handlePressImage}
              style={StyleSheet.absoluteFill}
            />
            {sent.map((pin) => (
              <PinDot
                key={pin.id}
                x={pin.x * fitted.width}
                y={pin.y * fitted.height}
                number={pin.pin}
                quiet
                active={card?.id === pin.id}
                label={gt`Pin ${{ number: pin.pin }}: ${{ comment: pin.text }}`}
                onPress={() => onSelectPin(pin, "sent")}
              />
            ))}
            {waiting.map((pin) => (
              <PinDot
                key={pin.id}
                x={pin.x * fitted.width}
                y={pin.y * fitted.height}
                number={pin.pin}
                quiet={false}
                active={card?.id === pin.id}
                label={gt`Pin ${{ number: pin.pin }}: ${{ comment: pin.text }}`}
                onPress={() => onSelectPin(pin, "waiting")}
              />
            ))}
            {card?.kind === "new" && !waiting.some((pin) => pin.id === card.id) ? (
              <PinDot
                x={card.x * fitted.width}
                y={card.y * fitted.height}
                number={nextNumber}
                quiet={false}
                active
                label={gt`New pin ${{ number: nextNumber }}`}
              />
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}

function PinDot(props: {
  readonly x: number;
  readonly y: number;
  readonly number: number;
  readonly quiet: boolean;
  readonly active: boolean;
  readonly label: string;
  readonly onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.onPress === undefined}
      onPress={props.onPress}
      hitSlop={8}
      style={{
        position: "absolute",
        left: props.x - PIN_MARKER_SIZE / 2,
        top: props.y - PIN_MARKER_SIZE / 2,
        width: PIN_MARKER_SIZE,
        height: PIN_MARKER_SIZE,
      }}
      className={cn(
        "items-center justify-center rounded-full border-2",
        props.active
          ? "border-white bg-primary"
          : props.quiet
            ? "border-white/70 bg-neutral-600"
            : "border-white bg-primary",
      )}
    >
      <Text textRole="caption" numberOfLines={1} className="font-t3-bold tabular-nums text-white">
        {props.number}
      </Text>
    </Pressable>
  );
}
