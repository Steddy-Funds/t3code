import type { CSSProperties, ElementType, ReactNode, Ref } from "react";
import { createContext, use, useEffect, useLayoutEffect, useRef, useState } from "react";

type AccessibilityState = {
  readonly busy?: boolean;
  readonly checked?: boolean | "mixed";
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly selected?: boolean;
};

type AccessibilityAction = {
  readonly name: string;
  readonly label?: string;
};

type LayoutRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type ScrollEventDetail = {
  readonly contentOffset: { readonly x: number; readonly y: number };
  readonly contentSize?: { readonly width: number; readonly height: number };
  readonly contentInset?: {
    readonly top?: number;
    readonly right?: number;
    readonly bottom?: number;
    readonly left?: number;
  };
  readonly layoutMeasurement: { readonly width: number; readonly height: number };
};

type HostProps = {
  readonly accessibilityActions?: ReadonlyArray<AccessibilityAction>;
  readonly accessibilityElementsHidden?: boolean;
  readonly accessibilityHint?: string;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityState?: AccessibilityState;
  readonly children?: ReactNode | ((state: { readonly pressed: boolean }) => ReactNode);
  readonly disabled?: boolean;
  readonly onAccessibilityAction?: (event: {
    readonly nativeEvent: { readonly actionName: string };
  }) => void;
  readonly onContentSizeChange?: (width: number, height: number) => void;
  readonly onLayout?: (event: { readonly nativeEvent: { readonly layout: LayoutRect } }) => void;
  readonly onLongPress?: () => void;
  readonly onMomentumScrollEnd?: (event: { readonly nativeEvent: ScrollEventDetail }) => void;
  readonly onPress?: (event?: {
    readonly nativeEvent: { readonly locationX: number; readonly locationY: number };
  }) => void;
  readonly onPressIn?: () => void;
  readonly onScroll?: (event: { readonly nativeEvent: ScrollEventDetail }) => void;
  readonly onScrollBeginDrag?: () => void;
  readonly onScrollEndDrag?: (event: { readonly nativeEvent: ScrollEventDetail }) => void;
  readonly ref?: Ref<HTMLElement>;
  readonly selectable?: boolean;
  readonly testID?: string;
};

const hostAttributes = (props: HostProps) => ({
  ref: props.ref as Ref<HTMLDivElement>,
  role: props.accessibilityRole,
  "aria-busy": props.accessibilityState?.busy,
  "aria-checked": props.accessibilityState?.checked,
  "aria-description": props.accessibilityHint,
  "aria-disabled": props.disabled || props.accessibilityState?.disabled || undefined,
  "aria-expanded": props.accessibilityState?.expanded,
  "aria-hidden": props.accessibilityElementsHidden,
  "aria-label": props.accessibilityLabel,
  "aria-selected": props.accessibilityState?.selected,
  "data-accessibility-actions": props.accessibilityActions
    ? props.accessibilityActions.map((action) => `${action.name}:${action.label ?? ""}`).join("|")
    : undefined,
  "data-long-pressable": props.onLongPress ? "true" : undefined,
  "data-selectable": props.selectable ? "true" : undefined,
  "data-testid": props.testID,
});

const content = ({ children }: HostProps) =>
  typeof children === "function" ? children({ pressed: false }) : children;

function attachHostRef(
  element: HTMLDivElement | null,
  ref: Ref<HTMLElement> | undefined,
  onLayout: HostProps["onLayout"],
  asScrollView: boolean,
  scrollCallbacks?: {
    readonly onMomentumScrollEnd?: HostProps["onMomentumScrollEnd"];
    readonly onScroll?: HostProps["onScroll"];
    readonly onScrollBeginDrag?: HostProps["onScrollBeginDrag"];
    readonly onScrollEndDrag?: HostProps["onScrollEndDrag"];
    readonly onContentSizeChange?: HostProps["onContentSizeChange"];
  },
) {
  const cleanups: Array<() => void> = [];
  if (element !== null) {
    (
      element as HTMLDivElement & {
        measureLayout?: (
          relativeToNativeNode: HTMLElement,
          onSuccess: (x: number, y: number, width: number, height: number) => void,
          onFail?: () => void,
        ) => void;
      }
    ).measureLayout = (host, onSuccess) => {
      const ownRect = element.getBoundingClientRect();
      const hostRect = host.getBoundingClientRect();
      const hasSyntheticY =
        element.dataset.layoutY !== undefined || host.dataset.layoutY !== undefined;
      const y = hasSyntheticY
        ? Number(element.dataset.layoutY ?? 0) - Number(host.dataset.layoutY ?? 0)
        : ownRect.top - hostRect.top;
      onSuccess(ownRect.left - hostRect.left, y, ownRect.width, ownRect.height);
    };
    if (asScrollView) {
      const scrollTo = (
        first?:
          | number
          | (ScrollToOptions & {
              readonly x?: number | undefined;
              readonly y?: number | undefined;
            }),
        second?: number,
      ) => {
        if (typeof first === "number") {
          element.dataset.scrollX = String(first);
          if (second !== undefined) element.dataset.scrollY = String(second);
          return;
        }
        const x = first?.x ?? first?.left;
        const y = first?.y ?? first?.top;
        if (x !== undefined) element.dataset.scrollX = String(x);
        if (y !== undefined) element.dataset.scrollY = String(y);
      };
      element.scrollTo = scrollTo as HTMLDivElement["scrollTo"];
      (element as HTMLDivElement & { scrollToEnd?: () => void }).scrollToEnd = () => {
        element.dataset.scrolledToEnd = "true";
        element.dataset.scrollToEndCount = String(
          Number(element.dataset.scrollToEndCount ?? "0") + 1,
        );
      };
      const bindScrollDetail = (
        eventName: string,
        callback: ((event: { readonly nativeEvent: ScrollEventDetail }) => void) | undefined,
      ) => {
        if (callback === undefined) return;
        const handler = (event: Event) => {
          const detail = (event as CustomEvent<ScrollEventDetail>).detail;
          if (detail !== undefined) callback({ nativeEvent: detail });
        };
        element.addEventListener(eventName, handler);
        cleanups.push(() => element.removeEventListener(eventName, handler));
      };
      bindScrollDetail("t3-momentum-scroll-end", scrollCallbacks?.onMomentumScrollEnd);
      bindScrollDetail("t3-scroll", scrollCallbacks?.onScroll);
      bindScrollDetail("t3-scroll-end-drag", scrollCallbacks?.onScrollEndDrag);
      if (scrollCallbacks?.onScrollBeginDrag !== undefined) {
        const handler = () => scrollCallbacks.onScrollBeginDrag?.();
        element.addEventListener("t3-scroll-begin-drag", handler);
        cleanups.push(() => element.removeEventListener("t3-scroll-begin-drag", handler));
      }
      if (scrollCallbacks?.onContentSizeChange !== undefined) {
        const handler = (event: Event) => {
          const detail = (event as CustomEvent<{ readonly width: number; readonly height: number }>)
            .detail;
          if (detail !== undefined) {
            scrollCallbacks.onContentSizeChange?.(detail.width, detail.height);
          }
        };
        element.addEventListener("t3-content-size-change", handler);
        cleanups.push(() => element.removeEventListener("t3-content-size-change", handler));
      }
    }
    if (onLayout !== undefined) {
      const handler = (event: Event) => {
        const detail = (event as CustomEvent<LayoutRect>).detail;
        if (detail !== undefined) onLayout({ nativeEvent: { layout: detail } });
      };
      element.addEventListener("t3-layout", handler);
      cleanups.push(() => element.removeEventListener("t3-layout", handler));
    }
  }
  if (typeof ref === "function") {
    const cleanup = ref(element);
    if (typeof cleanup === "function") cleanups.push(cleanup);
  } else if (ref !== undefined && ref !== null) {
    (ref as { current: HTMLElement | null }).current = element;
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function View(props: HostProps) {
  const { ref, onLayout, ...rest } = props;
  return (
    <div
      {...hostAttributes(rest)}
      ref={(element) => attachHostRef(element, ref, onLayout, false)}
      data-has-layout={onLayout ? "" : undefined}
    >
      {content(props)}
    </div>
  );
}

export function ScrollView(
  props: HostProps & {
    readonly keyboardShouldPersistTaps?: "always" | "never" | "handled" | boolean;
    readonly refreshControl?: ReactNode;
  },
) {
  const {
    keyboardShouldPersistTaps,
    ref,
    onLayout,
    onMomentumScrollEnd,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onContentSizeChange,
    refreshControl,
    ...rest
  } = props;
  return (
    <div
      {...hostAttributes(rest)}
      ref={(element) =>
        attachHostRef(element, ref, onLayout, true, {
          onMomentumScrollEnd,
          onScroll,
          onScrollBeginDrag,
          onScrollEndDrag,
          onContentSizeChange,
        })
      }
      data-scroll-view=""
      data-keyboard-persist-taps={
        keyboardShouldPersistTaps === undefined ? undefined : String(keyboardShouldPersistTaps)
      }
      data-has-layout={onLayout ? "" : undefined}
    >
      {refreshControl}
      {content(props)}
    </div>
  );
}

export function KeyboardAvoidingView(
  props: HostProps & { readonly behavior?: "height" | "position" | "padding" },
) {
  const { behavior, ref, onLayout, ...rest } = props;
  return (
    <div
      {...hostAttributes(rest)}
      ref={(element) => attachHostRef(element, ref, onLayout, false)}
      data-has-layout={onLayout ? "" : undefined}
      data-keyboard-avoiding={behavior ?? "none"}
    >
      {content(props)}
    </div>
  );
}

export function RefreshControl(props: {
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
}) {
  return (
    <button
      type="button"
      aria-hidden="true"
      data-refresh-control=""
      data-refreshing={props.refreshing ? "true" : "false"}
      onClick={() => props.onRefresh?.()}
    />
  );
}

type StandInMenuAction = {
  readonly id?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly attributes?: { readonly disabled?: boolean };
  readonly subactions?: ReadonlyArray<StandInMenuAction>;
};

function renderStandInMenuActions(
  actions: ReadonlyArray<StandInMenuAction> | undefined,
  onPressAction:
    | ((event: { readonly nativeEvent: { readonly event: string } }) => void)
    | undefined,
  parentDisabled = false,
): ReactNode {
  return actions?.map((action, index) => {
    const disabled = parentDisabled || action.attributes?.disabled === true;
    const key = action.id ?? `${index}`;
    return (
      <span key={key} aria-hidden="true">
        <button
          type="button"
          aria-hidden="true"
          data-menu-action={action.id ?? ""}
          data-menu-action-title={action.title}
          data-menu-action-subtitle={action.subtitle}
          disabled={disabled}
          onClick={
            disabled || action.id === undefined
              ? undefined
              : () => onPressAction?.({ nativeEvent: { event: action.id! } })
          }
        />
        {action.subactions
          ? renderStandInMenuActions(action.subactions, onPressAction, disabled)
          : null}
      </span>
    );
  });
}

export function MenuView(
  props: HostProps & {
    readonly title?: string;
    readonly actions?: ReadonlyArray<StandInMenuAction>;
    readonly onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
  },
) {
  const { ref, onLayout, title, actions, onPressAction, ...rest } = props;
  return (
    <div
      {...hostAttributes(rest)}
      ref={(element) => attachHostRef(element, ref, onLayout, false)}
      data-menu-title={title}
    >
      {content(props)}
      {renderStandInMenuActions(actions, onPressAction)}
    </div>
  );
}

export function Text(props: HostProps) {
  const { disabled, onLongPress, onPress, onPressIn, ...rest } = props;
  const interactive = !disabled && (onPress !== undefined || onLongPress !== undefined);
  return (
    <span
      {...hostAttributes({ ...rest, disabled, onLongPress })}
      onMouseDown={interactive && onPressIn ? () => onPressIn() : undefined}
      onClick={
        disabled || !onPress
          ? undefined
          : (event) => {
              event.stopPropagation();
              onPress({ nativeEvent: { locationX: event.clientX, locationY: event.clientY } });
            }
      }
      onContextMenu={
        !interactive
          ? undefined
          : (event) => {
              event.preventDefault();
              event.stopPropagation();
              onLongPress?.();
            }
      }
    >
      {content(props)}
    </span>
  );
}

export function Pressable(props: HostProps) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const { disabled, onAccessibilityAction, onLayout, onLongPress, onPress, ref, ...rest } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches synthetic VoiceOver/TalkBack accessibility actions in jsdom screen tests
  useEffect(() => {
    const element = elementRef.current;
    if (!element || !onAccessibilityAction) return;
    const handleAction = (event: Event) => {
      if (disabled) return;
      const detail = (event as CustomEvent<{ readonly actionName?: string }>).detail;
      if (typeof detail?.actionName === "string") {
        onAccessibilityAction({ nativeEvent: { actionName: detail.actionName } });
      }
    };
    element.addEventListener("t3-accessibility-action", handleAction);
    return () => element.removeEventListener("t3-accessibility-action", handleAction);
  }, [disabled, onAccessibilityAction]);

  return (
    <div
      {...hostAttributes({ ...rest, disabled, onLongPress })}
      ref={(node) => {
        elementRef.current = node;
        return attachHostRef(node, ref, onLayout, false);
      }}
      data-has-layout={onLayout ? "" : undefined}
      onClick={
        disabled
          ? undefined
          : (event) =>
              onPress?.({
                nativeEvent: { locationX: event.clientX, locationY: event.clientY },
              })
      }
      onContextMenu={
        disabled || !onLongPress
          ? undefined
          : (event) => {
              event.preventDefault();
              onLongPress();
            }
      }
    >
      {content(props)}
    </div>
  );
}

export function TextInput(props: {
  readonly ref?: Ref<HTMLInputElement>;
  readonly accessibilityLabel?: string;
  readonly editable?: boolean;
  readonly maxLength?: number;
  readonly onBlur?: () => void;
  readonly onChangeText?: (text: string) => void;
  readonly onFocus?: () => void;
  readonly onSelectionChange?: (event: {
    readonly nativeEvent: { readonly selection: { readonly start: number; readonly end: number } };
  }) => void;
  readonly placeholder?: string;
  readonly value?: string;
}) {
  return (
    <input
      ref={(element) => {
        if (element !== null) {
          const textInput = element as HTMLInputElement & {
            setSelection?: (start: number, end: number) => void;
            t3ChangeText?: (text: string) => void;
            t3Select?: (start: number, end: number) => void;
          };
          textInput.setSelection = (start: number, end: number) => {
            element.dataset.selectionStart = String(start);
            element.dataset.selectionEnd = String(end);
            element.setSelectionRange(start, end);
          };
          textInput.t3ChangeText = (text: string) => {
            props.onChangeText?.(text);
          };
          textInput.t3Select = (start: number, end: number) => {
            element.dataset.selectionStart = String(start);
            element.dataset.selectionEnd = String(end);
            props.onSelectionChange?.({ nativeEvent: { selection: { start, end } } });
          };
        }
        if (typeof props.ref === "function") return props.ref(element);
        if (props.ref !== undefined && props.ref !== null) {
          (props.ref as { current: HTMLInputElement | null }).current = element;
        }
      }}
      aria-label={props.accessibilityLabel}
      data-value={props.value ?? ""}
      disabled={props.editable === false}
      maxLength={props.maxLength}
      placeholder={props.placeholder}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
    />
  );
}

export function WebView(props: {
  readonly ref?: Ref<{ readonly injectJavaScript: (script: string) => void }>;
  readonly accessibilityLabel?: string;
  readonly source?: { readonly html?: string; readonly uri?: string };
  readonly allowFileAccess?: boolean;
  readonly allowsLinkPreview?: boolean;
  readonly setSupportMultipleWindows?: boolean;
  readonly nestedScrollEnabled?: boolean;
  readonly onShouldStartLoadWithRequest?: (request: { readonly url: string }) => boolean;
  readonly onMessage?: (event: { readonly nativeEvent: { readonly data: string } }) => void;
  readonly onLoadEnd?: () => void;
  readonly onError?: () => void;
  readonly onHttpError?: () => void;
  readonly onContentProcessDidTerminate?: () => void;
  readonly onRenderProcessGone?: () => void;
}) {
  const injectedRef = useRef<Array<string>>([]);
  const {
    ref,
    onShouldStartLoadWithRequest,
    onMessage,
    onLoadEnd,
    onError,
    onHttpError,
    onContentProcessDidTerminate,
    onRenderProcessGone,
  } = props;
  return (
    <div
      data-webview=""
      aria-label={props.accessibilityLabel}
      data-html={props.source?.html}
      data-uri={props.source?.uri}
      data-allow-file-access={
        props.allowFileAccess === undefined ? undefined : String(props.allowFileAccess)
      }
      data-allows-link-preview={
        props.allowsLinkPreview === undefined ? undefined : String(props.allowsLinkPreview)
      }
      data-support-multiple-windows={
        props.setSupportMultipleWindows === undefined
          ? undefined
          : String(props.setSupportMultipleWindows)
      }
      data-nested-scroll-enabled={
        props.nestedScrollEnabled === undefined ? undefined : String(props.nestedScrollEnabled)
      }
      ref={(element) => {
        const cleanups: Array<() => void> = [];
        if (element !== null) {
          const injected = injectedRef.current;
          const handle = {
            injectJavaScript: (script: string) => {
              injected.push(script);
              element.dataset.injectedCount = String(injected.length);
              element.dataset.lastInjectedScript = script;
            },
          };
          (
            element as HTMLDivElement & {
              t3InjectedScripts?: ReadonlyArray<string>;
              t3ShouldStartLoad?: (url: string) => boolean;
            }
          ).t3InjectedScripts = injected;
          (
            element as HTMLDivElement & {
              t3ShouldStartLoad?: (url: string) => boolean;
            }
          ).t3ShouldStartLoad = (url: string) =>
            onShouldStartLoadWithRequest ? onShouldStartLoadWithRequest({ url }) : true;
          if (onMessage !== undefined) {
            const handler = (event: Event) => {
              const detail = (event as CustomEvent<{ readonly data?: string }>).detail;
              if (typeof detail?.data === "string") {
                onMessage({ nativeEvent: { data: detail.data } });
              }
            };
            element.addEventListener("t3-webview-message", handler);
            cleanups.push(() => element.removeEventListener("t3-webview-message", handler));
          }
          const errorHandlers: ReadonlyArray<readonly [string, (() => void) | undefined]> = [
            ["t3-webview-load-end", onLoadEnd],
            ["t3-webview-error", onError],
            ["t3-webview-http-error", onHttpError],
            ["t3-webview-process-terminated", onContentProcessDidTerminate],
            ["t3-webview-render-process-gone", onRenderProcessGone],
          ];
          for (const [eventName, callback] of errorHandlers) {
            if (callback === undefined) continue;
            const handler = () => callback();
            element.addEventListener(eventName, handler);
            cleanups.push(() => element.removeEventListener(eventName, handler));
          }
          if (typeof ref === "function") {
            const cleanup = ref(handle);
            if (typeof cleanup === "function") cleanups.push(cleanup);
          } else if (ref !== undefined && ref !== null) {
            (ref as { current: typeof handle | null }).current = handle;
          }
        } else if (typeof ref === "function") {
          ref(null);
        } else if (ref !== undefined && ref !== null) {
          (ref as { current: unknown }).current = null;
        }
        return () => {
          for (const cleanup of cleanups) cleanup();
        };
      }}
    />
  );
}

export function Image(props: {
  readonly source?: { readonly uri?: string } | string;
  readonly onLoad?: (event: {
    readonly source: { readonly width: number; readonly height: number };
  }) => void;
  readonly onError?: () => void;
}) {
  const uri = typeof props.source === "string" ? props.source : props.source?.uri;
  return (
    <img
      data-image=""
      alt=""
      src={uri}
      ref={(element) => {
        if (element === null) return;
        const cleanups: Array<() => void> = [];
        if (props.onLoad !== undefined) {
          const onLoad = props.onLoad;
          const handler = (event: Event) => {
            const detail = (
              event as CustomEvent<{ readonly width: number; readonly height: number }>
            ).detail;
            if (detail !== undefined) onLoad({ source: detail });
          };
          element.addEventListener("t3-image-load", handler);
          cleanups.push(() => element.removeEventListener("t3-image-load", handler));
        }
        if (props.onError !== undefined) {
          const onError = props.onError;
          const handler = () => onError();
          element.addEventListener("t3-image-error", handler);
          cleanups.push(() => element.removeEventListener("t3-image-error", handler));
        }
        return () => {
          for (const cleanup of cleanups) cleanup();
        };
      }}
    />
  );
}

export function FormSheet(props: {
  readonly isOpen?: boolean;
  readonly preventNativeDismiss?: boolean;
  readonly onDismiss?: () => void;
  readonly onNativeDismiss?: () => void;
  readonly children?: ReactNode;
}) {
  const { isOpen = true, preventNativeDismiss, onDismiss, onNativeDismiss, children } = props;
  const wasOpenRef = useRef(isOpen);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mimics native FormSheet onDismiss callback when Sheet toggles isOpen to false
  useEffect(() => {
    if (wasOpenRef.current && !isOpen) {
      onDismiss?.();
      onNativeDismiss?.();
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, onDismiss, onNativeDismiss]);

  if (!isOpen) return null;
  return (
    <div data-form-sheet="" data-dismiss-disabled={preventNativeDismiss ? "true" : undefined}>
      {children}
    </div>
  );
}

export function Modal(props: {
  readonly visible?: boolean;
  readonly children?: ReactNode;
  readonly onRequestClose?: () => void;
}) {
  if (props.visible === false) return null;
  return (
    <div
      data-modal=""
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onRequestClose?.();
      }}
    >
      {props.children}
    </div>
  );
}

export function ScreenStackHeaderConfig(props: {
  readonly title?: string;
  readonly subtitle?: string;
  readonly headerRightBarButtonItems?: ReadonlyArray<{
    readonly identifier?: string;
    readonly accessibilityLabel?: string;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
  }>;
}) {
  return (
    <div data-sheet-header="">
      {props.title ? <span role="heading">{props.title}</span> : null}
      {props.subtitle ? <span>{props.subtitle}</span> : null}
      {props.headerRightBarButtonItems?.map((item, index) => (
        <Pressable
          key={item.identifier ?? index}
          accessibilityRole="button"
          accessibilityLabel={item.accessibilityLabel}
          disabled={item.disabled}
          onPress={item.onPress}
        />
      ))}
    </div>
  );
}

interface MarkdownSegment {
  readonly kind: "text" | "link" | "image";
  readonly start: number;
  readonly text: string;
  readonly href?: string;
}

function parseStandInMarkdown(markdown: string): {
  readonly segments: ReadonlyArray<MarkdownSegment>;
  readonly plainText: string;
} {
  const segments: MarkdownSegment[] = [];
  const plainParts: string[] = [];
  const tokenPattern = /(!)?\[([^[\]\n]*)\]\(([^)\n]+)\)/g;
  const stripInline = (raw: string) =>
    raw.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
  let lastIndex = 0;
  for (const match of markdown.matchAll(tokenPattern)) {
    const start = match.index;
    if (start > lastIndex) {
      const text = stripInline(markdown.slice(lastIndex, start));
      segments.push({ kind: "text", start: lastIndex, text });
      plainParts.push(text);
    }
    const isImage = match[1] === "!";
    const label = stripInline(match[2] ?? "").replace(/\\([[\]\\])/g, "$1");
    const href = match[3] ?? "";
    if (isImage) {
      segments.push({ kind: "image", start, text: label, href });
    } else {
      segments.push({ kind: "link", start, text: label, href });
      plainParts.push(label);
    }
    lastIndex = start + match[0].length;
  }
  if (lastIndex < markdown.length) {
    const text = stripInline(markdown.slice(lastIndex));
    segments.push({ kind: "text", start: lastIndex, text });
    plainParts.push(text);
  }
  return { segments, plainText: plainParts.join("") };
}

export function EnrichedMarkdownText(props: {
  readonly markdown: string;
  readonly selectable?: boolean | undefined;
  readonly onLinkPress?: (event: { readonly url: string }) => void;
  readonly onLinkLongPress?: (event: { readonly url: string }) => void;
  readonly renderers?: {
    readonly image?: (block: {
      readonly id: string;
      readonly url: string;
      readonly altText: string;
      readonly title: string | null;
    }) => ReactNode;
  };
  readonly contextMenuItems?: ReadonlyArray<{
    readonly text: string;
    readonly icon?: string;
    readonly onPress: (event: {
      readonly text: string;
      readonly selection: { readonly start: number; readonly end: number };
    }) => void;
  }>;
  readonly highlights?: ReadonlyArray<{
    readonly start: number;
    readonly end: number;
    readonly color: string;
  }>;
  readonly onRenderedTextChange?: (event: {
    readonly text: string;
    readonly blocks: ReadonlyArray<{
      readonly type: "text";
      readonly start: number;
      readonly end: number;
    }>;
  }) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { segments, plainText } = parseStandInMarkdown(props.markdown);
  const { onRenderedTextChange } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies listeners of rendered plain text just as native EnrichedMarkdownText does after layout
  useLayoutEffect(() => {
    onRenderedTextChange?.({
      text: plainText,
      blocks: [{ type: "text", start: 0, end: plainText.length }],
    });
  }, [onRenderedTextChange, plainText]);

  return (
    <div
      ref={containerRef}
      data-enriched-markdown=""
      data-selectable={props.selectable ? "true" : undefined}
      data-highlights={props.highlights ? JSON.stringify(props.highlights) : undefined}
    >
      <span>
        {segments.map((segment) => {
          if (segment.kind === "image" && segment.href) {
            const custom = props.renderers?.image?.({
              id: `img-${segment.start}`,
              url: segment.href,
              altText: segment.text,
              title: null,
            });
            return (
              <span key={`image-${segment.start}`}>
                {custom ?? <img alt={segment.text} src={segment.href} />}
              </span>
            );
          }
          if (segment.kind === "link" && segment.href) {
            return (
              <a
                key={`link-${segment.start}`}
                href={segment.href}
                onClick={(event) => {
                  event.preventDefault();
                  props.onLinkPress?.({ url: segment.href! });
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  props.onLinkLongPress?.({ url: segment.href! });
                }}
              >
                {segment.text}
              </a>
            );
          }
          return <span key={`text-${segment.start}`}>{segment.text}</span>;
        })}
      </span>
      {props.contextMenuItems?.map((item) => (
        <button
          key={item.text}
          type="button"
          data-selection-menu-item={item.text}
          onClick={() => {
            const host = containerRef.current;
            const selectedText = host?.dataset.selectedText ?? plainText;
            const parsedStart = Number(host?.dataset.selectedStart);
            const parsedEnd = Number(host?.dataset.selectedEnd);
            const start = Number.isFinite(parsedStart) ? parsedStart : 0;
            const end = Number.isFinite(parsedEnd) ? parsedEnd : selectedText.length;
            item.onPress({ text: selectedText, selection: { start, end } });
          }}
        >
          {item.text}
        </button>
      ))}
    </div>
  );
}

const Nothing = () => null;
const Children = ({ children }: { readonly children?: ReactNode }) => children;

export {
  View as BlurView,
  View as CameraView,
  View as GlassContainer,
  View as GlassView,
  View as Host,
  View as HStack,
  View as KeyboardStickyView,
  View as Picker,
  View as RNHostView,
  View as SafeAreaView,
  View as Screen,
  View as ScreenStack,
  View as ScrollViewMarker,
  View as Split,
  View as Stack,
  View as VStack,
  Children as FullWindowOverlay,
  Children as GestureDetector,
  Children as NavigationContainer,
  Children as NavigationIndependentTree,
  Children as SafeAreaProvider,
  Children as ScopedTheme,
  Children as ScopedVariables,
  Nothing as Defs,
  Nothing as LinearGradient,
  Nothing as Path,
  Nothing as Rect,
  Nothing as SearchBar,
  Nothing as Spacer,
  Nothing as Stop,
  Nothing as Svg,
  Nothing as SvgAst,
  Nothing as SvgXml,
  Nothing as Switch,
};

export function ActivityIndicator(props: HostProps & { readonly animating?: boolean }) {
  if (props.animating === false) return null;
  return <div data-activity-indicator="" {...hostAttributes(props)} />;
}

export function SymbolView(props: {
  readonly name?: string | { readonly ios?: string; readonly android?: string };
}) {
  const symbol =
    typeof props.name === "string" ? props.name : (props.name?.ios ?? props.name?.android ?? "");
  return <span data-symbol={symbol} aria-hidden="true" />;
}

export function Button(props: {
  readonly label?: string;
  readonly onPress?: () => void;
  readonly target?: string;
  readonly role?: string;
  readonly systemImage?: string;
  readonly modifiers?: unknown;
}) {
  return <Pressable accessibilityLabel={props.label} onPress={props.onPress} />;
}

export const Popover = Object.assign(View, { Trigger: View, Content: View });

export function DatePicker(props: {
  readonly title: string;
  readonly selection: Date;
  readonly onDateChange: (date: Date) => void;
}) {
  return (
    <input
      aria-label={props.title}
      defaultValue={props.selection.toISOString()}
      onInput={(event) => props.onDateChange(new Date(event.currentTarget.value))}
    />
  );
}

export function AnimatedLegendList<Item>(props: {
  readonly data: ReadonlyArray<Item>;
  readonly keyExtractor: (item: Item) => string;
  readonly renderItem: (row: { readonly item: Item }) => ReactNode;
}) {
  return props.data.map((item) => (
    <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
  ));
}

const subscription = { remove: () => undefined };
const listen = () => subscription;
const noop = () => undefined;
const identity = <Value,>(value: Value) => value;

export const Platform = {
  OS: "ios",
  Version: "26.0",
  constants: {},
  isPad: false,
  select: <Value,>(choices: { readonly ios?: Value; readonly default?: Value }) =>
    choices.ios ?? choices.default,
};
export const StyleSheet = {
  absoluteFill: {},
  absoluteFillObject: {},
  create: identity,
  flatten: (style: unknown) => Object.assign({}, ...[style].flat(9).filter(Boolean)),
  hairlineWidth: 1,
};
export const AccessibilityInfo = {
  addEventListener: listen,
  announceForAccessibility: noop,
  isReduceMotionEnabled: async () => false,
};
export const Alert = { alert: noop, prompt: noop };
export const AppState = { currentState: "active", addEventListener: listen };
export const Appearance = { getColorScheme: () => "light", addChangeListener: listen };
export const BackHandler = { addEventListener: listen };
export const Dimensions = { get: () => windowDimensions(), addEventListener: listen };
export const I18nManager = { isRTL: false };
export const Keyboard = { addListener: listen, dismiss: noop, isVisible: () => false };
export const KeyboardController = { dismiss: noop };
export const Linking = {
  addEventListener: listen,
  openSettings: async () => undefined,
  openURL: async () => undefined,
};
export const NitroModules = {
  hasHybridObject: () => false,
  createHybridObject: () => undefined,
};
export const PixelRatio = {
  get: () => 1,
  getFontScale: () => 1,
  getPixelSizeForLayoutSize: identity,
  roundToNearestPixel: identity,
};
export const Share = { share: async () => ({ action: "sharedAction" }) };
export const isAvailableAsync = async () => true;
export const shareAsync = async (_url: string, _options?: unknown) => undefined;

function NativeSourceRun(props: { readonly text?: string; readonly children?: ReactNode }) {
  return <span>{props.text ?? props.children}</span>;
}

export const codegenNativeComponent = () => NativeSourceRun;
export const parse = () => null;
export const inlineStyles = identity;

const gestureBuilder: Record<string, (...args: ReadonlyArray<unknown>) => unknown> = {};
const gestureProxy: unknown = new Proxy(gestureBuilder, {
  get: () => () => gestureProxy,
});
export const Gesture = gestureProxy;
export const Uniwind = { currentTheme: "light", setTheme: noop, updateCSSVariables: noop };
const colorScheme = () => "light";
const windowDimensions = () => ({ width: 402, height: 874, scale: 3, fontScale: 1 });
const safeAreaInsets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });
export const SafeAreaInsetsContext = createContext(null);
const keyboardState = <Value,>(
  select: (keyboard: { readonly height: number; readonly isVisible: boolean }) => Value,
) => select({ height: 0, isVisible: false });
export const withUniwind = identity;
const resolveClassNames = (): CSSProperties => ({});

const timing = {
  duration: () => timing,
  delay: () => timing,
  easing: () => timing,
  reduceMotion: () => timing,
};
export const FadeIn = timing;
export const FadeOut = timing;
export const LinearTransition = timing;
export const Easing = {
  bezier: () => identity,
  cubic: identity,
  ease: identity,
  in: identity,
  inOut: identity,
  linear: identity,
  out: identity,
  quad: identity,
};
export const ReduceMotion = { System: "system", Never: "never", Always: "always" };
export const Extrapolation = { CLAMP: "clamp" };
export const PointerType = { TOUCH: 0 };
export const cancelAnimation = noop;
export const cubicBezier = () => identity;
export const runOnJS = identity;
const animatedStyle = () => ({});
const reducedMotion = () => false;
export const withTiming = <Value,>(
  value: Value,
  _timing: unknown,
  settled?: (finished: boolean) => void,
) => {
  settled?.(true);
  return value;
};
const sharedValue = <Value,>(initial: Value) => {
  let current = initial;
  return {
    get value() {
      return current;
    },
    set value(next: Value) {
      current = next;
    },
    get: () => current,
    set: (next: Value) => {
      current = next;
    },
  };
};
export const makeMutable = sharedValue;
export function useDerivedValue<Value>(derive: () => Value) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reanimated runs the derivation outside render, on its UI thread.
  useLayoutEffect(() => void derive());
  return sharedValue(undefined);
}
export const Animated = {
  View,
  Text,
  ScrollView: View,
  createAnimatedComponent: (component: ElementType) => component,
};

export const NavigationContext = createContext<unknown>(undefined);
export const NavigationRouteContext = createContext(undefined);
export const HeaderHeightContext = createContext(0);
export const DefaultTheme = { colors: {}, fonts: {} };
export const DarkTheme = DefaultTheme;
const isFocused = () => true;
function focusEffect(callback: () => void | (() => void)) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors React Navigation's focus lifecycle in screen tests.
  useEffect(() => callback(), [callback]);
}
const route = () => ({ key: "route", name: "Route", params: undefined });
const navigationState = () => undefined;
const navigation = () => ({
  addListener: () => noop,
  canGoBack: () => true,
  isFocused: () => true,
  getParent: () => undefined,
  getState: () => ({ index: 0, routes: [] }),
  dispatch: noop,
  goBack: noop,
  navigate: noop,
  setOptions: noop,
  setParams: noop,
});
const useNavigationFromContext = () => use(NavigationContext) ?? navigation();
export const StackActions = {
  pop: (count = 1) => ({ type: "POP", payload: { count } }),
  push: (name: string, params?: unknown) => ({ type: "PUSH", payload: { name, params } }),
};
export const createNavigationContainerRef = () => ({
  current: null as unknown,
  isReady: () => false,
  getRootState: () => undefined,
  dispatch: noop,
  addListener: listen,
});
type HeaderItem = {
  readonly type: string;
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
};
type HeaderOptions = {
  readonly unstable_headerLeftItems?: () => ReadonlyArray<HeaderItem>;
  readonly unstable_headerRightItems?: () => ReadonlyArray<HeaderItem>;
};
function StackScreen(props: {
  readonly component?: ElementType;
  readonly children?: () => ReactNode;
}) {
  const [options, setOptions] = useState<HeaderOptions>({});
  const [screenNavigation] = useState(() => ({
    ...navigation(),
    setOptions: (next: HeaderOptions) => setOptions((current) => ({ ...current, ...next })),
  }));
  const { component: Component } = props;
  const buttons = [
    ...(options.unstable_headerLeftItems?.() ?? []),
    ...(options.unstable_headerRightItems?.() ?? []),
  ].filter((item) => item.type === "button");
  return (
    <NavigationContext value={screenNavigation}>
      {buttons.map((button) => (
        <Pressable key={button.accessibilityLabel} {...button} />
      ))}
      {Component === undefined ? props.children?.() : <Component />}
    </NavigationContext>
  );
}
export const createNativeStackNavigator = () => ({ Navigator: Children, Screen: StackScreen });

export const requireNativeModule = () => ({});
export const requireNativeView = () => Nothing;
export const requireOptionalNativeModule = () => null;
export const isGlassEffectAPIAvailable = () => false;
export const openDatabaseAsync = () => new Promise(noop);
export const DeviceType = { PHONE: 1, TABLET: 2 };
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;
export const getItemAsync = async () => null;
export const setItem = noop;
export const setItemAsync = async () => undefined;
export const activateKeepAwakeAsync = async () => undefined;
export const deactivateKeepAwake = async () => undefined;
export const fetch = globalThis.fetch;
let nextVoiceRecording = 1;
class StandInAudioRecorder {
  uri: string | null = null;
  private recording = false;
  async prepareToRecordAsync() {
    this.uri = `file:///sandbox/Cache/voice-${nextVoiceRecording++}.m4a`;
  }
  record() {
    this.recording = true;
  }
  async stop() {
    this.recording = false;
  }
  getStatus() {
    return { isRecording: this.recording, durationMillis: 0, metering: -40 };
  }
  addListener() {
    return subscription;
  }
  getAvailableInputs() {
    return [];
  }
  setInput() {}
  release() {
    this.recording = false;
  }
}
export const AudioModule = {
  AudioRecorder: StandInAudioRecorder,
  setAudioSessionOwner: noop,
};
export const RecordingPresets = {
  HIGH_QUALITY: {
    extension: ".m4a",
    sampleRate: 44_100,
    numberOfChannels: 1,
    bitRate: 128_000,
    ios: {},
    android: {},
  },
};
export const getRecordingPermissionsAsync = async () => ({ granted: true, canAskAgain: true });
export const requestRecordingPermissionsAsync = async () => ({ granted: true, canAskAgain: true });
export const getPermissionsAsync = async () => ({
  granted: false,
  canAskAgain: true,
  ios: { allowsSound: true },
});
export const requestPermissionsAsync = async () => ({
  granted: false,
  canAskAgain: true,
  ios: { allowsSound: true },
});
export const scheduleNotificationAsync = async () => "notification-id";
export const getPresentedNotificationsAsync = async () => [];
export const dismissNotificationAsync = async () => undefined;
export const setBadgeCountAsync = async () => true;
export const getDevicePushTokenAsync = async () => ({ type: "ios", data: "" });
export const addPushTokenListener = (_listener: unknown) => ({ remove: () => undefined });
export const setAudioModeAsync = async () => undefined;
export const setIsAudioActiveAsync = async () => undefined;
let clipboardString = "";
export const setStringAsync = async (value: string) => {
  clipboardString = value;
  return true;
};
export const getStringAsync = async () => clipboardString;
export const ImpactFeedbackStyle = {
  Light: "light",
  Medium: "medium",
  Heavy: "heavy",
} as const;
export const NotificationFeedbackType = {
  Success: "success",
  Warning: "warning",
  Error: "error",
} as const;
export const selectionAsync = async () => undefined;
export const impactAsync = async () => undefined;
export const notificationAsync = async () => undefined;
export const Camera = {
  getCameraPermissionsAsync: async () => ({ granted: false, canAskAgain: false }),
  requestCameraPermissionsAsync: async () => ({ granted: false, canAskAgain: false }),
};
export async function getDocumentAsync(_options?: unknown): Promise<
  | { readonly canceled: true; readonly assets: null }
  | {
      readonly canceled: false;
      readonly assets: ReadonlyArray<{
        readonly uri: string;
        readonly name: string;
        readonly mimeType?: string;
        readonly size?: number;
      }>;
    }
> {
  return { canceled: true, assets: null };
}
export async function launchImageLibraryAsync(_options?: unknown): Promise<
  | { readonly canceled: true; readonly assets: null }
  | {
      readonly canceled: false;
      readonly assets: ReadonlyArray<{
        readonly uri: string;
        readonly fileName?: string | null;
        readonly mimeType?: string | null;
        readonly fileSize?: number | null;
        readonly type?: "image" | "video";
      }>;
    }
> {
  return { canceled: true, assets: null };
}
const standInFiles = new Map<
  string,
  { readonly size: number; readonly type: string; readonly text?: string }
>();
export const Paths = {
  document: { uri: "file:///sandbox/Documents" },
  cache: { uri: "file:///sandbox/Cache" },
};
export const FileMode = { ReadOnly: "r", WriteOnly: "w" } as const;
export const UploadType = { BINARY_CONTENT: 0 } as const;
export class Directory {
  readonly uri: string;
  constructor(...parts: ReadonlyArray<string | { readonly uri: string }>) {
    this.uri = parts
      .map((part) => (typeof part === "string" ? part : part.uri).replace(/\/+$/, ""))
      .join("/");
  }
  create(_options?: unknown) {}
}
export class File {
  readonly uri: string;
  constructor(...parts: ReadonlyArray<string | { readonly uri: string }>) {
    this.uri = parts
      .map((part) => (typeof part === "string" ? part : part.uri).replace(/\/+$/, ""))
      .join("/");
  }
  get name(): string {
    return this.uri.split("/").pop() ?? "file";
  }
  get exists(): boolean {
    return standInFiles.has(this.uri);
  }
  get size(): number | null {
    return standInFiles.get(this.uri)?.size ?? 128;
  }
  get type(): string {
    return standInFiles.get(this.uri)?.type ?? "application/octet-stream";
  }
  create() {
    if (!standInFiles.has(this.uri)) {
      standInFiles.set(this.uri, { size: 128, type: "application/octet-stream" });
    }
  }
  delete() {
    standInFiles.delete(this.uri);
  }
  textSync(): string {
    return standInFiles.get(this.uri)?.text ?? "";
  }
  writeSync(content: string) {
    standInFiles.set(this.uri, { size: content.length, type: "text/plain", text: content });
  }
  static async downloadFileAsync(_url: string, destination: File): Promise<File> {
    destination.create();
    return destination;
  }
  async copy(destination: File) {
    const entry = standInFiles.get(this.uri) ?? { size: 128, type: "application/octet-stream" };
    standInFiles.set(destination.uri, entry);
  }
  async upload(
    _url: string,
    options?: {
      readonly onProgress?: (progress: {
        readonly bytesSent: number;
        readonly totalBytes: number;
      }) => void;
    },
  ): Promise<{ readonly status: number }> {
    options?.onProgress?.({ bytesSent: 128, totalBytes: 128 });
    return { status: 200 };
  }
}
let nextUuid = 1;
export const randomUUID = () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, "0")}`;
const auth = () => ({ isLoaded: true, isSignedIn: false });

const defaults: Readonly<Record<string, unknown>> = {
  "expo-constants": { expoConfig: { version: "0.0.0" } },
  "react-native-gesture-handler/ReanimatedSwipeable": Children,
  "react-native-reanimated": Animated,
};
export const nativeDefault = (source: string) => defaults[source] ?? Nothing;

let nextLiveActivityId = 1;

export type StandInDismissalPolicy = "default" | "immediate" | { readonly after: Date };

export function after(date: Date): { after: Date } {
  return { after: date };
}

class StandInLiveActivity<T extends object = object> {
  private readonly id: string;
  private state: "active" | "ended" | "dismissed" = "active";
  props: T;
  url: string | undefined;
  staleDate: Date | undefined;
  dismissalPolicy: StandInDismissalPolicy | undefined;

  constructor(props: T, url?: string, staleDate?: Date) {
    this.id = `live-activity-${nextLiveActivityId++}`;
    this.props = props;
    this.url = url;
    this.staleDate = staleDate;
  }

  getId(): string {
    return this.id;
  }

  isActive(): boolean {
    return this.state === "active";
  }

  isEnded(): boolean {
    return this.state === "ended";
  }

  dismiss(): void {
    this.state = "dismissed";
  }

  async update(props: T, staleDate?: Date): Promise<void> {
    this.props = props;
    this.staleDate = staleDate;
  }

  async end(
    dismissalPolicy?: StandInDismissalPolicy,
    props?: T,
    _contentDate?: Date,
  ): Promise<void> {
    if (props !== undefined) {
      this.props = props;
    }
    this.dismissalPolicy = dismissalPolicy;
    this.state = dismissalPolicy === "immediate" ? "dismissed" : "ended";
  }

  async getPushToken(): Promise<string | null> {
    return null;
  }

  addPushTokenListener(_listener: unknown) {
    return subscription;
  }
}

class StandInLiveActivityFactory<T extends object = object> {
  readonly name: string;
  readonly layout: unknown;
  private instances: Array<StandInLiveActivity<T>> = [];

  constructor(name: string, layout: unknown) {
    this.name = name;
    this.layout = layout;
  }

  start(props: T, url?: string, staleDate?: Date): StandInLiveActivity<T> {
    this.dismissEnded();
    const instance = new StandInLiveActivity<T>(props, url, staleDate);
    this.instances.push(instance);
    return instance;
  }

  getInstances(): Array<StandInLiveActivity<T>> {
    return this.instances.filter((instance) => instance.isActive());
  }

  dismissEnded(): void {
    for (const instance of this.instances) {
      if (instance.isEnded()) {
        instance.dismiss();
      }
    }
    this.instances = this.instances.filter((instance) => instance.isActive());
  }
}

export function createLiveActivity<T extends object = object>(
  name: string,
  layout: unknown,
): StandInLiveActivityFactory<T> {
  return new StandInLiveActivityFactory<T>(name, layout);
}

type StandInWidgetInteractionEvent = {
  readonly source: string;
  readonly target: string;
  readonly timestamp: number;
  readonly type: "ExpoWidgetsUserInteraction";
};

const widgetInteractionListeners = new Set<(event: StandInWidgetInteractionEvent) => void>();

export function addUserInteractionListener(
  listener: (event: StandInWidgetInteractionEvent) => void,
) {
  widgetInteractionListeners.add(listener);
  return {
    remove: () => {
      widgetInteractionListeners.delete(listener);
    },
  };
}

export function emitStandInWidgetInteraction(event: {
  readonly source: string;
  readonly target: string;
  readonly timestamp?: number;
}): void {
  const payload: StandInWidgetInteractionEvent = {
    source: event.source,
    target: event.target,
    timestamp: event.timestamp ?? Date.now(),
    type: "ExpoWidgetsUserInteraction",
  };
  for (const listener of Array.from(widgetInteractionListeners)) {
    listener(payload);
  }
}

export const widgetURL = (url: string) => ({ type: "widgetURL" as const, url });

export {
  noop as accessibilityElement,
  noop as accessibilityHidden,
  noop as accessibilityLabel,
  noop as activityBackgroundTint,
  noop as buttonStyle,
  noop as clipped,
  noop as controlSize,
  noop as datePickerStyle,
  noop as font,
  noop as foregroundStyle,
  noop as frame,
  noop as labelsHidden,
  noop as layoutPriority,
  noop as lineLimit,
  noop as minimumScaleFactor,
  noop as monospacedDigit,
  noop as multilineTextAlignment,
  noop as padding,
  noop as pickerStyle,
  noop as resizable,
  noop as tag,
  noop as tint,
  animatedStyle as useAnimatedStyle,
  auth as useAuth,
  colorScheme as useColorScheme,
  identity as useNativeGesture,
  identity as usePanGesture,
  focusEffect as useFocusEffect,
  isFocused as useIsFocused,
  keyboardState as useKeyboardState,
  useNavigationFromContext as useNavigation,
  navigationState as useNavigationState,
  reducedMotion as useReducedMotion,
  resolveClassNames as useResolveClassNames,
  route as useRoute,
  safeAreaInsets as useSafeAreaInsets,
  sharedValue as useAnimatedValue,
  sharedValue as useSharedValue,
  windowDimensions as useWindowDimensions,
};
