import { createContext, Fragment, type ReactNode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

type HostProps = {
  readonly children?: ReactNode;
  readonly gestureRecognizers?: ReadonlyArray<unknown>;
  readonly style?: { readonly opacity?: number };
};

class Recognizer {
  isEnabled = true;
}
export class TapGestureRecognizer extends Recognizer {
  onTap: () => void = () => undefined;
}
export class LongPressGestureRecognizer extends Recognizer {
  onLongPress: () => void = () => undefined;
}
export const GestureRecognizerState = { Began: 1, Ended: 3, Cancelled: 4, Failed: 5 };

export function View({ children, gestureRecognizers, style }: HostProps) {
  const tap = gestureRecognizers?.find((entry) => entry instanceof TapGestureRecognizer);
  return (
    <div
      role={tap ? "button" : undefined}
      aria-hidden={style?.opacity === 0}
      onClick={tap ? () => tap.onTap() : undefined}
    >
      {children}
    </div>
  );
}

export const Text = ({ children }: HostProps) => <span>{children}</span>;

const Nothing = () => null;

export {
  View as LiquidGlassView,
  View as MaskedView,
  View as ScrollView,
  View as ScrollViewContent,
  Nothing as Image,
  Nothing as TextInput,
};

type Row = { readonly key: string; readonly type: string; readonly data: unknown };

export class ListDataSource {
  private rows: ReadonlyArray<Row> = [];
  private readonly listeners = new Set<() => void>();
  readonly read = () => this.rows;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  replaceData(rows: ReadonlyArray<Row>) {
    this.rows = rows;
    for (const listener of this.listeners) listener();
  }
}

export function List(props: {
  readonly dataSource: ListDataSource;
  readonly renderers: Readonly<Record<string, (row: { readonly item: Row }) => ReactNode>>;
}) {
  const rows = useSyncExternalStore(props.dataSource.subscribe, props.dataSource.read);
  return rows.map((item) => (
    <Fragment key={item.key}>{props.renderers[item.type]?.({ item })}</Fragment>
  ));
}

const subscription = { remove: () => undefined };
const listen = () => subscription;

const view = {
  getFrame: () => ({ x: 0, y: 0, width: 402, height: 874 }),
  safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
};

class NativeObject {
  readonly view = view;
  constructor() {
    return new Proxy(this, {
      get: (target, name) => (name in target ? Reflect.get(target, name) : listen),
    });
  }
}

export {
  NativeObject as ActivityIndicatorView,
  NativeObject as ImageLoader,
  NativeObject as SymbolIconView,
  NativeObject as T3Highlights,
  NativeObject as T3Clerk,
  NativeObject as T3Platform,
  NativeObject as T3UIKit,
  NativeObject as T3Voice,
  NativeObject as ViewController,
};

export function renderRoot(screen: ReactNode) {
  createRoot(document.body.appendChild(document.createElement("div"))).render(screen);
}

export const Platform = { OS: "ios" };
export const Appearance = {
  addOnColorSchemeChangedListener: listen,
  getColorScheme: () => "light",
};
export const ViewControllerContext = createContext(null);
export const SplitViewContext = createContext(null);
export const isLiquidGlassSupported = false;
export const registerView = () => View;
export const setDefaultTextFonts = () => undefined;
export const useNavigation = () => ({ goBack: () => undefined, navigate: () => undefined });
const rootController = new NativeObject();
export const useRootContext = () => rootController;
export const useRoute = () => ({ key: "route", name: "Route", params: undefined });
export const viewPropsSetters = {};

const createNavigator = () => ({ Navigator: Nothing, Screen: Nothing });
export { createNavigator as createBottomTabNavigator, createNavigator as createStackNavigator };
export const createNavigatorFactory = () => createNavigator;
