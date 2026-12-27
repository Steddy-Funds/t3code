import { useGT } from "gt-react-native";
import { cn } from "../../lib/cn";
import { MOBILE_MOTION, MOBILE_SHAPE } from "../../lib/designTokens";
import { type ReactNode, use, useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { GestureDetector, usePanGesture, type PanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  FadeOut,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type EntryAnimationsValues,
} from "react-native-reanimated";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";

import { AppText } from "./AppText";
import { Button } from "./Button";
import { GlassSurface } from "./GlassSurface";
import { useControlTheme } from "./useControlTheme";
import { IconButton } from "./IconButton";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SymbolView } from "./AppSymbol";

export type ToastAction = {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onPress: () => void;
};

export type ToastProps = {
  readonly message: string;
  readonly description?: string;
  readonly singleLine?: boolean;
  readonly placement?: "top" | "bottom";
  readonly tone?: "default" | "success" | "warning" | "danger";
  readonly busy?: boolean;
  readonly leading?: ReactNode;
  readonly action?: ToastAction;
  readonly secondaryAction?: ToastAction;
  /** Details a chevron beside the message reveals below it while `expanded`. */
  readonly children?: ReactNode;
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** The toast's height without its details, which stays put while they animate open. */
  readonly onCollapsedHeightChange?: (height: number) => void;
} & (
  | { readonly dismissMode: "swipe"; readonly onDismiss: () => void }
  | { readonly dismissMode?: "button"; readonly onDismiss?: () => void }
);

export function CompactToastActionButton(props: { readonly action: ToastAction }) {
  const { action } = props;
  const disabled = Boolean(action.disabled || action.loading);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.accessibilityLabel ?? action.label}
      accessibilityHint={action.accessibilityHint}
      accessibilityState={{ disabled, busy: Boolean(action.loading) }}
      disabled={disabled}
      hitSlop={6}
      onPress={action.onPress}
      className={cn(
        "min-h-8 shrink-0 flex-row items-center justify-center gap-1.5 rounded-full px-3 active:opacity-70",
        disabled ? "bg-subtle-strong" : "bg-secondary",
        action.disabled && "opacity-50",
      )}
    >
      {action.loading ? (
        <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
      ) : null}
      <AppText
        textRole="label"
        numberOfLines={1}
        className={cn(
          "font-t3-semibold",
          disabled ? "text-foreground-muted" : "text-secondary-foreground",
        )}
      >
        {action.label}
      </AppText>
    </Pressable>
  );
}

const SWIPE_TIMING = { duration: 160, reduceMotion: ReduceMotion.System };
const TOP_UPWARD_RUBBER_BAND = 28;
const TOP_UPWARD_MIN_DISTANCE = 12;
const TOP_UPWARD_MAX_DISTANCE = 24;
const TOP_UPWARD_DISMISS_VELOCITY = 500;
const HORIZONTAL_DISMISS_VELOCITY = 800;
const FALLBACK_TOAST_WIDTH = 320;
const FALLBACK_TOAST_HEIGHT = 56;
const ENTER_TIMING = {
  duration: MOBILE_MOTION.enter,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};
const TOAST_EXITING = FadeOut.duration(MOBILE_MOTION.exit).reduceMotion(ReduceMotion.System);
const COLLAPSE_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export type ToastSwipeRelease =
  | { readonly kind: "dismiss-up"; readonly targetY: number }
  | { readonly kind: "dismiss-horizontal"; readonly targetX: number }
  | { readonly kind: "reset" };

export type ToastSwipeGestureMode =
  | "horizontal-only"
  | "full-vertical-and-horizontal"
  | "header-vertical-card-horizontal";

export function toastSwipeGestureMode(options: {
  readonly isTop: boolean;
  readonly hasExpandedChildren: boolean;
}): ToastSwipeGestureMode {
  if (!options.isTop) return "horizontal-only";
  return options.hasExpandedChildren
    ? "header-vertical-card-horizontal"
    : "full-vertical-and-horizontal";
}

export function topToastOffset(topInset: number): number {
  return Math.max(topInset, 8) + 4;
}

export function toastInlineAction(options: {
  readonly isTop: boolean;
  readonly singleLine: boolean;
  readonly hasDescription: boolean;
  readonly hasPairedActions: boolean;
  readonly fontScale: number;
  readonly windowWidth: number;
}): boolean {
  if (options.singleLine) return true;
  if (options.isTop) {
    return options.fontScale < 1.5 && (!options.hasPairedActions || options.windowWidth >= 340);
  }
  return !options.hasDescription && options.fontScale < 1.5;
}

export function toastEntryOriginY(options: {
  readonly isTop: boolean;
  readonly targetOriginY: number;
  readonly targetHeight: number;
}): number {
  "worklet";
  return options.isTop
    ? options.targetOriginY - options.targetHeight - 12
    : options.targetOriginY + options.targetHeight + 12;
}

export function dampDownwardDrag(translationY: number): number {
  "worklet";
  if (translationY <= 0) return translationY;
  return (translationY * TOP_UPWARD_RUBBER_BAND) / (translationY + TOP_UPWARD_RUBBER_BAND);
}

export function resolveToastSwipeRelease(options: {
  readonly isTop: boolean;
  readonly canceled: boolean;
  readonly translationX: number;
  readonly translationY: number;
  readonly velocityX: number;
  readonly velocityY: number;
  readonly width: number;
  readonly height: number;
  readonly topInset: number;
}): ToastSwipeRelease {
  "worklet";
  if (options.canceled) return { kind: "reset" };
  const effectiveWidth = options.width > 0 ? options.width : FALLBACK_TOAST_WIDTH;
  const effectiveHeight = options.height > 0 ? options.height : FALLBACK_TOAST_HEIGHT;
  const upwardThreshold = Math.max(
    TOP_UPWARD_MIN_DISTANCE,
    Math.min(effectiveHeight * 0.25, TOP_UPWARD_MAX_DISTANCE),
  );
  const dismissUp =
    options.isTop &&
    (options.translationY < -upwardThreshold ||
      (options.velocityY < -TOP_UPWARD_DISMISS_VELOCITY && options.translationY < 0));
  const dismissHorizontal =
    Math.abs(options.translationX) > effectiveWidth * 0.25 ||
    (Math.abs(options.velocityX) > HORIZONTAL_DISMISS_VELOCITY &&
      options.translationX * options.velocityX > 0);
  if (
    dismissUp &&
    (!dismissHorizontal || Math.abs(options.translationY) >= Math.abs(options.translationX))
  ) {
    return {
      kind: "dismiss-up",
      targetY: -(effectiveHeight + options.topInset + 24),
    };
  }
  if (dismissHorizontal) {
    const direction = Math.sign(options.translationX || options.velocityX);
    return {
      kind: "dismiss-horizontal",
      targetX: direction * (effectiveWidth + 24),
    };
  }
  return { kind: "reset" };
}

export function Toast(props: ToastProps) {
  return props.dismissMode === "swipe" ? (
    <SwipeableToast {...props} />
  ) : (
    <ToastContent {...props} />
  );
}

function ToastContent(
  props: ToastProps & { readonly glassReady?: boolean; readonly headerGesture?: PanGesture },
) {
  const gt = useGT();
  const { fontScale, width: windowWidth } = useWindowDimensions();
  const { colorScheme } = useControlTheme();
  const isTop = props.placement === "top";
  const borderRadius = isTop
    ? Platform.OS === "ios"
      ? 20
      : 18
    : Platform.OS === "ios"
      ? 28
      : MOBILE_SHAPE.toast;
  const { onCollapsedHeightChange } = props;
  const hasActions = Boolean(props.action || props.secondaryAction);
  const hasPairedActions = Boolean(props.action && props.secondaryAction);
  // Explicit single-line notices reserve the action's width and truncate the text.
  const inlineAction = toastInlineAction({
    isTop,
    singleLine: props.singleLine === true,
    hasDescription: Boolean(props.description),
    hasPairedActions,
    fontScale,
    windowWidth,
  });
  const message =
    props.singleLine && props.description
      ? `${props.message}: ${props.description}`
      : props.message;
  const renderAction = (item: ToastAction) =>
    isTop ? (
      <CompactToastActionButton action={item} />
    ) : (
      <Button
        label={item.label}
        accessibilityLabel={item.accessibilityLabel}
        accessibilityHint={item.accessibilityHint}
        disabled={item.disabled}
        loading={item.loading}
        onPress={item.onPress}
        size={Platform.OS === "ios" ? "compact" : "default"}
      />
    );
  const actions = hasActions ? (
    props.secondaryAction && props.action ? (
      <View
        testID="toast-actions"
        className={cn("shrink-0 flex-row items-center", isTop ? "gap-1.5" : "gap-2")}
      >
        {renderAction(props.secondaryAction)}
        {renderAction(props.action)}
      </View>
    ) : (
      renderAction((props.action ?? props.secondaryAction)!)
    )
  ) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces the toast message to VoiceOver through AccessibilityInfo
  useEffect(() => {
    if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(props.message);
  }, [props.message]);
  const header = (
    <View
      onLayout={
        onCollapsedHeightChange &&
        ((event) => {
          // The surface pads this block equally above and below.
          const { y, height } = event.nativeEvent.layout;
          onCollapsedHeightChange(height + y * 2);
        })
      }
    >
      <View
        testID="toast-header-row"
        className={cn(
          "flex-row items-center",
          isTop ? "gap-2.5" : "gap-3",
          // Match the leading inset to the action label's, which sits inside the button's padding.
          !isTop && Platform.OS === "ios" && inlineAction && actions && "pl-5",
          !isTop && Platform.OS === "ios" && props.onExpandedChange && "pl-3",
        )}
      >
        {props.busy ? (
          <AppActivityIndicator />
        ) : props.leading ? (
          props.leading
        ) : (
          <SymbolView
            name={
              props.tone === "danger" || props.tone === "warning"
                ? "exclamationmark.triangle"
                : "checkmark.circle"
            }
            size={isTop ? 18 : 20}
            tintColorClassName={
              props.tone === "danger"
                ? "accent-danger-foreground"
                : props.tone === "warning"
                  ? "accent-warning-foreground"
                  : "accent-icon"
            }
          />
        )}
        <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
          <AppText
            textRole="footnote"
            className="font-t3-semibold"
            numberOfLines={props.singleLine ? 1 : isTop ? 2 : undefined}
            accessibilityLabel={props.singleLine ? message : undefined}
          >
            {message}
          </AppText>
          {props.description && !props.singleLine ? (
            <AppText
              textRole="label"
              className="text-foreground-muted"
              numberOfLines={isTop ? 1 : undefined}
            >
              {props.description}
            </AppText>
          ) : null}
        </View>
        {inlineAction && actions ? <View className="shrink-0 self-center">{actions}</View> : null}
        {props.onExpandedChange ? (
          <Disclosure
            expanded={props.expanded === true}
            onExpandedChange={props.onExpandedChange}
          />
        ) : null}
        {props.onDismiss && props.dismissMode !== "swipe" ? (
          <IconButton
            accessibilityLabel={gt`Dismiss message`}
            icon="xmark"
            onPress={props.onDismiss}
          />
        ) : null}
      </View>
      {actions && !inlineAction ? (
        <View
          testID="toast-stacked-actions"
          className={isTop ? "mt-1.5 flex-row items-center justify-end" : "mt-2 self-end"}
        >
          {actions}
        </View>
      ) : null}
    </View>
  );
  const surface = (
    <GlassSurface
      key={props.glassReady === false ? "entering" : "settled"}
      chrome={Platform.OS === "ios" && colorScheme === "dark" ? "none" : undefined}
      tintColor={Platform.OS === "ios" ? null : undefined}
      className={
        isTop
          ? Platform.OS === "ios"
            ? "bg-transparent px-3 py-2"
            : "px-3 py-2"
          : Platform.OS === "ios"
            ? "bg-transparent p-2"
            : "p-3"
      }
      style={{ borderRadius }}
    >
      {props.headerGesture ? (
        <GestureDetector gesture={props.headerGesture}>{header}</GestureDetector>
      ) : (
        header
      )}
      {props.children ? (
        <ToastExpansion expanded={props.expanded === true} compact={isTop}>
          {props.children}
        </ToastExpansion>
      ) : null}
    </GlassSurface>
  );
  return Platform.OS === "ios" ? (
    <View
      style={{
        borderRadius,
        boxShadow: [
          {
            offsetX: 0,
            offsetY: 0,
            blurRadius: 8,
            color: colorScheme === "dark" ? "rgba(0, 0, 0, 0.22)" : "rgba(0, 0, 0, 0.08)",
          },
        ],
      }}
    >
      {surface}
    </View>
  ) : (
    surface
  );
}

function Disclosure(props: {
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
}) {
  const gt = useGT();
  const { expanded } = props;
  const turn = useDerivedValue(() =>
    withTiming(expanded ? 1 : 0, expanded ? ENTER_TIMING : COLLAPSE_TIMING),
  );
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 180}deg` }],
  }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Details`}
      accessibilityState={{ expanded }}
      hitSlop={4}
      onPress={() => props.onExpandedChange(!expanded)}
      className={cn(
        "items-center justify-center rounded-full bg-secondary active:opacity-70",
        Platform.OS === "ios" ? "size-10" : "size-12",
      )}
    >
      <Animated.View style={chevronStyle}>
        <SymbolView name="chevron.up" size={16} tintColorClassName="accent-secondary-foreground" />
      </Animated.View>
    </Pressable>
  );
}

/**
 * Animates the clip's height every frame so the glass grows with it; a layout transition on the
 * content alone left the glass jumping to its final size. Content stays mounted until collapsed.
 */
function ToastExpansion(props: {
  readonly expanded: boolean;
  readonly compact?: boolean;
  readonly children: ReactNode;
}) {
  const { expanded } = props;
  const [mounted, setMounted] = useState(expanded);
  if (expanded && !mounted) setMounted(true);
  const contentHeight = useSharedValue(0);
  const progress = useDerivedValue(() =>
    withTiming(expanded ? 1 : 0, expanded ? ENTER_TIMING : COLLAPSE_TIMING, (finished) => {
      if (finished && !expanded) runOnJS(setMounted)(false);
    }),
  );
  const clipStyle = useAnimatedStyle(() => ({
    height: contentHeight.value * progress.value,
    opacity: progress.value,
  }));
  if (!mounted) return null;
  return (
    <Animated.View style={[{ overflow: "hidden" }, clipStyle]}>
      {/* Absolute, so it lays out at its natural height inside the shorter clip. */}
      <View
        testID="toast-expansion"
        className={cn(
          "absolute inset-x-0 top-0",
          props.compact ? "pt-2" : Platform.OS === "ios" ? "px-3 pt-1 pb-2" : "pt-3",
        )}
        onLayout={(event) => contentHeight.set(event.nativeEvent.layout.height)}
      >
        {props.children}
      </View>
    </Animated.View>
  );
}
function SwipeableToast(props: ToastProps & { readonly onDismiss: () => void }) {
  const gt = useGT();
  const topInset = use(SafeAreaInsetsContext)?.top ?? 0;
  const isTop = props.placement === "top";
  const [glassReady, setGlassReady] = useState(Platform.OS !== "ios");
  const [dismissingOverlay, setDismissingOverlay] = useState(false);
  const finishEntering = useCallback(() => setGlassReady(true), []);
  const startDismissing = useCallback(() => setDismissingOverlay(true), []);
  // UIKit can skip glass on a moving host; remount the surface after entry so its blur installs.
  const toastEntering = (values: EntryAnimationsValues) => {
    "worklet";
    return {
      initialValues: {
        originY: toastEntryOriginY({
          isTop,
          targetOriginY: values.targetOriginY,
          targetHeight: values.targetHeight,
        }),
      },
      animations: { originY: withTiming(values.targetOriginY, ENTER_TIMING) },
      callback: (finished: boolean) => {
        if (finished) runOnJS(finishEntering)();
      },
    };
  };
  const { onDismiss } = props;
  const translationX = useSharedValue(0);
  const translationY = useSharedValue(0);
  const width = useSharedValue(0);
  const height = useSharedValue(0);
  const dismissing = useSharedValue(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated swipe translation animations on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(translationX);
      cancelAnimation(translationY);
    },
    [translationX, translationY],
  );
  const gestureMode = toastSwipeGestureMode({
    isTop,
    hasExpandedChildren: Boolean(props.children && props.expanded),
  });
  const fullCardVertical = gestureMode === "full-vertical-and-horizontal";
  const headerVertical = gestureMode === "header-vertical-card-horizontal";
  const gesture = usePanGesture({
    activeOffsetX: [-10, 10],
    activeOffsetY: fullCardVertical ? [-8, 10] : undefined,
    failOffsetY: fullCardVertical ? undefined : [-12, 12],
    onUpdate: (event) => {
      if (dismissing.value) return;
      translationX.set(event.translationX);
      if (fullCardVertical) {
        translationY.set(dampDownwardDrag(event.translationY));
      }
    },
    onDeactivate: (event) => {
      if (dismissing.value) return;
      const decision = resolveToastSwipeRelease({
        isTop: fullCardVertical,
        canceled: event.canceled,
        translationX: event.translationX,
        translationY: event.translationY,
        velocityX: event.velocityX,
        velocityY: event.velocityY,
        width: width.value,
        height: height.value,
        topInset,
      });
      if (decision.kind === "dismiss-up") {
        dismissing.set(true);
        runOnJS(startDismissing)();
        translationY.set(
          withTiming(decision.targetY, SWIPE_TIMING, (finished) => {
            if (finished) runOnJS(onDismiss)();
          }),
        );
      } else if (decision.kind === "dismiss-horizontal") {
        dismissing.set(true);
        runOnJS(startDismissing)();
        translationX.set(
          withTiming(decision.targetX, SWIPE_TIMING, (finished) => {
            if (finished) runOnJS(onDismiss)();
          }),
        );
      } else {
        translationX.set(withTiming(0, SWIPE_TIMING));
        if (fullCardVertical) {
          translationY.set(withTiming(0, SWIPE_TIMING));
        }
      }
    },
  });
  const headerVerticalGesture = usePanGesture({
    enabled: headerVertical,
    activeOffsetY: [-8, 10],
    failOffsetX: [-12, 12],
    onUpdate: (event) => {
      if (dismissing.value) return;
      translationY.set(dampDownwardDrag(event.translationY));
    },
    onDeactivate: (event) => {
      if (dismissing.value) return;
      const decision = resolveToastSwipeRelease({
        isTop: true,
        canceled: event.canceled,
        translationX: 0,
        translationY: event.translationY,
        velocityX: 0,
        velocityY: event.velocityY,
        width: width.value,
        height: height.value,
        topInset,
      });
      if (decision.kind === "dismiss-up") {
        dismissing.set(true);
        runOnJS(startDismissing)();
        translationY.set(
          withTiming(decision.targetY, SWIPE_TIMING, (finished) => {
            if (finished) runOnJS(onDismiss)();
          }),
        );
      } else {
        translationY.set(withTiming(0, SWIPE_TIMING));
      }
    },
  });
  const animatedStyle = useAnimatedStyle(() => ({
    transform: isTop
      ? [{ translateX: translationX.value }, { translateY: translationY.value }]
      : [{ translateX: translationX.value }],
  }));
  return (
    <Animated.View
      className={Platform.OS === "android" && !isTop ? "overflow-hidden" : undefined}
      pointerEvents={dismissingOverlay ? "none" : "box-none"}
      exiting={TOAST_EXITING}
      onAccessibilityEscape={onDismiss}
      onLayout={(event) => {
        width.set(event.nativeEvent.layout.width);
        height.set(event.nativeEvent.layout.height);
      }}
    >
      <GestureDetector gesture={gesture}>
        <Animated.View collapsable={false} entering={toastEntering} style={animatedStyle}>
          {Platform.OS === "android" ? (
            // Keep the dismiss target separate so TalkBack can also focus the action button.
            <View
              accessible
              accessibilityRole="alert"
              accessibilityLiveRegion="assertive"
              accessibilityLabel={props.message}
              accessibilityActions={[{ name: "dismiss", label: gt`Dismiss message` }]}
              onAccessibilityAction={({ nativeEvent }) => {
                if (nativeEvent.actionName === "dismiss") onDismiss();
              }}
              pointerEvents="none"
              style={StyleSheet.absoluteFill}
            />
          ) : null}
          <ToastContent
            {...props}
            glassReady={glassReady}
            headerGesture={headerVertical ? headerVerticalGesture : undefined}
          />
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}
