import type { CSSProperties, ElementType, ReactNode, Ref } from "react";
import { createContext, useLayoutEffect, useState } from "react";

type AccessibilityState = {
  readonly busy?: boolean;
  readonly checked?: boolean | "mixed";
  readonly disabled?: boolean;
  readonly expanded?: boolean;
  readonly selected?: boolean;
};

type LayoutRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

type ScrollEventDetail = {
  readonly contentOffset: { readonly x: number; readonly y: number };
  readonly layoutMeasurement: { readonly width: number; readonly height: number };
};

type HostProps = {
  readonly accessibilityElementsHidden?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: string;
  readonly accessibilityState?: AccessibilityState;
  readonly children?: ReactNode | ((state: { readonly pressed: boolean }) => ReactNode);
  readonly disabled?: boolean;
  readonly onLayout?: (event: { readonly nativeEvent: { readonly layout: LayoutRect } }) => void;
  readonly onMomentumScrollEnd?: (event: { readonly nativeEvent: ScrollEventDetail }) => void;
  readonly onPress?: (event?: {
    readonly nativeEvent: { readonly locationX: number; readonly locationY: number };
  }) => void;
  readonly ref?: Ref<HTMLElement>;
};

const hostAttributes = (props: HostProps) => ({
  ref: props.ref as Ref<HTMLDivElement>,
  role: props.accessibilityRole,
  "aria-busy": props.accessibilityState?.busy,
  "aria-checked": props.accessibilityState?.checked,
  "aria-disabled": props.disabled || props.accessibilityState?.disabled || undefined,
  "aria-expanded": props.accessibilityState?.expanded,
  "aria-hidden": props.accessibilityElementsHidden,
  "aria-label": props.accessibilityLabel,
  "aria-selected": props.accessibilityState?.selected,
});

const content = ({ children }: HostProps) =>
  typeof children === "function" ? children({ pressed: false }) : children;

function attachHostRef(
  element: HTMLDivElement | null,
  ref: Ref<HTMLElement> | undefined,
  onLayout: HostProps["onLayout"],
  asScrollView: boolean,
  onMomentumScrollEnd?: HostProps["onMomentumScrollEnd"],
) {
  const cleanups: Array<() => void> = [];
  if (element !== null) {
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
      if (onMomentumScrollEnd !== undefined) {
        const scrollHandler = (event: Event) => {
          const detail = (event as CustomEvent<ScrollEventDetail>).detail;
          if (detail !== undefined) onMomentumScrollEnd({ nativeEvent: detail });
        };
        element.addEventListener("t3-momentum-scroll-end", scrollHandler);
        cleanups.push(() => element.removeEventListener("t3-momentum-scroll-end", scrollHandler));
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

export function ScrollView(props: HostProps) {
  const { ref, onLayout, onMomentumScrollEnd, ...rest } = props;
  return (
    <div
      {...hostAttributes(rest)}
      ref={(element) => attachHostRef(element, ref, onLayout, true, onMomentumScrollEnd)}
      data-scroll-view=""
      data-has-layout={onLayout ? "" : undefined}
    >
      {content(props)}
    </div>
  );
}

export function Text(props: HostProps) {
  return <span {...hostAttributes(props)}>{content(props)}</span>;
}

export function Pressable(props: HostProps) {
  return (
    <div
      {...hostAttributes(props)}
      onClick={
        props.disabled
          ? undefined
          : (event) =>
              props.onPress?.({
                nativeEvent: { locationX: event.clientX, locationY: event.clientY },
              })
      }
    >
      {content(props)}
    </div>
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

export function TextInput(props: {
  readonly accessibilityLabel?: string;
  readonly editable?: boolean;
  readonly placeholder?: string;
  readonly value?: string;
  readonly onChangeText?: (text: string) => void;
}) {
  return (
    <input
      aria-label={props.accessibilityLabel}
      placeholder={props.placeholder}
      disabled={props.editable === false}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
    />
  );
}

const MARKDOWN_LINK = /\[([^[\]\n]+)\]\(([^)\n]+)\)/g;

export function EnrichedMarkdownText(props: {
  readonly markdown: string;
  readonly onLinkPress?: (event: { readonly url: string }) => void;
}) {
  const parts: Array<ReactNode> = [];
  let lastIndex = 0;
  let tokenIndex = 0;
  for (const match of props.markdown.matchAll(MARKDOWN_LINK)) {
    const start = match.index;
    if (start > lastIndex) parts.push(props.markdown.slice(lastIndex, start));
    const label = match[1] ?? "";
    const url = match[2] ?? "";
    parts.push(
      <a
        key={tokenIndex++}
        href={url}
        onClick={(event) => {
          event.preventDefault();
          props.onLinkPress?.({ url });
        }}
      >
        {label}
      </a>,
    );
    lastIndex = start + match[0].length;
  }
  if (lastIndex < props.markdown.length) parts.push(props.markdown.slice(lastIndex));
  return <div>{parts}</div>;
}

const Nothing = () => null;
const Children = ({ children }: { readonly children?: ReactNode }) => children;

export {
  View as BlurView,
  View as FormSheet,
  View as GlassContainer,
  View as GlassView,
  View as Host,
  View as HStack,
  View as KeyboardAvoidingView,
  View as KeyboardStickyView,
  View as MenuView,
  View as Picker,
  View as RNHostView,
  View as SafeAreaView,
  View as Screen,
  View as ScreenStack,
  View as ScrollViewMarker,
  View as Split,
  View as Stack,
  View as VStack,
  Children as GestureDetector,
  Children as NavigationContainer,
  Children as NavigationIndependentTree,
  Children as SafeAreaProvider,
  Children as ScopedTheme,
  Children as ScopedVariables,
  Nothing as ActivityIndicator,
  Nothing as Defs,
  Nothing as LinearGradient,
  Nothing as Path,
  Nothing as Rect,
  Nothing as RefreshControl,
  Nothing as ScreenStackHeaderConfig,
  Nothing as SearchBar,
  Nothing as Spacer,
  Nothing as Stop,
  Nothing as Svg,
  Nothing as SvgAst,
  Nothing as SvgXml,
  Nothing as Switch,
  Nothing as SymbolView,
};

export function Button(props: { readonly label: string; readonly onPress: () => void }) {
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
export const Linking = { addEventListener: listen, openURL: async () => undefined };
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
const sharedValue = <Value,>(value: Value) => ({ value, get: () => value, set: noop });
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
const route = () => ({ key: "route", name: "Route", params: undefined });
const navigationState = () => undefined;
const navigation = () => ({
  addListener: () => noop,
  canGoBack: () => true,
  getParent: () => undefined,
  getState: () => ({ index: 0, routes: [] }),
  dispatch: noop,
  goBack: noop,
  navigate: noop,
  setOptions: noop,
});
export const createNavigationContainerRef = () => ({ isReady: () => false, addListener: listen });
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
export const getItemAsync = async () => null;
export const setItemAsync = async () => undefined;
export const selectionAsync = async () => undefined;
export const impactAsync = async () => undefined;
let nextUuid = 1;
export const randomUUID = () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, "0")}`;
const auth = () => ({ isLoaded: true, isSignedIn: false });

const defaults: Readonly<Record<string, unknown>> = {
  "expo-constants": { expoConfig: { version: "0.0.0" } },
  "react-native-gesture-handler/ReanimatedSwipeable": Children,
  "react-native-reanimated": Animated,
};
export const nativeDefault = (source: string) => defaults[source] ?? Nothing;

export {
  noop as accessibilityHidden,
  noop as clipped,
  noop as datePickerStyle,
  noop as font,
  noop as foregroundStyle,
  noop as frame,
  noop as labelsHidden,
  noop as padding,
  noop as pickerStyle,
  noop as tag,
  animatedStyle as useAnimatedStyle,
  auth as useAuth,
  colorScheme as useColorScheme,
  identity as useNativeGesture,
  identity as usePanGesture,
  isFocused as useIsFocused,
  keyboardState as useKeyboardState,
  navigation as useNavigation,
  navigationState as useNavigationState,
  reducedMotion as useReducedMotion,
  resolveClassNames as useResolveClassNames,
  route as useRoute,
  safeAreaInsets as useSafeAreaInsets,
  sharedValue as useAnimatedValue,
  sharedValue as useSharedValue,
  windowDimensions as useWindowDimensions,
};
