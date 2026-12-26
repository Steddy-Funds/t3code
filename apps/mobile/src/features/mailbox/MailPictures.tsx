import {
  mailFileShows,
  mailFilesToShow,
  type MailFileGroup,
} from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type { MailFileView } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { Image } from "expo-image";
import { part, plural, T, useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { useImageAssetUrlState } from "../../state/assets";
import { MailPinCount, useMailPins } from "./MailPins";

const GRID_GAP = 8;

function FileAway(props: { readonly file: MailFileView }) {
  const gt = useGT();
  const { machine } = useMailPins();
  if (props.file.state === "arriving") {
    return (
      <View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={gt`Arriving`}
        style={StyleSheet.absoluteFill}
        className="items-center justify-center bg-subtle"
      >
        <AppActivityIndicator />
      </View>
    );
  }
  return (
    <PictureProblem>
      {props.file.state === "failed" ? (
        <T>Didn't arrive</T>
      ) : (
        gt`Still on ${{ machine }}: no room here`
      )}
    </PictureProblem>
  );
}

function PictureProblem(props: { readonly children: ReactNode }) {
  return (
    <View
      style={StyleSheet.absoluteFill}
      className="items-center justify-center gap-1 bg-subtle p-2"
    >
      <SymbolView name="exclamationmark.circle" size={16} tintColorClassName="accent-icon-muted" />
      <Text textRole="caption" className="text-center text-foreground-muted">
        {props.children}
      </Text>
    </View>
  );
}

function MailPictureTile(props: {
  readonly message: AgentMailMessage;
  readonly file: MailFileView;
  readonly fit: "tile" | "whole";
}) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const { message, file, fit } = props;
  const kind = mailFileShows(file);
  const isVideo = kind === "video";
  const resource =
    file.state === "here"
      ? ({
          _tag: "mail-file",
          mailId: mailRef.mailId,
          sha256: file.sha256,
          ...(fit === "tile" && kind === "image" ? { variant: "thumbnail" as const } : {}),
        } as const)
      : null;
  const asset = useImageAssetUrlState(mailRef.environmentId, resource);
  const url = asset._tag === "Success" ? asset.url : null;
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const isBroken = asset._tag === "Failure" || (url !== null && brokenUrl === url);
  const name = file.caption ?? file.name;

  return (
    <View className="relative">
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={isVideo ? gt`Play ${{ name }}` : gt`Open ${{ name }}`}
        accessibilityState={{ disabled: file.state !== "here" }}
        disabled={file.state !== "here"}
        onPress={() => open(message.seq, file.name)}
        style={
          fit === "tile"
            ? { aspectRatio: 8 / 5, width: "100%" }
            : aspectRatio !== null
              ? {
                  aspectRatio: Math.max(0.6, Math.min(2.4, aspectRatio)),
                  width: "100%",
                  maxHeight: 360,
                }
              : { height: 200, width: "100%" }
        }
        className="overflow-hidden rounded-xl border border-border bg-subtle active:opacity-85"
      >
        {file.state !== "here" ? (
          <FileAway file={file} />
        ) : isBroken ? (
          <PictureProblem>
            <T>Couldn't be loaded</T>
          </PictureProblem>
        ) : url === null ? (
          <View style={StyleSheet.absoluteFill} className="items-center justify-center">
            <AppActivityIndicator />
          </View>
        ) : isVideo ? (
          <View style={StyleSheet.absoluteFill} className="items-center justify-center bg-black/85">
            <View className="size-11 items-center justify-center rounded-full bg-black/70">
              <SymbolView name="play.fill" size={18} tintColor="#ffffff" />
            </View>
          </View>
        ) : (
          <Image
            source={{
              uri: url,
              cacheKey: resource ? assetImageCacheKey(mailRef.environmentId, resource) : undefined,
            }}
            contentFit={fit === "tile" ? "cover" : "contain"}
            contentPosition={fit === "tile" ? "top" : "center"}
            cachePolicy="memory-disk"
            accessible={false}
            style={StyleSheet.absoluteFill}
            onLoad={(event) => {
              if (fit === "whole" && event.source.width > 0 && event.source.height > 0) {
                setAspectRatio(event.source.width / event.source.height);
              }
            }}
            onError={() => setBrokenUrl(url)}
          />
        )}
      </Pressable>
      <MailPinCount seq={message.seq} file={file.name} />
    </View>
  );
}

export function MailInlinePicture(props: {
  readonly message: AgentMailMessage;
  readonly file: MailFileView;
}) {
  return (
    <View className="my-2 gap-1.5">
      <MailPictureTile message={props.message} file={props.file} fit="whole" />
      {props.file.caption ? (
        <Text textRole="caption" className="text-foreground-muted">
          {props.file.caption}
        </Text>
      ) : null}
    </View>
  );
}

export function MailDownloadRow(props: {
  readonly file: MailFileView;
  readonly onPreview: (source: FilePreviewSource) => void;
}) {
  const gt = useGT();
  const { mailRef, machine } = useMailPins();
  const { file, onPreview } = props;
  const away =
    file.state === "arriving"
      ? gt`Arriving`
      : file.state === "failed"
        ? gt`Didn't arrive`
        : file.state === "left_with_sender"
          ? gt`Still on ${{ machine }}: no room here`
          : null;
  const title = file.page?.title ?? file.caption ?? file.name;
  const kind = file.mimeType === "application/pdf" ? "pdf" : "document";

  const openFile = () => {
    if (away !== null) return;
    onPreview({
      kind,
      name: file.name,
      mimeType: file.mimeType,
      environmentId: mailRef.environmentId,
      resource: {
        _tag: "mail-file",
        mailId: mailRef.mailId,
        sha256: file.sha256,
        disposition: "attachment",
      },
    });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={away === null ? gt`Download ${{ name: file.name }}` : `${title}, ${away}`}
      accessibilityState={{ disabled: away !== null }}
      disabled={away !== null}
      onPress={openFile}
      className={cn(
        "min-h-[44px] flex-row items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5",
        away === null ? "active:bg-subtle/70" : "opacity-65",
      )}
    >
      <View accessible={false} importantForAccessibility="no-hide-descendants">
        <SymbolView name="doc" size={16} tintColorClassName="accent-icon-muted" />
      </View>
      <Text
        textRole="footnote"
        numberOfLines={1}
        className="min-w-0 flex-1 font-t3-medium text-foreground"
      >
        {title}
      </Text>
      <Text
        textRole="caption"
        numberOfLines={1}
        className="shrink-0 tabular-nums text-foreground-muted"
      >
        {away ?? formatBytes(file.bytes)}
      </Text>
      {away === null ? (
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="tray.and.arrow.down" size={15} tintColorClassName="accent-icon-muted" />
        </View>
      ) : null}
    </Pressable>
  );
}

export function MailFiles(props: {
  readonly message: AgentMailMessage;
  readonly named: ReadonlySet<string>;
}) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const { groups, pictures, downloads } = mailFilesToShow(props.message.files, props.named);
  const [only] = pictures;
  if (pictures.length + downloads.length === 0) return null;

  return (
    <View className="mt-3 gap-4">
      {only !== undefined && pictures.length === 1 ? (
        <MailInlinePicture message={props.message} file={only} />
      ) : pictures.length > 0 ? (
        <PictureGroups message={props.message} groups={groups} count={pictures.length} />
      ) : null}
      {downloads.length > 0 ? (
        <View className="gap-2">
          {downloads.map((file) => (
            <MailDownloadRow key={file.name} file={file} onPreview={setPreview} />
          ))}
        </View>
      ) : null}
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}

function PictureGroups(props: {
  readonly message: AgentMailMessage;
  readonly groups: ReadonlyArray<MailFileGroup<MailFileView>>;
  readonly count: number;
}) {
  const gt = useGT();
  const [containerWidth, setContainerWidth] = useState(0);
  const columns = containerWidth >= 560 ? 4 : containerWidth >= 340 ? 3 : 2;
  const tileWidth =
    containerWidth > 0
      ? Math.floor((containerWidth - GRID_GAP * (columns - 1)) / columns)
      : undefined;
  const picturesOf = (amount: number) =>
    gt`${plural(
      { count: amount },
      { one: part`${{ count: amount }} picture`, other: part`${{ count: amount }} pictures` },
    )}`;

  return (
    <View className="gap-4" onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}>
      {props.groups.length > 1 ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {`${picturesOf(props.count)} · ${gt`${plural(
            { count: props.groups.length },
            {
              one: part`${{ count: props.groups.length }} group`,
              other: part`${{ count: props.groups.length }} groups`,
            },
          )}`}`}
        </Text>
      ) : null}
      {props.groups.map(({ title, files }) => (
        <View key={title ?? ""} className="gap-2">
          {title === null ? null : (
            <View className="flex-row items-baseline justify-between gap-3">
              <Text
                accessibilityRole="header"
                textRole="footnote"
                numberOfLines={1}
                className="min-w-0 flex-1 font-t3-semibold text-foreground"
              >
                {title}
              </Text>
              <Text textRole="caption" numberOfLines={1} className="shrink-0 text-foreground-muted">
                {picturesOf(files.length)}
              </Text>
            </View>
          )}
          <View className="flex-row flex-wrap" style={{ gap: GRID_GAP }}>
            {files.map(({ file, place }) => (
              <View
                key={file.name}
                style={tileWidth !== undefined ? { width: tileWidth } : { width: "48%" }}
                className="gap-1"
              >
                <MailPictureTile message={props.message} file={file} fit="tile" />
                <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                  {`${`${place}`.padStart(2, "0")} · ${file.caption ?? file.name}`}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}
