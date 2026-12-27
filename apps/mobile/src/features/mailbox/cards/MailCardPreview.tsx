import { mailFileShows } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type {
  EnvironmentId,
  MailCard,
  MailDetail,
  MailFileView,
  MailId,
  MailPreview,
} from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { Image } from "expo-image";
import { T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { assetImageCacheKey } from "../../../lib/assetImageSource";
import { cn } from "../../../lib/cn";
import { useImageAssetUrlState } from "../../../state/assets";
import type { MailRef } from "../mailDraft";
import { mailCardPreviewBullets } from "./mailCardsLogic";

export function mailCardPresetSymbol(card: Pick<MailCard, "preview" | "full">): AppSymbolName {
  if (card.full.preset === "gallery" || card.preview.show === "pictures") return "photo";
  if (card.full.preset === "results") return "checkmark.circle";
  if (card.full.preset === "before_after") return "square.split.2x1";
  if (card.full.preset === "html" || card.preview.show === "drawing") return "desktopcomputer";
  return "doc.text";
}

export function MailCardPresetIcon(props: {
  readonly card: Pick<MailCard, "preview" | "full">;
  readonly size?: number;
}) {
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants">
      <SymbolView
        name={mailCardPresetSymbol(props.card)}
        size={props.size ?? 15}
        tintColorClassName="accent-icon-muted"
      />
    </View>
  );
}

function keyedStrings(values: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const count = (seen.get(value) ?? 0) + 1;
    seen.set(value, count);
    return { key: count === 1 ? value : `${value}#${count}`, value };
  });
}

function bulletsBadgeClassName(full: MailCard["full"]): string {
  if (full.preset !== "results") return "text-foreground-muted";
  if (full.rows.some(({ state }) => state === "failed")) return "text-danger-foreground";
  if (full.rows.some(({ state }) => state === "warning")) return "text-warning-foreground";
  if (full.rows.length > 0 && full.rows.every(({ state }) => state === "passed")) {
    return "text-adaptive-emerald-700-300";
  }
  return "text-foreground-muted";
}

const INLINE_TOKEN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[([^[\]\n]+)\]\([^)\n]+\))/g;

function PreviewInlineMarkdown(props: { readonly text: string }) {
  const direction = textDirection(props.text);
  const parts: Array<ReactNode> = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  for (const match of props.text.matchAll(INLINE_TOKEN)) {
    const start = match.index;
    if (start > lastIndex) {
      parts.push(props.text.slice(lastIndex, start));
    }
    const token = match[0];
    const linkLabel = match[2];
    const key = `${tokenIndex++}`;
    if (token.startsWith("`")) {
      parts.push(
        <Text key={key} textRole="caption" className="font-mono text-foreground">
          {token.slice(1, -1)}
        </Text>,
      );
    } else if (token.startsWith("**") || token.startsWith("__")) {
      parts.push(
        <Text key={key} textRole="footnote" className="font-t3-semibold text-foreground">
          {token.slice(2, -2)}
        </Text>,
      );
    } else if (linkLabel !== undefined) {
      parts.push(
        <Text key={key} textRole="footnote" className="font-t3-medium text-primary-text">
          {linkLabel}
        </Text>,
      );
    } else {
      parts.push(
        <Text key={key} textRole="footnote" className="italic text-foreground">
          {token.slice(1, -1)}
        </Text>,
      );
    }
    lastIndex = start + token.length;
  }

  if (lastIndex < props.text.length) {
    parts.push(props.text.slice(lastIndex));
  }

  return (
    <Text
      textRole="footnote"
      className="min-w-0 flex-1 leading-5 text-foreground/85"
      style={direction ? { writingDirection: direction } : undefined}
    >
      {parts.length > 0 ? parts : props.text}
    </Text>
  );
}

export function MailCardPreviewCard(props: {
  readonly active?: boolean | undefined;
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly message: AgentMailMessage;
  readonly cardId: string;
  readonly card: MailCard;
  readonly onOpenFull: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { active = true, mail, mailRef, message, cardId, card, onOpenFull, onClose } = props;
  const { preview } = card;
  const titleDirection = textDirection(card.title);
  const badgeClass =
    preview.show === "bullets" ? bulletsBadgeClassName(card.full) : "text-foreground-muted";

  return (
    <View
      className="flex-1 justify-center bg-black/45"
      style={{
        paddingTop: Math.max(insets.top, 16),
        paddingBottom: Math.max(insets.bottom, 20),
        paddingLeft: Math.max(insets.left, 16),
        paddingRight: Math.max(insets.right, 16),
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={active ? gt`Close` : undefined}
        disabled={!active}
        onPress={onClose}
        style={StyleSheet.absoluteFill}
      />
      <View className="w-full max-w-[520px] self-center overflow-hidden rounded-2xl border border-border bg-card">
        <View
          style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
          className="flex-row items-center gap-2 border-border px-4 py-3"
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={active ? gt`Open ${{ title: card.title }}` : undefined}
            disabled={!active}
            onPress={onOpenFull}
            className="min-h-[32px] min-w-0 flex-1 flex-row items-center gap-2 active:opacity-75"
          >
            <MailCardPresetIcon card={card} size={15} />
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 flex-1 font-t3-semibold text-foreground"
              style={titleDirection ? { writingDirection: titleDirection } : undefined}
            >
              {card.title}
            </Text>
            {preview.badge !== undefined ? (
              <Text
                textRole="caption"
                numberOfLines={1}
                className={cn("shrink-0 font-t3-medium tabular-nums", badgeClass)}
              >
                {preview.badge}
              </Text>
            ) : null}
            <View accessible={false} importantForAccessibility="no-hide-descendants">
              <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
            </View>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={active ? gt`Close` : undefined}
            disabled={!active}
            onPress={onClose}
            hitSlop={10}
            className="size-7 shrink-0 items-center justify-center rounded-full bg-subtle active:opacity-70"
          >
            <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={active ? gt`Open ${{ title: card.title }}` : undefined}
          disabled={!active}
          onPress={onOpenFull}
          className="gap-2.5 p-4 active:bg-subtle/60"
        >
          {preview.show === "bullets" ? (
            <BulletsPreview bullets={mailCardPreviewBullets(mail, message, cardId, preview)} />
          ) : preview.show === "pictures" ? (
            <PicturesPreview
              environmentId={mailRef.environmentId}
              mailId={mailRef.mailId}
              message={message}
              pictures={preview.pictures}
            />
          ) : (
            <DrawingPreviewPlaceholder />
          )}
          {preview.note !== undefined ? (
            <Text
              textRole="caption"
              numberOfLines={2}
              className="text-foreground-muted"
              style={
                textDirection(preview.note)
                  ? { writingDirection: textDirection(preview.note) }
                  : undefined
              }
            >
              {preview.note}
            </Text>
          ) : null}
        </Pressable>
      </View>
    </View>
  );
}

function BulletsPreview(props: { readonly bullets: ReadonlyArray<string> }) {
  return (
    <View className="gap-1.5">
      {keyedStrings(props.bullets).map(({ key, value }) => (
        <View key={key} className="flex-row items-start gap-2">
          <Text textRole="footnote" className="leading-5 text-foreground-muted">
            {"•"}
          </Text>
          <PreviewInlineMarkdown text={value} />
        </View>
      ))}
    </View>
  );
}

function PicturesPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly message: AgentMailMessage;
  readonly pictures: Extract<MailPreview, { readonly show: "pictures" }>["pictures"];
}) {
  return (
    <View className="flex-row gap-2">
      {keyedStrings(props.pictures).map(({ key, value: name }) => (
        <PreviewThumb
          key={key}
          environmentId={props.environmentId}
          mailId={props.mailId}
          file={props.message.files.find((each) => each.name === name)}
        />
      ))}
    </View>
  );
}

function PreviewThumb(props: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly file: MailFileView | undefined;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { environmentId, mailId, file } = props;
  const resource =
    file !== undefined && file.state === "here"
      ? mailFileShows(file) === "image"
        ? ({ _tag: "mail-file", mailId, sha256: file.sha256, variant: "thumbnail" } as const)
        : ({ _tag: "mail-file", mailId, sha256: file.sha256 } as const)
      : null;
  const asset = useImageAssetUrlState(environmentId, resource);
  const url = asset._tag === "Success" ? asset.url : null;
  const broken = asset._tag === "Failure" || (url !== null && failedUrl === url);

  return (
    <View
      style={{ aspectRatio: 16 / 10 }}
      className="min-w-0 flex-1 overflow-hidden rounded-lg border border-border bg-subtle"
    >
      {file === undefined || file.state !== "here" || broken ? (
        <View style={StyleSheet.absoluteFill} className="items-center justify-center">
          <SymbolView
            name="exclamationmark.circle"
            size={15}
            tintColorClassName="accent-icon-muted"
          />
        </View>
      ) : url === null ? (
        <View style={StyleSheet.absoluteFill} className="items-center justify-center">
          <AppActivityIndicator />
        </View>
      ) : (
        <Image
          source={{
            uri: url,
            cacheKey: resource ? assetImageCacheKey(environmentId, resource) : undefined,
          }}
          contentFit="cover"
          contentPosition="top"
          cachePolicy="memory-disk"
          accessible={false}
          style={StyleSheet.absoluteFill}
          onError={() => setFailedUrl(url)}
        />
      )}
    </View>
  );
}

function DrawingPreviewPlaceholder() {
  return (
    <View className="items-center justify-center gap-2 rounded-xl border border-border bg-subtle px-4 py-5">
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name="desktopcomputer" size={20} tintColorClassName="accent-icon-muted" />
      </View>
      <Text textRole="footnote" className="text-center text-foreground-muted">
        <T>Drawing previews open on web or desktop.</T>
      </Text>
    </View>
  );
}
