import { HStack, Image, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import {
  accessibilityElement,
  accessibilityLabel,
  activityBackgroundTint,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  minimumScaleFactor,
  padding,
  resizable,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import {
  createLiveActivity,
  type LiveActivityComponent,
  type LiveActivityLayout,
} from "expo-widgets";
import type { ComponentProps } from "react";

type LiveActivityEnvironment = Parameters<LiveActivityComponent<FireVoiceActivityProps>>[1];

export type FireVoiceActivityPhase =
  | "recording"
  | "transcribing"
  | "sending"
  | "sent"
  | "queued"
  | "failed";

export interface FireVoiceActivityProps {
  readonly phase: FireVoiceActivityPhase;
  readonly title: string;
  readonly subtitle?: string;
  readonly durationLabel?: string;
  readonly transcriptPreview?: string;
  readonly deepLink?: string;
}

function FireVoiceActivity(
  props: FireVoiceActivityProps,
  environment: LiveActivityEnvironment,
): LiveActivityLayout {
  "widget";

  type Foreground = Parameters<typeof foregroundStyle>[0];
  type SFName = NonNullable<ComponentProps<typeof Image>["systemName"]>;

  const primaryForeground = { type: "hierarchical", style: "primary" } as const;
  const secondaryForeground = { type: "hierarchical", style: "secondary" } as const;
  const monochrome =
    environment.widgetRenderingMode === "accented" || environment.widgetRenderingMode === "vibrant";
  const isLightScheme = environment.colorScheme === "light";

  const phaseTint = (phase: FireVoiceActivityPhase): Foreground => {
    if (environment.isLuminanceReduced) {
      return secondaryForeground;
    }
    if (monochrome) {
      return primaryForeground;
    }
    switch (phase) {
      case "recording":
        return isLightScheme ? "#dc2626" : "#ff453a";
      case "transcribing":
        return isLightScheme ? "#ea580c" : "#fb923c";
      case "sending":
        return isLightScheme ? "#0284c7" : "#38bdf8";
      case "sent":
        return isLightScheme ? "#059669" : "#34d399";
      case "queued":
        return isLightScheme ? "#d97706" : "#fbbf24";
      case "failed":
        return isLightScheme ? "#dc2626" : "#fca5a5";
    }
  };

  const phaseSymbol = (phase: FireVoiceActivityPhase): SFName => {
    switch (phase) {
      case "recording":
      case "transcribing":
        return "waveform";
      case "sending":
        return "arrow.up.circle.fill";
      case "sent":
        return "checkmark.circle.fill";
      case "queued":
        return "icloud.slash";
      case "failed":
        return "exclamationmark.triangle.fill";
    }
  };

  const durationLabel = props.durationLabel?.trim() || undefined;
  const transcriptPreview = props.transcriptPreview?.trim() || undefined;
  const subtitle = props.subtitle?.trim() || undefined;

  const compactStatus = (): string => {
    switch (props.phase) {
      case "recording":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return durationLabel ?? "Rec";
      case "transcribing":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return durationLabel ?? "Working";
      case "sending":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return "Sending";
      case "sent":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return "Sent";
      case "queued":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return "Saved";
      case "failed":
        // oxlint-disable-next-line t3code/no-untranslated-copy -- Live Activity extension runs without app i18n catalogs
        return "Retry";
    }
  };

  const rawDeepLink = props.deepLink?.trim();
  const deepLink = rawDeepLink
    ? rawDeepLink.startsWith("/") && !rawDeepLink.startsWith("//")
      ? `t3code://${rawDeepLink.slice(1)}`
      : /^(?:t3code|t3code-dev|t3code-preview):\/\/.+/.test(rawDeepLink)
        ? rawDeepLink
        : null
    : null;
  const linkModifiers = deepLink ? [widgetURL(deepLink)] : [];

  const tint = phaseTint(props.phase);
  const symbol = phaseSymbol(props.phase);
  const statusLabel = compactStatus();
  const trailingLabel = durationLabel ?? statusLabel;
  const showSeparateDuration = durationLabel !== undefined && durationLabel !== statusLabel;
  const hasBottomContent = transcriptPreview !== undefined || subtitle !== undefined;
  const brandLabel = "Akiva Bot";

  const renderGlyph = (
    systemName: SFName,
    size: number,
    color: Foreground,
    modifiers: typeof linkModifiers = [],
  ) => (
    <HStack
      modifiers={[frame({ width: size, height: size }), foregroundStyle(color), ...modifiers]}
    >
      <Image systemName={systemName} modifiers={[resizable()]} />
    </HStack>
  );

  return {
    banner: (
      <VStack
        alignment="leading"
        spacing={6}
        modifiers={[
          padding({ all: 14 }),
          activityBackgroundTint(environment.isLiquidGlassAvailable ? "clear" : null),
          ...linkModifiers,
        ]}
      >
        <HStack spacing={6} alignment="center">
          {renderGlyph(symbol, 14, tint)}
          <Text
            modifiers={[
              font({ weight: "semibold", size: 12 }),
              foregroundStyle(secondaryForeground),
              lineLimit(1),
            ]}
          >
            {brandLabel}
          </Text>
          <Spacer minLength={6} />
          {showSeparateDuration ? (
            <Text
              modifiers={[
                font({ weight: "medium", size: 12 }),
                foregroundStyle(secondaryForeground),
                lineLimit(1),
              ]}
            >
              {durationLabel}
            </Text>
          ) : null}
          <Text
            modifiers={[
              font({ weight: "semibold", size: 12 }),
              foregroundStyle(tint),
              lineLimit(1),
              layoutPriority(1),
            ]}
          >
            {statusLabel}
          </Text>
        </HStack>
        <Text
          modifiers={[
            font({ weight: "semibold", size: 14 }),
            foregroundStyle(primaryForeground),
            lineLimit(1),
          ]}
        >
          {props.title}
        </Text>
        {transcriptPreview ? (
          <Text modifiers={[font({ size: 13 }), foregroundStyle(primaryForeground), lineLimit(2)]}>
            {transcriptPreview}
          </Text>
        ) : null}
        {subtitle ? (
          <Text
            modifiers={[
              font({ size: 12 }),
              foregroundStyle(secondaryForeground),
              lineLimit(transcriptPreview ? 1 : 2),
            ]}
          >
            {subtitle}
          </Text>
        ) : null}
      </VStack>
    ),
    bannerSmall: (
      <VStack alignment="leading" spacing={4} modifiers={[padding({ all: 10 }), ...linkModifiers]}>
        <HStack spacing={6} alignment="center">
          {renderGlyph(symbol, 13, tint)}
          <Text
            modifiers={[
              font({ weight: "semibold", size: 13 }),
              foregroundStyle(primaryForeground),
              lineLimit(1),
            ]}
          >
            {props.title}
          </Text>
          <Spacer minLength={6} />
          <Text
            modifiers={[
              font({ weight: "semibold", size: 11 }),
              foregroundStyle(tint),
              lineLimit(1),
              layoutPriority(1),
            ]}
          >
            {statusLabel}
          </Text>
        </HStack>
        {transcriptPreview || subtitle ? (
          <Text
            modifiers={[font({ size: 12 }), foregroundStyle(secondaryForeground), lineLimit(2)]}
          >
            {transcriptPreview ?? subtitle}
          </Text>
        ) : null}
      </VStack>
    ),
    compactLeading: (
      <HStack
        modifiers={[
          accessibilityElement("ignore"),
          accessibilityLabel(props.title),
          ...linkModifiers,
        ]}
      >
        {renderGlyph(symbol, 14, tint)}
      </HStack>
    ),
    compactTrailing: (
      <Text
        modifiers={[
          font({ weight: "semibold", size: 11 }),
          foregroundStyle(tint),
          lineLimit(1),
          minimumScaleFactor(0.6),
          ...linkModifiers,
        ]}
      >
        {statusLabel}
      </Text>
    ),
    minimal: (
      <HStack
        modifiers={[
          accessibilityElement("ignore"),
          accessibilityLabel(props.title),
          ...linkModifiers,
        ]}
      >
        {renderGlyph(symbol, 13, tint)}
      </HStack>
    ),
    expandedLeading: (
      <HStack spacing={5} alignment="center" modifiers={[padding({ leading: 4, vertical: 4 })]}>
        {renderGlyph(symbol, 14, tint)}
        <Text
          modifiers={[
            font({ weight: "semibold", size: 12 }),
            foregroundStyle(secondaryForeground),
            lineLimit(1),
            minimumScaleFactor(0.75),
          ]}
        >
          {brandLabel}
        </Text>
      </HStack>
    ),
    expandedTrailing: (
      <HStack spacing={4} alignment="center" modifiers={[padding({ trailing: 4, vertical: 4 })]}>
        <Text
          modifiers={[
            font({ weight: "semibold", size: 12 }),
            foregroundStyle(tint),
            lineLimit(1),
            minimumScaleFactor(0.75),
          ]}
        >
          {trailingLabel}
        </Text>
      </HStack>
    ),
    expandedCenter: (
      <Text
        modifiers={[
          font({ weight: "semibold", size: 13 }),
          foregroundStyle(primaryForeground),
          lineLimit(1),
          ...(hasBottomContent ? [] : linkModifiers),
        ]}
      >
        {props.title}
      </Text>
    ),
    expandedBottom: hasBottomContent ? (
      <VStack
        alignment="leading"
        spacing={3}
        modifiers={[padding({ vertical: 2, horizontal: 8 }), ...linkModifiers]}
      >
        {transcriptPreview ? (
          <Text modifiers={[font({ size: 12 }), foregroundStyle(primaryForeground), lineLimit(2)]}>
            {transcriptPreview}
          </Text>
        ) : null}
        {subtitle ? (
          <Text
            modifiers={[
              font({ size: 11 }),
              foregroundStyle(secondaryForeground),
              lineLimit(transcriptPreview ? 1 : 2),
            ]}
          >
            {subtitle}
          </Text>
        ) : null}
      </VStack>
    ) : null,
  };
}

export default createLiveActivity<FireVoiceActivityProps>("FireVoiceActivity", FireVoiceActivity);
