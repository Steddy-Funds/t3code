import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import type { ProjectReadFileResult } from "@t3tools/contracts";
import {
  computeDocDiffView,
  docRenderItemFingerprint,
  keyedDocItems,
  parseDocFenceMeta,
  resolveThreadDocBase,
  splitDocFenceBody,
  tokensToText,
  type DocBlock,
  type DocDiffInlineLabelKind,
  type DocDiffListItem,
  type DocDiffMode,
  type DocDiffRenderItem,
  type DocDiffSection,
  type DocDiffTableCell,
  type DocDiffUnit,
  type DocFactToken,
  type DocInlineSegment,
  type DocToken,
} from "@t3tools/shared/docDiff";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { Fragment, use, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";

import { m } from "../i18n/messages";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { themeColorWithAlpha } from "../lib/mobileTheme";
import { useEnvironmentPresentation } from "../state/presentation";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { environmentSession } from "../state/session";
import { CodeBlockFrame, CodeBlockHeaderButton } from "./CodeBlockFrame";
import type { NativeMarkdownTextStyle } from "./SelectableMarkdownText.types";
import {
  isMobileDiffTextSelectable,
  MobileCurrentMessageIdContext,
  MobileThreadDocContext,
  resolveMobileWorkspaceBasePath,
} from "./threadDocContext";

const MONOSPACE = Platform.OS === "ios" ? "Menlo" : "monospace";
const DOC_MODES: ReadonlyArray<DocDiffMode> = ["changes", "redline", "clean"];

interface DocPalette {
  readonly addBg: string;
  readonly addFg: string;
  readonly delBg: string;
  readonly delFg: string;
  readonly delBar: string;
  readonly fmtColor: string;
  readonly barColor: string;
}

function docPaletteFor(dark: boolean, textStyle: NativeMarkdownTextStyle): DocPalette {
  return dark
    ? {
        addBg: "rgba(16, 185, 129, 0.18)",
        addFg: "#34d399",
        delBg: "rgba(239, 68, 68, 0.18)",
        delFg: "#f87171",
        delBar: "#ef4444",
        fmtColor: "#60a5fa",
        barColor: themeColorWithAlpha(textStyle.color, 0.22),
      }
    : {
        addBg: "rgba(16, 185, 129, 0.15)",
        addFg: "#047857",
        delBg: "rgba(239, 68, 68, 0.13)",
        delFg: "#b91c1c",
        delBar: "#ef4444",
        fmtColor: "#2563eb",
        barColor: themeColorWithAlpha(textStyle.color, 0.22),
      };
}

function renderMobileTokens(
  tokens: ReadonlyArray<DocToken>,
  textStyle: NativeMarkdownTextStyle,
  skipLead = false,
): ReactNode {
  return keyedDocItems(tokens, (token) => `${token.markKey}:${token.text}`).map(
    ({ key, item: token }, index) => {
      const lead = index === 0 && skipLead ? "" : token.lead;
      const style = [
        token.marks.bold
          ? { fontFamily: textStyle.boldFontFamily, fontWeight: "600" as const }
          : null,
        token.marks.italic ? { fontStyle: "italic" as const } : null,
        token.marks.strike ? { textDecorationLine: "line-through" as const } : null,
        token.marks.code
          ? {
              fontFamily: MONOSPACE,
              color: textStyle.inlineCodeColor,
              fontSize: textStyle.fontSize * 0.9,
            }
          : null,
        token.marks.href ? { color: textStyle.linkColor } : null,
      ];
      return (
        <Fragment key={key}>
          {lead}
          <Text style={style}>{token.text}</Text>
        </Fragment>
      );
    },
  );
}

function renderMobileFactTokens(
  tokens: ReadonlyArray<DocFactToken>,
  textStyle: NativeMarkdownTextStyle,
  highlightBg: string,
  highlightFg?: string,
): ReactNode {
  return keyedDocItems(tokens, (entry) => `${entry.isFact ? "f" : "t"}:${entry.token.text}`).map(
    ({ key, item: entry }, index) => (
      <Fragment key={key}>
        {index > 0 ? entry.token.lead : ""}
        <Text
          style={[
            entry.token.marks.bold
              ? { fontFamily: textStyle.boldFontFamily, fontWeight: "600" as const }
              : null,
            entry.isFact
              ? { backgroundColor: highlightBg, ...(highlightFg ? { color: highlightFg } : {}) }
              : null,
          ]}
        >
          {entry.token.text}
        </Text>
      </Fragment>
    ),
  );
}

function renderMobileSegments(
  segments: ReadonlyArray<DocInlineSegment>,
  mode: DocDiffMode,
  textStyle: NativeMarkdownTextStyle,
  palette: DocPalette,
  onSelectUnit: (unitId: number) => void,
): ReactNode {
  const keyedSegments = keyedDocItems(segments, (seg) =>
    seg.kind === "eq" ? `eq:${tokensToText(seg.tokens)}` : `u:${seg.unitId}`,
  );
  return keyedSegments.map(({ key, item: seg }) => {
    if (seg.kind === "eq") {
      return (
        <Fragment key={key}>{renderMobileTokens(seg.tokens, textStyle, seg.skipLead)}</Fragment>
      );
    }
    const hasRuns = seg.runs.length > 0;
    const keyedRuns = keyedDocItems(seg.runs, (run) => `${run.kind}:${tokensToText(run.tokens)}`);
    const onPress = () => {
      void Haptics.selectionAsync();
      onSelectUnit(seg.unitId);
    };
    if (mode === "redline") {
      return (
        <Fragment key={key}>
          {seg.lead}
          <Text onPress={onPress}>
            {seg.deleted.length > 0 ? (
              <Text
                style={{
                  color: palette.delFg,
                  backgroundColor: palette.delBg,
                  textDecorationLine: "line-through",
                }}
              >
                {!seg.lead ? seg.delLead : ""}
                {renderMobileTokens(seg.deleted, textStyle, true)}
              </Text>
            ) : null}
            {seg.deleted.length > 0 && hasRuns ? " " : null}
            {keyedRuns.map(({ key: runKey, item: run }) => (
              <Fragment key={runKey}>
                {run.lead}
                <Text
                  style={
                    run.kind === "ins"
                      ? { backgroundColor: palette.addBg }
                      : {
                          textDecorationLine: "underline",
                          textDecorationColor: palette.fmtColor,
                        }
                  }
                >
                  {renderMobileTokens(run.tokens, textStyle, true)}
                </Text>
              </Fragment>
            ))}
          </Text>
        </Fragment>
      );
    }
    if (!hasRuns) {
      return (
        <Fragment key={key}>
          <Text onPress={onPress} style={{ color: palette.delBar, fontWeight: "700" }}>
            {"|"}
          </Text>
        </Fragment>
      );
    }
    return (
      <Fragment key={key}>
        {seg.lead}
        <Text onPress={onPress}>
          {keyedRuns.map(({ key: runKey, item: run }) => (
            <Fragment key={runKey}>
              {run.lead}
              <Text
                style={
                  run.kind === "ins"
                    ? { backgroundColor: palette.addBg }
                    : {
                        textDecorationLine: "underline",
                        textDecorationColor: palette.fmtColor,
                      }
                }
              >
                {renderMobileTokens(run.tokens, textStyle, true)}
              </Text>
            </Fragment>
          ))}
        </Text>
      </Fragment>
    );
  });
}

function inlineKindLabel(kind: DocDiffInlineLabelKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "was":
      return gt("Was", { $context: "label above replaced original text" });
    case "added":
      return gt("Added", { $context: "label for newly added prose" });
    case "removed":
      return gt("Removed", { $context: "label for removed prose" });
    case "bold-added":
      return gt("Bold added");
    case "bold-removed":
      return gt("Bold removed");
    case "italic-added":
      return gt("Italic added");
    case "italic-removed":
      return gt("Italic removed");
    case "code-added":
      return gt("Code added");
    case "code-removed":
      return gt("Code removed");
    case "link-added":
      return gt("Link added");
    case "link-removed":
      return gt("Link removed");
    case "strike-added":
      return gt("Strikethrough added");
    case "strike-removed":
      return gt("Strikethrough removed");
    case "formatting":
      return gt("Formatting", { $context: "label for formatting-only prose change" });
  }
}

function MobilePlainBlock({
  block,
  textStyle,
  selectable = true,
  wrapStyle,
}: {
  readonly block: DocBlock;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly selectable?: boolean;
  readonly wrapStyle?: {
    backgroundColor?: string;
    color?: string;
    textDecorationLine?: "line-through";
  };
}) {
  const baseText = {
    color: textStyle.color,
    fontFamily: textStyle.fontFamily,
    fontSize: textStyle.fontSize,
    lineHeight: textStyle.lineHeight,
  };
  switch (block.type) {
    case "heading": {
      const size =
        block.level === 1
          ? textStyle.fontSize + 2
          : block.level === 2
            ? textStyle.fontSize + 1
            : textStyle.fontSize;
      return (
        <Text
          selectable={selectable}
          style={[
            baseText,
            {
              color: textStyle.strongColor,
              fontFamily: textStyle.headingFontFamily,
              fontWeight: "600",
              fontSize: size,
              lineHeight: size * 1.35,
            },
            wrapStyle,
          ]}
        >
          {renderMobileTokens(block.inline, textStyle, true)}
        </Text>
      );
    }
    case "para":
      return (
        <Text selectable={selectable} style={[baseText, wrapStyle]}>
          {renderMobileTokens(block.inline, textStyle, true)}
        </Text>
      );
    case "quote":
      return (
        <View style={[styles.quote, { borderLeftColor: textStyle.quoteMarkerColor }]}>
          <Text
            selectable={selectable}
            style={[baseText, { color: textStyle.mutedColor }, wrapStyle]}
          >
            {renderMobileTokens(block.inline, textStyle, true)}
          </Text>
        </View>
      );
    case "list":
      return (
        <View style={styles.list}>
          {keyedDocItems(block.items, (item) => tokensToText(item.inline)).map(
            ({ key, item }, index) => (
              <View key={key} style={styles.listRow}>
                <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>
                  {block.ordered ? `${block.start + index}.` : "•"}
                </Text>
                <Text selectable={selectable} style={[baseText, styles.listText, wrapStyle]}>
                  {renderMobileTokens(item.inline, textStyle, true)}
                </Text>
              </View>
            ),
          )}
        </View>
      );
    case "table":
      return (
        <View style={styles.stackTable}>
          {keyedDocItems(block.rows, (row) =>
            row.map((cell) => tokensToText(cell.inline)).join("|"),
          ).map(({ key: rowKey, item: row }, rowIndex) => (
            <View
              key={rowKey}
              style={[
                styles.stackRow,
                rowIndex < block.rows.length - 1
                  ? {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: textStyle.dividerColor,
                    }
                  : null,
              ]}
            >
              <Text selectable={selectable} style={[baseText, { fontWeight: "500" }, wrapStyle]}>
                {row[0] ? renderMobileTokens(row[0].inline, textStyle, true) : null}
              </Text>
              {keyedDocItems(row.slice(1), (cell) => tokensToText(cell.inline)).map(
                ({ key: cellKey, item: cell }, offset) => (
                  <View key={cellKey} style={styles.kvRow}>
                    <Text
                      style={[
                        baseText,
                        { color: textStyle.mutedColor, fontSize: textStyle.fontSize * 0.9 },
                      ]}
                    >
                      {block.header[offset + 1]
                        ? tokensToText(block.header[offset + 1]!.inline)
                        : ""}
                    </Text>
                    <Text
                      selectable={selectable}
                      style={[
                        baseText,
                        { fontSize: textStyle.fontSize * 0.9, flexShrink: 1, textAlign: "right" },
                        wrapStyle,
                      ]}
                    >
                      {renderMobileTokens(cell.inline, textStyle, true)}
                    </Text>
                  </View>
                ),
              )}
            </View>
          ))}
        </View>
      );
    case "code":
      return (
        <Text
          selectable={selectable}
          style={{
            color: textStyle.codeColor,
            fontFamily: MONOSPACE,
            fontSize: textStyle.fontSize * 0.88,
            lineHeight: textStyle.fontSize * 1.35,
          }}
        >
          {block.code}
        </Text>
      );
  }
}

function MobileDiffTableCell({
  cell,
  mode,
  textStyle,
  palette,
  onSelectUnit,
}: {
  readonly cell: DocDiffTableCell;
  readonly mode: DocDiffMode;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly palette: DocPalette;
  readonly onSelectUnit: (unitId: number) => void;
}) {
  if (cell.deleted) {
    return (
      <Text
        style={{
          color: palette.delFg,
          backgroundColor: palette.delBg,
          textDecorationLine: "line-through",
        }}
      >
        {renderMobileTokens(cell.tokens, textStyle, true)}
      </Text>
    );
  }
  if (cell.inserted) {
    return (
      <Text style={{ backgroundColor: palette.addBg }}>
        {renderMobileTokens(cell.tokens, textStyle, true)}
      </Text>
    );
  }
  if (cell.changed && cell.segments) {
    return <>{renderMobileSegments(cell.segments, mode, textStyle, palette, onSelectUnit)}</>;
  }
  return <>{renderMobileTokens(cell.tokens, textStyle, true)}</>;
}

function MobileStubActions({
  oldText,
  textStyle,
  onReplyText,
}: {
  readonly oldText: string;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onReplyText?: ((newText: string, oldText: string) => void) | undefined;
}) {
  const gt = useGT();
  return (
    <View style={styles.stubActions}>
      <Pressable accessibilityRole="button" onPress={() => copyTextWithHaptic(oldText)}>
        <Text style={{ color: textStyle.linkColor, fontSize: textStyle.fontSize * 0.8 }}>
          {gt("Copy original")}
        </Text>
      </Pressable>
      {onReplyText ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            void Haptics.selectionAsync();
            onReplyText("", oldText);
          }}
        >
          <Text style={{ color: textStyle.linkColor, fontSize: textStyle.fontSize * 0.8 }}>
            {gt("Reply", { $context: "verb, reply to this change" })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function MobileDiffListItem({
  item,
  marker,
  mode,
  textStyle,
  palette,
  openStubs,
  onToggleStub,
  onSelectUnit,
  onReplyText,
}: {
  readonly item: DocDiffListItem;
  readonly marker: string;
  readonly mode: DocDiffMode;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly palette: DocPalette;
  readonly openStubs: ReadonlySet<string>;
  readonly onToggleStub: (key: string) => void;
  readonly onSelectUnit: (unitId: number) => void;
  readonly onReplyText?: ((newText: string, oldText: string) => void) | undefined;
}) {
  const baseText = {
    color: textStyle.color,
    fontFamily: textStyle.fontFamily,
    fontSize: textStyle.fontSize,
    lineHeight: textStyle.lineHeight,
  };
  if (item.kind === "eq") {
    return (
      <View style={styles.listRow}>
        <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>{marker}</Text>
        <Text selectable style={[baseText, styles.listText]}>
          {renderMobileTokens(item.tokens, textStyle, true)}
        </Text>
      </View>
    );
  }
  if (item.kind === "mod") {
    return (
      <View style={[styles.listRow, styles.changedBar, { borderLeftColor: palette.barColor }]}>
        <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>{marker}</Text>
        <Text
          selectable={isMobileDiffTextSelectable(mode, true)}
          style={[baseText, styles.listText]}
        >
          {renderMobileSegments(item.segments, mode, textStyle, palette, onSelectUnit)}
        </Text>
      </View>
    );
  }
  if (item.kind === "ins") {
    return (
      <View
        style={[
          styles.listRow,
          styles.changedBar,
          { borderLeftColor: mode === "redline" ? palette.addFg : palette.barColor },
        ]}
      >
        <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>{marker}</Text>
        <Text selectable style={[baseText, styles.listText, { backgroundColor: palette.addBg }]}>
          {renderMobileTokens(item.tokens, textStyle, true)}
        </Text>
      </View>
    );
  }
  const open = openStubs.has(item.stubKey);
  if (mode === "redline") {
    return (
      <Pressable
        onLongPress={
          onReplyText
            ? () => {
                void Haptics.selectionAsync();
                onReplyText("", item.text);
              }
            : undefined
        }
        style={[styles.listRow, styles.changedBar, { borderLeftColor: palette.delBar }]}
      >
        <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>{marker}</Text>
        <Text
          style={[
            baseText,
            styles.listText,
            { color: textStyle.mutedColor, textDecorationLine: "line-through" },
          ]}
        >
          {renderMobileTokens(item.tokens, textStyle, true)}
        </Text>
      </Pressable>
    );
  }
  return (
    <View style={[styles.changedBar, { borderLeftColor: palette.barColor }]}>
      <Pressable
        onPress={() => onToggleStub(item.stubKey)}
        onLongPress={
          onReplyText
            ? () => {
                void Haptics.selectionAsync();
                onReplyText("", item.text);
              }
            : undefined
        }
        style={styles.listRow}
      >
        <Text style={[baseText, styles.bullet, { color: textStyle.mutedColor }]}>{marker}</Text>
        <Text
          numberOfLines={open ? undefined : 1}
          style={[
            baseText,
            styles.listText,
            { color: textStyle.mutedColor, textDecorationLine: "line-through" },
          ]}
        >
          {item.text}
        </Text>
      </Pressable>
      {open ? (
        <MobileStubActions oldText={item.text} textStyle={textStyle} onReplyText={onReplyText} />
      ) : null}
    </View>
  );
}

function MobileDiffItem({
  item,
  mode,
  textStyle,
  palette,
  openStubs,
  onToggleStub,
  onSelectUnit,
  onReplyText,
}: {
  readonly item: DocDiffRenderItem;
  readonly mode: DocDiffMode;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly palette: DocPalette;
  readonly openStubs: ReadonlySet<string>;
  readonly onToggleStub: (key: string) => void;
  readonly onSelectUnit: (unitId: number) => void;
  readonly onReplyText?: ((newText: string, oldText: string) => void) | undefined;
}) {
  const baseText = {
    color: textStyle.color,
    fontFamily: textStyle.fontFamily,
    fontSize: textStyle.fontSize,
    lineHeight: textStyle.lineHeight,
  };
  switch (item.kind) {
    case "eq":
      return (
        <View style={styles.block}>
          <MobilePlainBlock block={item.block} textStyle={textStyle} />
        </View>
      );
    case "ins":
      return (
        <View
          style={[
            styles.block,
            styles.changedBar,
            { borderLeftColor: mode === "redline" ? palette.addFg : palette.barColor },
          ]}
        >
          <MobilePlainBlock
            block={item.block}
            textStyle={textStyle}
            wrapStyle={{ backgroundColor: palette.addBg }}
          />
        </View>
      );
    case "del": {
      if (mode === "redline") {
        return (
          <Pressable
            onLongPress={
              onReplyText
                ? () => {
                    void Haptics.selectionAsync();
                    onReplyText("", item.text);
                  }
                : undefined
            }
            style={[styles.block, styles.changedBar, { borderLeftColor: palette.delBar }]}
          >
            <MobilePlainBlock
              block={item.block}
              textStyle={textStyle}
              selectable={false}
              wrapStyle={{ color: textStyle.mutedColor, textDecorationLine: "line-through" }}
            />
          </Pressable>
        );
      }
      const open = openStubs.has(item.stubKey);
      return (
        <View style={[styles.block, styles.changedBar, { borderLeftColor: palette.barColor }]}>
          <Pressable
            onPress={() => onToggleStub(item.stubKey)}
            onLongPress={
              onReplyText
                ? () => {
                    void Haptics.selectionAsync();
                    onReplyText("", item.text);
                  }
                : undefined
            }
          >
            <Text
              numberOfLines={open ? undefined : 1}
              style={[
                baseText,
                { color: textStyle.mutedColor, textDecorationLine: "line-through" },
              ]}
            >
              {item.text}
            </Text>
          </Pressable>
          {open ? (
            <MobileStubActions
              oldText={item.text}
              textStyle={textStyle}
              onReplyText={onReplyText}
            />
          ) : null}
        </View>
      );
    }
    case "mod-heading": {
      const size =
        item.level === 1
          ? textStyle.fontSize + 2
          : item.level === 2
            ? textStyle.fontSize + 1
            : textStyle.fontSize;
      return (
        <View
          style={[
            styles.block,
            styles.headingBlock,
            styles.changedBar,
            { borderLeftColor: palette.barColor },
          ]}
        >
          <Text
            selectable={isMobileDiffTextSelectable(mode, true)}
            style={[
              baseText,
              {
                color: textStyle.strongColor,
                fontFamily: textStyle.headingFontFamily,
                fontWeight: "600",
                fontSize: size,
                lineHeight: size * 1.35,
              },
            ]}
          >
            {renderMobileSegments(item.segments, mode, textStyle, palette, onSelectUnit)}
          </Text>
        </View>
      );
    }
    case "mod-para":
      return (
        <View style={[styles.block, styles.changedBar, { borderLeftColor: palette.barColor }]}>
          <Text selectable={isMobileDiffTextSelectable(mode, true)} style={baseText}>
            {renderMobileSegments(item.segments, mode, textStyle, palette, onSelectUnit)}
          </Text>
        </View>
      );
    case "mod-quote":
      return (
        <View style={[styles.block, styles.changedBar, { borderLeftColor: palette.barColor }]}>
          <View style={[styles.quote, { borderLeftColor: textStyle.quoteMarkerColor }]}>
            <Text
              selectable={isMobileDiffTextSelectable(mode, true)}
              style={[baseText, { color: textStyle.mutedColor }]}
            >
              {renderMobileSegments(item.segments, mode, textStyle, palette, onSelectUnit)}
            </Text>
          </View>
        </View>
      );
    case "rewrite": {
      if (mode === "redline") {
        return (
          <View style={styles.block}>
            <Pressable
              onLongPress={
                onReplyText
                  ? () => {
                      void Haptics.selectionAsync();
                      onReplyText("", item.oldText);
                    }
                  : undefined
              }
              style={[styles.changedBar, { borderLeftColor: palette.delBar, marginBottom: 6 }]}
            >
              <Text
                style={[
                  baseText,
                  { color: textStyle.mutedColor, textDecorationLine: "line-through" },
                ]}
              >
                {renderMobileFactTokens(
                  item.oldFactTokens,
                  textStyle,
                  palette.delBg,
                  palette.delFg,
                )}
              </Text>
            </Pressable>
            <View style={[styles.changedBar, { borderLeftColor: palette.addFg }]}>
              <Text selectable style={baseText}>
                {renderMobileFactTokens(item.newFactTokens, textStyle, palette.addBg)}
              </Text>
            </View>
          </View>
        );
      }
      const open = openStubs.has(item.stubKey);
      return (
        <View style={[styles.block, styles.changedBar, { borderLeftColor: palette.barColor }]}>
          <Pressable
            onPress={() => onToggleStub(item.stubKey)}
            onLongPress={
              onReplyText
                ? () => {
                    void Haptics.selectionAsync();
                    onReplyText("", item.oldText);
                  }
                : undefined
            }
          >
            <Text
              numberOfLines={open ? undefined : 1}
              style={[
                baseText,
                {
                  color: textStyle.mutedColor,
                  textDecorationLine: "line-through",
                  marginBottom: 2,
                },
              ]}
            >
              {item.oldText}
            </Text>
          </Pressable>
          {open ? (
            <MobileStubActions
              oldText={item.oldText}
              textStyle={textStyle}
              onReplyText={onReplyText}
            />
          ) : null}
          <Text selectable style={baseText}>
            {renderMobileFactTokens(item.newFactTokens, textStyle, palette.addBg)}
          </Text>
        </View>
      );
    }
    case "mod-list": {
      const keyed = keyedDocItems(item.items, (listItem) => {
        switch (listItem.kind) {
          case "eq":
            return `eq:${tokensToText(listItem.tokens)}`;
          case "ins":
            return `ins:${listItem.unitId}:${tokensToText(listItem.tokens)}`;
          case "del":
            return `del:${listItem.stubKey}`;
          case "mod":
            return `mod:${listItem.segments.map((s) => (s.kind === "unit" ? s.unitId : tokensToText(s.tokens))).join("|")}`;
        }
      });
      const rows: ReactNode[] = [];
      let liveNumber = item.start;
      for (const { key, item: listItem } of keyed) {
        const marker = item.ordered ? (listItem.kind === "del" ? "–" : `${liveNumber++}.`) : "•";
        rows.push(
          <MobileDiffListItem
            key={key}
            item={listItem}
            marker={marker}
            mode={mode}
            textStyle={textStyle}
            palette={palette}
            openStubs={openStubs}
            onToggleStub={onToggleStub}
            onSelectUnit={onSelectUnit}
            onReplyText={onReplyText}
          />,
        );
      }
      return <View style={[styles.block, styles.list]}>{rows}</View>;
    }
    case "mod-table": {
      const keyedRows = keyedDocItems(item.rows, (row) =>
        row.kind === "del"
          ? `del:${row.stubKey}`
          : `row:${row.cells.map((cell) => tokensToText(cell.tokens)).join("|")}`,
      );
      return (
        <View style={[styles.block, styles.changedBar, { borderLeftColor: palette.barColor }]}>
          <View style={styles.stackTable}>
            {keyedRows.map(({ key: rowKey, item: row }, rowIndex) => {
              const rowBorderStyle =
                rowIndex < keyedRows.length - 1
                  ? {
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: textStyle.dividerColor,
                    }
                  : null;
              if (row.kind === "del") {
                if (mode === "redline") {
                  return (
                    <Pressable
                      key={rowKey}
                      onLongPress={
                        onReplyText
                          ? () => {
                              void Haptics.selectionAsync();
                              onReplyText("", row.text);
                            }
                          : undefined
                      }
                      style={[
                        styles.stackRow,
                        styles.changedBar,
                        { borderLeftColor: palette.delBar },
                        rowBorderStyle,
                      ]}
                    >
                      <Text
                        style={[
                          baseText,
                          {
                            color: textStyle.mutedColor,
                            textDecorationLine: "line-through",
                            fontWeight: "500",
                          },
                        ]}
                      >
                        {row.cells[0] ? renderMobileTokens(row.cells[0], textStyle, true) : null}
                      </Text>
                      {keyedDocItems(row.cells.slice(1), (tokens) => tokensToText(tokens)).map(
                        ({ key: cellKey, item: tokens }, offset) => (
                          <View key={cellKey} style={styles.kvRow}>
                            <Text
                              style={[
                                baseText,
                                {
                                  color: textStyle.mutedColor,
                                  fontSize: textStyle.fontSize * 0.9,
                                },
                              ]}
                            >
                              {item.header[offset + 1]
                                ? tokensToText(item.header[offset + 1]!.tokens)
                                : ""}
                            </Text>
                            <Text
                              style={[
                                baseText,
                                {
                                  color: textStyle.mutedColor,
                                  textDecorationLine: "line-through",
                                  fontSize: textStyle.fontSize * 0.9,
                                },
                              ]}
                            >
                              {renderMobileTokens(tokens, textStyle, true)}
                            </Text>
                          </View>
                        ),
                      )}
                    </Pressable>
                  );
                }
                const open = openStubs.has(row.stubKey);
                return (
                  <View key={rowKey} style={[styles.stackRow, rowBorderStyle]}>
                    <Pressable
                      onPress={() => onToggleStub(row.stubKey)}
                      onLongPress={
                        onReplyText
                          ? () => {
                              void Haptics.selectionAsync();
                              onReplyText("", row.text);
                            }
                          : undefined
                      }
                    >
                      <Text
                        numberOfLines={open ? undefined : 1}
                        style={[
                          baseText,
                          { color: textStyle.mutedColor, textDecorationLine: "line-through" },
                        ]}
                      >
                        {row.text}
                      </Text>
                    </Pressable>
                    {open ? (
                      <MobileStubActions
                        oldText={row.text}
                        textStyle={textStyle}
                        onReplyText={onReplyText}
                      />
                    ) : null}
                  </View>
                );
              }
              const visibleCells = row.cells
                .map((cell, colIndex) => ({ cell, colIndex }))
                .filter(({ cell }) => mode === "redline" || !cell.deleted);
              const firstCell = visibleCells[0];
              const restCells = visibleCells.slice(1);
              return (
                <View
                  key={rowKey}
                  style={[
                    styles.stackRow,
                    row.inserted ? { backgroundColor: palette.addBg } : null,
                    rowBorderStyle,
                  ]}
                >
                  {firstCell ? (
                    <Text
                      selectable={isMobileDiffTextSelectable(
                        mode,
                        Boolean(firstCell.cell.changed || firstCell.cell.deleted),
                      )}
                      style={[baseText, { fontWeight: "500" }]}
                    >
                      <MobileDiffTableCell
                        cell={firstCell.cell}
                        mode={mode}
                        textStyle={textStyle}
                        palette={palette}
                        onSelectUnit={onSelectUnit}
                      />
                    </Text>
                  ) : null}
                  {keyedDocItems(
                    restCells,
                    ({ cell, colIndex }) => `${colIndex}:${tokensToText(cell.tokens)}`,
                  ).map(({ key: cellKey, item: { cell, colIndex } }) => (
                    <View key={cellKey} style={styles.kvRow}>
                      <Text
                        style={[
                          baseText,
                          { color: textStyle.mutedColor, fontSize: textStyle.fontSize * 0.9 },
                        ]}
                      >
                        {item.header[colIndex] ? tokensToText(item.header[colIndex]!.tokens) : ""}
                      </Text>
                      <Text
                        selectable={isMobileDiffTextSelectable(
                          mode,
                          Boolean(cell.changed || cell.deleted),
                        )}
                        style={[
                          baseText,
                          {
                            fontSize: textStyle.fontSize * 0.9,
                            flexShrink: 1,
                            textAlign: "right",
                          },
                        ]}
                      >
                        <MobileDiffTableCell
                          cell={cell}
                          mode={mode}
                          textStyle={textStyle}
                          palette={palette}
                          onSelectUnit={onSelectUnit}
                        />
                      </Text>
                    </View>
                  ))}
                </View>
              );
            })}
          </View>
        </View>
      );
    }
    case "pending-blocks":
      return (
        <>
          {keyedDocItems(item.blocks, (block) => block.key).map(({ key, item: block }) => (
            <View key={key} style={styles.block}>
              <MobilePlainBlock block={block} textStyle={textStyle} />
            </View>
          ))}
        </>
      );
    case "pending-caret":
      return (
        <View
          style={[styles.caret, { backgroundColor: themeColorWithAlpha(textStyle.color, 0.5) }]}
        />
      );
  }
}

export function DocDiffCodeBlock(props: {
  readonly code: string;
  readonly rawMeta: string | undefined;
  readonly fenceIndex: number;
  readonly complete: boolean;
  readonly dark: boolean;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onCiteText?: ((text: string) => void) | undefined;
}) {
  const { code, rawMeta, fenceIndex, complete, dark, textStyle, onCiteText } = props;
  const gt = useGT();
  const threadDocCtx = use(MobileThreadDocContext);
  const currentMessageId = use(MobileCurrentMessageIdContext);
  const [mode, setMode] = useState<DocDiffMode>("changes");
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [openStubs, setOpenStubs] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedUnitId, setSelectedUnitId] = useState<number | null>(null);

  const meta = parseDocFenceMeta(rawMeta);
  const split = splitDocFenceBody(code);
  const threadBase =
    split.inlineBefore === null && threadDocCtx
      ? resolveThreadDocBase({
          entries: threadDocCtx.entries,
          currentMessageId,
          currentFenceIndex: fenceIndex,
          meta,
          currentBody: split.after,
        })
      : null;

  const workspaceBasePath = resolveMobileWorkspaceBasePath({
    meta,
    hasInlineBefore: split.inlineBefore !== null,
    hasThreadBase: threadBase !== null,
  });
  const canQueryFileBase =
    workspaceBasePath !== null &&
    threadDocCtx !== null &&
    threadDocCtx.workspaceRoot !== null &&
    threadDocCtx.workspaceRoot !== "";
  const fileEnvironment = useEnvironmentPresentation(
    canQueryFileBase ? threadDocCtx.environmentId : null,
  );
  const fileAccessSession = useEnvironmentQuery(
    canQueryFileBase ? environmentSession.sessionStateAtom(threadDocCtx.environmentId) : null,
  );
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const workspaceFileQuery = useEnvironmentQuery(
    canQueryFileBase && fileAccess.canReadFiles && threadDocCtx.workspaceRoot
      ? projectEnvironment.readFile({
          environmentId: threadDocCtx.environmentId,
          input: {
            cwd: threadDocCtx.workspaceRoot,
            relativePath: workspaceBasePath,
            allowMissing: true,
          },
        })
      : null,
  );
  const workspaceFileData = workspaceFileQuery.data as ProjectReadFileResult | null;
  const fileBefore =
    workspaceFileData !== null && workspaceFileData.exists !== false && !workspaceFileData.truncated
      ? workspaceFileData.contents
      : null;

  const before = split.inlineBefore ?? threadBase?.before ?? fileBefore ?? null;
  const view = computeDocDiffView({
    before,
    after: split.after,
    mode,
    streaming: !complete,
    beforeComplete: split.beforeComplete,
  });

  const palette = docPaletteFor(dark, textStyle);
  const modeLabel = (mMode: DocDiffMode) => {
    switch (mMode) {
      case "changes":
        return gt("Changes", { $context: "document diff view showing changes" });
      case "redline":
        return gt("Redline", { $context: "document diff view showing inline deletions" });
      case "clean":
        return gt("Clean", { $context: "document diff view showing final text" });
    }
  };

  const titleLabel = meta.title ?? gt("Document");
  const versionBadge = meta.version
    ? threadBase?.baseVersion
      ? `${threadBase.baseVersion} → ${meta.version}`
      : meta.version
    : null;
  const headerLabel = [titleLabel, versionBadge].filter(Boolean).join(" · ");
  const labelColor = themeColorWithAlpha(textStyle.codeColor, 0.6);
  const labelSize = textStyle.fontSize * 0.9 * 0.85;
  const onJumpToDoc = threadDocCtx?.onJumpToDoc;
  const headerSlot =
    meta.version && threadBase?.baseVersion && onJumpToDoc ? (
      <View style={styles.headerLabelRow}>
        <Text
          numberOfLines={1}
          style={[styles.headerLabelText, { color: labelColor, fontSize: labelSize }]}
        >
          {`${titleLabel} · `}
        </Text>
        <Pressable
          accessibilityRole="button"
          hitSlop={6}
          onPress={() => {
            void Haptics.selectionAsync();
            onJumpToDoc(threadBase.sourceMessageId, threadBase.sourceDocKey);
          }}
        >
          <Text
            style={[
              styles.headerLabelText,
              {
                color: textStyle.linkColor,
                fontSize: labelSize,
                textDecorationLine: "underline",
              },
            ]}
          >
            {threadBase.baseVersion}
          </Text>
        </Pressable>
        <Text style={[styles.headerLabelText, { color: labelColor, fontSize: labelSize }]}>
          {` → ${meta.version}`}
        </Text>
      </View>
    ) : undefined;

  const canReply = Boolean(threadDocCtx?.onReplyToDocUnit || onCiteText);
  const replyToText = canReply
    ? (newText: string, oldText: string) => {
        if (threadDocCtx?.onReplyToDocUnit) {
          threadDocCtx.onReplyToDocUnit({
            messageId: currentMessageId,
            newText,
            oldText,
          });
          return;
        }
        const quote = newText || oldText;
        if (quote) onCiteText?.(quote);
      }
    : undefined;

  const activeUnit: Extract<DocDiffUnit, { scope: "inline" }> | null =
    selectedUnitId !== null &&
    selectedUnitId < view.units.length &&
    view.units[selectedUnitId]?.scope === "inline"
      ? (view.units[selectedUnitId] as Extract<DocDiffUnit, { scope: "inline" }>)
      : null;

  const cycleMode = () => {
    void Haptics.selectionAsync();
    const next = DOC_MODES[(DOC_MODES.indexOf(mode) + 1) % DOC_MODES.length]!;
    setMode(next);
    setSelectedUnitId(null);
  };

  const toggleFold = (key: string) => {
    setOpenFolds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleStub = (key: string) => {
    setOpenStubs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderSection = (section: DocDiffSection) => {
    if (section.foldable && section.heading) {
      const open = openFolds.has(section.key);
      const headingText = tokensToText(section.heading.inline);
      return (
        <View key={section.key} style={styles.block}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => toggleFold(section.key)}
            onLongPress={
              replyToText
                ? () => {
                    void Haptics.selectionAsync();
                    replyToText(headingText, headingText);
                  }
                : undefined
            }
            style={styles.foldRow}
          >
            <Text style={{ color: textStyle.mutedColor, fontSize: textStyle.fontSize * 0.85 }}>
              {open ? "▾" : "›"}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                color: open ? textStyle.strongColor : textStyle.mutedColor,
                fontFamily: textStyle.headingFontFamily,
                fontWeight: "600",
                fontSize: textStyle.fontSize,
                flexShrink: 1,
              }}
            >
              {headingText}
            </Text>
          </Pressable>
          {open ? (
            <View style={{ marginTop: 6 }}>
              {keyedDocItems(section.items.slice(1), docRenderItemFingerprint).map(
                ({ key, item }) => (
                  <MobileDiffItem
                    key={key}
                    item={item}
                    mode={mode}
                    textStyle={textStyle}
                    palette={palette}
                    openStubs={openStubs}
                    onToggleStub={toggleStub}
                    onSelectUnit={(id) =>
                      setSelectedUnitId((current) => (current === id ? null : id))
                    }
                    onReplyText={replyToText}
                  />
                ),
              )}
            </View>
          ) : null}
        </View>
      );
    }
    return (
      <Fragment key={section.key}>
        {keyedDocItems(section.items, docRenderItemFingerprint).map(({ key, item }) => (
          <MobileDiffItem
            key={`${section.key}:${key}`}
            item={item}
            mode={mode}
            textStyle={textStyle}
            palette={palette}
            openStubs={openStubs}
            onToggleStub={toggleStub}
            onSelectUnit={(id) => setSelectedUnitId((current) => (current === id ? null : id))}
            onReplyText={replyToText}
          />
        ))}
      </Fragment>
    );
  };

  return (
    <CodeBlockFrame
      label={headerLabel}
      labelSlot={headerSlot}
      textStyle={textStyle}
      actions={
        <>
          {view.hasDiff ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Document diff view")}
              onPress={cycleMode}
              style={[
                styles.modePill,
                { borderColor: themeColorWithAlpha(textStyle.codeColor, 0.25) },
              ]}
            >
              <Text
                style={{
                  color: textStyle.codeColor,
                  fontSize: textStyle.fontSize * 0.78,
                  fontWeight: "500",
                }}
              >
                {modeLabel(mode)}
              </Text>
            </Pressable>
          ) : null}
          {complete ? (
            <CodeBlockHeaderButton
              icon="doc.on.doc"
              label={gt("Copy revised text")}
              textStyle={textStyle}
              onPress={() => copyTextWithHaptic(split.after)}
            />
          ) : null}
        </>
      }
    >
      <View style={styles.body}>
        {view.awaitingBefore ? (
          <Text style={{ color: textStyle.mutedColor, fontSize: textStyle.fontSize * 0.88 }}>
            {gt("Preparing diff…")}
          </Text>
        ) : (
          view.sections.map(renderSection)
        )}
        {activeUnit ? (
          <View
            style={[
              styles.inspector,
              {
                borderColor: textStyle.dividerColor,
                backgroundColor: themeColorWithAlpha(textStyle.color, 0.04),
              },
            ]}
          >
            <View style={styles.inspectorHeader}>
              <Text style={{ color: textStyle.mutedColor, fontSize: textStyle.fontSize * 0.8 }}>
                {inlineKindLabel(activeUnit.kind, gt)}
              </Text>
              <View style={styles.inspectorActions}>
                {activeUnit.oldText.length > 0 && activeUnit.kind !== "added" ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => copyTextWithHaptic(activeUnit.oldText)}
                  >
                    <Text
                      style={{ color: textStyle.linkColor, fontSize: textStyle.fontSize * 0.8 }}
                    >
                      {gt("Copy original")}
                    </Text>
                  </Pressable>
                ) : null}
                {replyToText ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      replyToText(activeUnit.newText, activeUnit.oldText);
                      setSelectedUnitId(null);
                    }}
                  >
                    <Text
                      style={{ color: textStyle.linkColor, fontSize: textStyle.fontSize * 0.8 }}
                    >
                      {gt("Reply", { $context: "verb, reply to this change" })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
            {activeUnit.oldTokens.length > 0 ? (
              <Text
                selectable
                style={{
                  color: textStyle.color,
                  fontFamily: textStyle.fontFamily,
                  fontSize: textStyle.fontSize * 0.92,
                  lineHeight: textStyle.lineHeight * 0.92,
                  marginTop: 4,
                }}
              >
                {renderMobileTokens(activeUnit.oldTokens, textStyle, true)}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </CodeBlockFrame>
  );
}

const styles = StyleSheet.create({
  body: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  block: {
    gap: 4,
  },
  headingBlock: {
    marginTop: 4,
  },
  changedBar: {
    borderLeftWidth: 2,
    paddingLeft: 10,
  },
  quote: {
    borderLeftWidth: 2,
    paddingLeft: 10,
  },
  list: {
    gap: 4,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  bullet: {
    minWidth: 14,
  },
  listText: {
    flex: 1,
  },
  foldRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  stackTable: {
    gap: 6,
  },
  stackRow: {
    paddingBottom: 6,
    gap: 2,
  },
  kvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 10,
  },
  modePill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  caret: {
    width: 7,
    height: 16,
    borderRadius: 1,
  },
  inspector: {
    marginTop: 4,
    padding: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inspectorHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  inspectorActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  stubActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginTop: 4,
    marginBottom: 2,
  },
  headerLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
  },
  headerLabelText: {
    fontWeight: "500",
    flexShrink: 1,
  },
});
