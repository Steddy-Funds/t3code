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
import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Pressable, StyleSheet, useWindowDimensions, View, type ViewInstance } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { cn } from "../../lib/cn";
import { useStableCallback } from "../../lib/useStableCallback";
import { useImageAssetUrlState } from "../../state/assets";
import { MailPinCount, useMailPins } from "./MailPins";

const GRID_GAP = 8;
const CAPTION_ROW_HEIGHT = 24;
const GROUP_TITLE_HEIGHT = 28;
const SUMMARY_HEADER_HEIGHT = 36;
const GROUP_STACK_GAP = 16;

export interface MailViewport {
  readonly top: number;
  readonly bottom: number;
  readonly contentRef?: RefObject<ViewInstance | null>;
  readonly layoutVersion?: number;
}

const MailViewportContext = createContext<MailViewport | null>(null);

export function MailViewportProvider(props: {
  readonly viewport: MailViewport | null;
  readonly children: ReactNode;
}) {
  return <MailViewportContext value={props.viewport}>{props.children}</MailViewportContext>;
}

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
  readonly nearViewport?: boolean;
  readonly onOpenPicture?: ((seq: number, file: string) => void) | undefined;
}) {
  const gt = useGT();
  const { mailRef, open } = useMailPins();
  const { message, file, fit, onOpenPicture } = props;
  const openPicture = onOpenPicture ?? open;
  const nearViewport = props.nearViewport ?? true;
  const kind = mailFileShows(file);
  const isVideo = kind === "video";
  const resource =
    nearViewport && file.state === "here"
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
        onPress={() => openPicture(message.seq, file.name)}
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
        ) : !nearViewport ? null : isBroken ? (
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
  readonly onOpenPicture?: ((seq: number, file: string) => void) | undefined;
}) {
  return (
    <View className="my-2 gap-1.5">
      <MailPictureTile
        message={props.message}
        file={props.file}
        fit="whole"
        onOpenPicture={props.onOpenPicture}
      />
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
  readonly inCards?: ReadonlySet<string> | undefined;
}) {
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const { groups, pictures, downloads } = mailFilesToShow(
    props.message.files,
    props.named,
    props.inCards,
  );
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

function chunkRows<Item>(
  items: ReadonlyArray<Item>,
  columns: number,
): ReadonlyArray<ReadonlyArray<Item>> {
  const rows: Array<ReadonlyArray<Item>> = [];
  for (let index = 0; index < items.length; index += columns) {
    rows.push(items.slice(index, index + columns));
  }
  return rows;
}

export function planPictureGroups<File>(
  groups: ReadonlyArray<MailFileGroup<File>>,
  columns: number,
  rowStep: number,
  groupTops: Readonly<Record<number, number>>,
) {
  let estimatedY = groups.length > 1 ? SUMMARY_HEADER_HEIGHT : 0;
  const planned: Array<{
    readonly title: string | null;
    readonly count: number;
    readonly groupY: number;
    readonly headerOffset: number;
    readonly rows: ReadonlyArray<MailFileGroup<File>["files"]>;
  }> = [];
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]!;
    const groupY = groupTops[groupIndex] ?? estimatedY;
    const headerOffset = group.title === null ? 0 : GROUP_TITLE_HEIGHT;
    const rows = chunkRows(group.files, columns);
    estimatedY = groupY + headerOffset + rows.length * rowStep + GROUP_STACK_GAP;
    planned.push({
      title: group.title,
      count: group.files.length,
      groupY,
      headerOffset,
      rows,
    });
  }
  return planned;
}

function PictureGroups(props: {
  readonly message: AgentMailMessage;
  readonly groups: ReadonlyArray<MailFileGroup<MailFileView>>;
  readonly count: number;
}) {
  const gt = useGT();
  const viewport = use(MailViewportContext);
  const { width: windowWidth } = useWindowDimensions();
  const groupRef = useRef<ViewInstance>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  const [groupTops, setGroupTops] = useState<Readonly<Record<number, number>>>({});
  const contentRef = viewport?.contentRef;
  const layoutVersion = viewport?.layoutVersion ?? 0;

  const measureOffset = useStableCallback(() => {
    const host = contentRef?.current;
    const node = groupRef.current;
    if (!host || !node || typeof node.measureLayout !== "function") return;
    node.measureLayout(
      host,
      (_x, y) => setOffsetY((current) => (Math.abs(current - y) < 1 ? current : y)),
      () => undefined,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- remeasures the picture grid's vertical offset inside the mail scroll view when content height changes
  useEffect(() => {
    if (layoutVersion > 0) measureOffset();
  }, [layoutVersion, measureOffset]);

  const effectiveWidth =
    containerWidth > 0 ? containerWidth : Math.max(240, Math.min(windowWidth - 32, 720));
  const columns = effectiveWidth >= 560 ? 4 : effectiveWidth >= 340 ? 3 : 2;
  const tileWidth = Math.floor((effectiveWidth - GRID_GAP * (columns - 1)) / columns);
  const rowStep = Math.round((tileWidth * 5) / 8) + CAPTION_ROW_HEIGHT + GRID_GAP;
  const picturesOf = (amount: number) =>
    gt`${plural(
      { count: amount },
      { one: part`${{ count: amount }} picture`, other: part`${{ count: amount }} pictures` },
    )}`;
  const planned = planPictureGroups(props.groups, columns, rowStep, groupTops);

  return (
    <View
      ref={groupRef}
      collapsable={false}
      className="gap-4"
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0 && Math.abs(nextWidth - containerWidth) >= 1) {
          setContainerWidth(nextWidth);
        }
        measureOffset();
      }}
    >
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
      {planned.map(({ title, count, groupY, headerOffset, rows }, groupIndex) => (
        <View
          key={title ?? ""}
          className="gap-2"
          onLayout={(event) => {
            const nextY = event.nativeEvent.layout.y;
            setGroupTops((current) =>
              current[groupIndex] !== undefined && Math.abs(current[groupIndex] - nextY) < 1
                ? current
                : { ...current, [groupIndex]: nextY },
            );
          }}
        >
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
                {picturesOf(count)}
              </Text>
            </View>
          )}
          <View style={{ gap: GRID_GAP }}>
            {rows.map((row, rowIndex) => {
              const rowTop = offsetY + groupY + headerOffset + rowIndex * rowStep;
              const rowBottom = rowTop + rowStep;
              const nearViewport =
                viewport === null || (rowBottom >= viewport.top && rowTop <= viewport.bottom);
              const missing = columns - row.length;

              return (
                <View
                  key={row[0]?.file.name ?? rowIndex}
                  className="flex-row"
                  style={{ gap: GRID_GAP }}
                >
                  {row.map(({ file, place }) => (
                    <View key={file.name} className="min-w-0 flex-1 gap-1">
                      <MailPictureTile
                        message={props.message}
                        file={file}
                        fit="tile"
                        nearViewport={nearViewport}
                      />
                      <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
                        {`${`${place}`.padStart(2, "0")} · ${file.caption ?? file.name}`}
                      </Text>
                    </View>
                  ))}
                  {Array.from({ length: missing }, (_, spacer) => (
                    <View key={`pad-${spacer}`} className="flex-1" />
                  ))}
                </View>
              );
            })}
          </View>
        </View>
      ))}
    </View>
  );
}
