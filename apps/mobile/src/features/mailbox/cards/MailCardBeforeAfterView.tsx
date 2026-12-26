import type { MailPicture } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailFileView, MailFull } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../../components/ui/FilePreviewModal";
import { assetImageCacheKey } from "../../../lib/assetImageSource";
import { cn } from "../../../lib/cn";
import { useImageAssetUrlState } from "../../../state/assets";
import { MailDocumentBody } from "../documents/MailDocumentBody";
import { MailDownloadRow } from "../MailPictures";
import { MailPinCount, useMailPins } from "../MailPins";
import { useMailCards } from "./MailCardsContext";
import { mailCardBeforeAfterKind, mailCardGalleryPictures } from "./mailCardsLogic";

type Pair = Extract<MailFull, { readonly preset: "before_after" }>["pairs"][number];
type Side = "before" | "after";

const SIDE_BY_SIDE_MIN_WIDTH = 640;

export function MailCardBeforeAfterView(props: {
  readonly message: AgentMailMessage;
  readonly pairs: ReadonlyArray<Pair>;
  readonly initialPairIndex?: number | undefined;
  readonly initialSide?: Side | undefined;
  readonly onOpenPicture: (
    seq: number,
    file: string,
    pictures?: ReadonlyArray<MailPicture>,
  ) => void;
}) {
  const gt = useGT();
  const { message, pairs, initialPairIndex, initialSide, onOpenPicture } = props;
  const [index, setIndex] = useState(initialPairIndex ?? 0);
  const [containerWidth, setContainerWidth] = useState(0);
  const clamped = Math.max(0, Math.min(index, Math.max(0, pairs.length - 1)));
  const pair = pairs[clamped];
  if (pair === undefined) return null;
  const kind = mailCardBeforeAfterKind(message, pair);
  const sideBySide = containerWidth >= SIDE_BY_SIDE_MIN_WIDTH;
  const startingSide = clamped === (initialPairIndex ?? 0) ? initialSide : undefined;

  return (
    <View
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0 && Math.abs(nextWidth - containerWidth) >= 1) {
          setContainerWidth(nextWidth);
        }
      }}
      className="gap-3"
    >
      {pairs.length > 1 || pair.title !== undefined ? (
        <View className="flex-row items-center justify-between gap-2">
          {pair.title !== undefined ? (
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-semibold text-foreground"
              style={
                textDirection(pair.title)
                  ? { writingDirection: textDirection(pair.title) }
                  : undefined
              }
            >
              {pair.title}
            </Text>
          ) : (
            <View className="flex-1" />
          )}
          {pairs.length > 1 ? (
            <View className="flex-row items-center gap-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Previous pair`}
                onPress={() => setIndex((clamped - 1 + pairs.length) % pairs.length)}
                className="size-9 items-center justify-center rounded-full border border-border bg-card active:bg-subtle"
              >
                <SymbolView name="chevron.left" size={14} tintColorClassName="accent-icon" />
              </Pressable>
              <Text
                textRole="caption"
                className="px-1.5 font-t3-medium tabular-nums text-foreground-muted"
              >
                {`${clamped + 1} / ${pairs.length}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Next pair`}
                onPress={() => setIndex((clamped + 1) % pairs.length)}
                className="size-9 items-center justify-center rounded-full border border-border bg-card active:bg-subtle"
              >
                <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon" />
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {kind === "pictures" ? (
        <PicturePair
          key={`${clamped}:${pair.before}:${pair.after}`}
          message={message}
          pair={pair}
          initialSide={startingSide}
          sideBySide={sideBySide}
          onOpenPicture={onOpenPicture}
        />
      ) : kind === "text" ? (
        <TextPair
          key={`${clamped}:${pair.before}:${pair.after}`}
          message={message}
          pair={pair}
          initialSide={startingSide}
          sideBySide={sideBySide}
          onOpenPicture={onOpenPicture}
        />
      ) : (
        <FallbackPair message={message} pair={pair} />
      )}
    </View>
  );
}

function SideSwitcher(props: {
  readonly active: Side;
  readonly onChange: (side: Side) => void;
  readonly beforeBadge?: number | undefined;
  readonly afterBadge?: number | undefined;
}) {
  const gt = useGT();
  const options: ReadonlyArray<{
    readonly side: Side;
    readonly label: string;
    readonly badge: number;
  }> = [
    { side: "before", label: gt`Before`, badge: props.beforeBadge ?? 0 },
    { side: "after", label: gt`After`, badge: props.afterBadge ?? 0 },
  ];

  return (
    <View
      accessibilityRole="tablist"
      className="flex-row overflow-hidden rounded-xl border border-border bg-subtle p-0.5"
    >
      {options.map(({ side, label, badge }) => {
        const selected = props.active === side;
        return (
          <Pressable
            key={side}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected }}
            onPress={() => props.onChange(side)}
            className={cn(
              "min-h-[36px] flex-1 flex-row items-center justify-center gap-1.5 rounded-lg px-3 py-1.5",
              selected ? "bg-card" : "bg-transparent active:opacity-75",
            )}
          >
            <Text
              textRole="footnote"
              numberOfLines={1}
              className={cn(
                "font-t3-medium",
                selected ? "text-foreground" : "text-foreground-muted",
              )}
            >
              {label}
            </Text>
            {badge > 0 ? (
              <View className="h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1">
                <Text
                  textRole="caption"
                  className="font-t3-semibold tabular-nums text-primary-foreground"
                >
                  {badge}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

function PicturePair(props: {
  readonly message: AgentMailMessage;
  readonly pair: Pair;
  readonly initialSide?: Side | undefined;
  readonly sideBySide: boolean;
  readonly onOpenPicture: (
    seq: number,
    file: string,
    pictures?: ReadonlyArray<MailPicture>,
  ) => void;
}) {
  const gt = useGT();
  const pins = useMailPins();
  const { message, pair, initialSide, sideBySide, onOpenPicture } = props;
  const [activeSide, setActiveSide] = useState<Side>(initialSide ?? "before");
  const beforeFile = message.files.find(({ name }) => name === pair.before);
  const afterFile = message.files.find(({ name }) => name === pair.after);
  if (beforeFile === undefined || afterFile === undefined) return null;

  const pairPictures = mailCardGalleryPictures(message, [pair.before, pair.after]);
  const beforeCounts = pins.countOf({ seq: message.seq, file: beforeFile.name });
  const afterCounts = pins.countOf({ seq: message.seq, file: afterFile.name });

  if (sideBySide) {
    return (
      <View className="flex-row gap-3">
        <View className="min-w-0 flex-1 gap-2">
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            <T>Before</T>
          </Text>
          <BeforeAfterImageTile
            seq={message.seq}
            file={beforeFile}
            label={gt`Before`}
            onPress={() => onOpenPicture(message.seq, beforeFile.name, pairPictures)}
          />
        </View>
        <View className="min-w-0 flex-1 gap-2">
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            <T>After</T>
          </Text>
          <BeforeAfterImageTile
            seq={message.seq}
            file={afterFile}
            label={gt`After`}
            onPress={() => onOpenPicture(message.seq, afterFile.name, pairPictures)}
          />
        </View>
      </View>
    );
  }

  const activeFile = activeSide === "before" ? beforeFile : afterFile;
  const activeLabel = activeSide === "before" ? gt`Before` : gt`After`;

  return (
    <View className="gap-3">
      <SideSwitcher
        active={activeSide}
        onChange={setActiveSide}
        beforeBadge={beforeCounts.waiting + beforeCounts.sent}
        afterBadge={afterCounts.waiting + afterCounts.sent}
      />
      <BeforeAfterImageTile
        seq={message.seq}
        file={activeFile}
        label={activeLabel}
        onPress={() => onOpenPicture(message.seq, activeFile.name, pairPictures)}
      />
    </View>
  );
}

function BeforeAfterImageTile(props: {
  readonly seq: number;
  readonly file: MailFileView;
  readonly label: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { mailRef, machine } = useMailPins();
  const { seq, file, label, onPress } = props;
  const resource =
    file.state === "here"
      ? ({ _tag: "mail-file", mailId: mailRef.mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useImageAssetUrlState(mailRef.environmentId, resource);
  const url = asset._tag === "Success" ? asset.url : null;
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const broken = asset._tag === "Failure" || (url !== null && brokenUrl === url);

  return (
    <View className="relative">
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={gt`Open ${{ name: file.caption ?? `${label} · ${file.name}` }}`}
        accessibilityState={{ disabled: file.state !== "here" }}
        disabled={file.state !== "here"}
        onPress={onPress}
        style={
          aspectRatio !== null
            ? {
                aspectRatio: Math.max(0.55, Math.min(2.2, aspectRatio)),
                width: "100%",
                maxHeight: 420,
              }
            : { height: 240, width: "100%" }
        }
        className="overflow-hidden rounded-xl border border-border bg-black active:opacity-85"
      >
        {file.state === "arriving" ? (
          <View style={StyleSheet.absoluteFill} className="items-center justify-center bg-subtle">
            <AppActivityIndicator />
          </View>
        ) : file.state !== "here" ? (
          <View
            style={StyleSheet.absoluteFill}
            className="items-center justify-center gap-1 bg-subtle p-3"
          >
            <SymbolView
              name="exclamationmark.circle"
              size={16}
              tintColorClassName="accent-icon-muted"
            />
            <Text textRole="caption" className="text-center text-foreground-muted">
              {file.state === "failed" ? (
                <T>Didn't arrive</T>
              ) : (
                gt`Still on ${{ machine }}: no room here`
              )}
            </Text>
          </View>
        ) : broken ? (
          <View
            style={StyleSheet.absoluteFill}
            className="items-center justify-center gap-1 bg-subtle p-3"
          >
            <SymbolView
              name="exclamationmark.circle"
              size={16}
              tintColorClassName="accent-icon-muted"
            />
            <Text textRole="caption" className="text-center text-foreground-muted">
              <T>Couldn't be loaded</T>
            </Text>
          </View>
        ) : url === null ? (
          <View style={StyleSheet.absoluteFill} className="items-center justify-center bg-subtle">
            <AppActivityIndicator />
          </View>
        ) : (
          <Image
            source={{
              uri: url,
              cacheKey: resource ? assetImageCacheKey(mailRef.environmentId, resource) : undefined,
            }}
            contentFit="contain"
            cachePolicy="memory-disk"
            accessible={false}
            style={StyleSheet.absoluteFill}
            onLoad={(event) => {
              if (event.source.width > 0 && event.source.height > 0) {
                setAspectRatio(event.source.width / event.source.height);
              }
            }}
            onError={() => setBrokenUrl(url)}
          />
        )}
      </Pressable>
      <MailPinCount seq={seq} file={file.name} />
    </View>
  );
}

function TextPair(props: {
  readonly message: AgentMailMessage;
  readonly pair: Pair;
  readonly initialSide?: Side | undefined;
  readonly sideBySide: boolean;
  readonly onOpenPicture: (
    seq: number,
    file: string,
    pictures?: ReadonlyArray<MailPicture>,
  ) => void;
}) {
  const { mailRef, machine } = useMailCards();
  const [activeSide, setActiveSide] = useState<Side>(props.initialSide ?? "before");

  if (props.sideBySide) {
    return (
      <View className="flex-row gap-3">
        <View className="min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-card">
          <View
            style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
            className="border-border px-3.5 py-2"
          >
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T>Before</T>
            </Text>
          </View>
          <View className="p-3.5">
            <MailDocumentBody
              environmentId={mailRef.environmentId}
              mailId={mailRef.mailId}
              machine={machine}
              message={props.message}
              fileName={props.pair.before}
              allowPlainText
              onOpenPicture={(seq, file) => props.onOpenPicture(seq, file)}
            />
          </View>
        </View>
        <View className="min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-card">
          <View
            style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
            className="border-border px-3.5 py-2"
          >
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T>After</T>
            </Text>
          </View>
          <View className="p-3.5">
            <MailDocumentBody
              environmentId={mailRef.environmentId}
              mailId={mailRef.mailId}
              machine={machine}
              message={props.message}
              fileName={props.pair.after}
              allowPlainText
              onOpenPicture={(seq, file) => props.onOpenPicture(seq, file)}
            />
          </View>
        </View>
      </View>
    );
  }

  return (
    <View className="gap-3">
      <SideSwitcher active={activeSide} onChange={setActiveSide} />
      <MailDocumentBody
        environmentId={mailRef.environmentId}
        mailId={mailRef.mailId}
        machine={machine}
        message={props.message}
        fileName={activeSide === "before" ? props.pair.before : props.pair.after}
        allowPlainText
        onOpenPicture={(seq, file) => props.onOpenPicture(seq, file)}
      />
    </View>
  );
}

function FallbackPair(props: { readonly message: AgentMailMessage; readonly pair: Pair }) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const beforeFile = props.message.files.find(({ name }) => name === props.pair.before);
  const afterFile = props.message.files.find(({ name }) => name === props.pair.after);

  return (
    <View className="gap-3">
      <FallbackSide label={<T>Before</T>} file={beforeFile} onPreview={setPreview} />
      <FallbackSide label={<T>After</T>} file={afterFile} onPreview={setPreview} />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

function FallbackSide(props: {
  readonly label: React.ReactNode;
  readonly file: MailFileView | undefined;
  readonly onPreview: (source: FilePreviewSource) => void;
}) {
  return (
    <View className="gap-1.5">
      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
        {props.label}
      </Text>
      {props.file !== undefined ? (
        <MailDownloadRow file={props.file} onPreview={props.onPreview} />
      ) : (
        <View className="rounded-xl border border-border bg-subtle px-3.5 py-3">
          <Text textRole="footnote" className="text-foreground-muted">
            <T>Missing file</T>
          </Text>
        </View>
      )}
    </View>
  );
}
