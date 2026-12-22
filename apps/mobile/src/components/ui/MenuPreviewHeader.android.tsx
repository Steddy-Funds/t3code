import { RNHostView } from "@expo/ui/jetpack-compose";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "./AppText";
import { SymbolView } from "./AppSymbol.android";
import { MENU_PREVIEW_PROMPT_LINES, type MenuPreviewSource } from "./menuPreview";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

/** Android menus have no separate preview, so its content heads the menu. Mounted while open. */
export function MenuPreviewHeader(props: {
  readonly preview: () => MenuPreviewSource;
  readonly width: number;
}) {
  const { scale } = useAndroidControlSizing();
  const [source] = useState(props.preview);
  const [content, setContent] = useState(source.initial);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to server reads for as long as the menu is on screen
  useEffect(() => source.watch(setContent), [source]);
  return (
    <RNHostView matchContents>
      <View
        accessible
        className="gap-1.5 border-b border-border"
        style={{
          width: props.width,
          paddingHorizontal: 16 * scale,
          paddingTop: 8 * scale,
          paddingBottom: 12 * scale,
        }}
      >
        <Text className="text-base font-t3-bold text-foreground" numberOfLines={2}>
          {content.title}
        </Text>
        {content.lines.map((line) => (
          <View key={line.symbol} className="flex-row items-center gap-2">
            <SymbolView
              name={line.symbol}
              size={14 * scale}
              type="monochrome"
              tintColorClassName="accent-icon-muted"
            />
            <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
              {line.text}
              {line.note ? (
                <Text
                  className={
                    line.noteIsAlert
                      ? "text-xs text-danger-foreground"
                      : "text-xs text-foreground-muted"
                  }
                >
                  {` · ${line.note}`}
                </Text>
              ) : null}
            </Text>
          </View>
        ))}
        {content.prompt ? (
          <View className="mt-1 gap-1 border-t border-border pt-2">
            <Text className="text-xs text-foreground-muted">{content.prompt.label}</Text>
            <View>
              {/* Holds the prompt's room at any text size, so the menu stays put when it loads. */}
              <Text accessible={false} className="text-xs opacity-0">
                {"\n".repeat(MENU_PREVIEW_PROMPT_LINES - 1)}
              </Text>
              <Text
                className="absolute inset-x-0 top-0 text-xs text-foreground"
                numberOfLines={MENU_PREVIEW_PROMPT_LINES}
              >
                {content.prompt.text}
              </Text>
            </View>
          </View>
        ) : null}
        {content.footer ? (
          <Text
            className="mt-1 border-t border-border pt-2 text-xs text-foreground-muted"
            numberOfLines={2}
          >
            {content.footer}
          </Text>
        ) : null}
      </View>
    </RNHostView>
  );
}
