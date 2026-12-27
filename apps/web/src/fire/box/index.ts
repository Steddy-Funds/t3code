import {
  type DesktopBridge,
  type DesktopSnapShotId,
  isModifierPairShortcut,
  snapShotShortcutModifierPair,
  type ViewContextRecord,
} from "@t3tools/contracts";
import { createKeybindingShortcutMatcher } from "@t3tools/shared/keybindings";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";
import { getCommandPaletteReturnFocus } from "~/commandPaletteStore";
import { getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { desktopSnapShotAtom } from "~/state/desktopSnapShot";
import {
  captureSelection,
  observeFireView,
  type SavedSelection,
  selectionBeforePalette,
  takeView,
  viewBeforePalette,
} from "../view";

export interface FireBoxRequest {
  readonly view?: ViewContextRecord;
  readonly entryId?: string;
  readonly captureId?: DesktopSnapShotId;
  readonly app?: string;
  readonly failed?: boolean;
  readonly opener?: HTMLElement;
  readonly openerSelection?: SavedSelection;
}

type OpenRequest = FireBoxRequest & { readonly view: ViewContextRecord };

type CaptureBridge = DesktopBridge & {
  requestFireCapture?: () => Promise<{ readonly captureId?: DesktopSnapShotId }>;
};

let openBox: ((request: OpenRequest) => void) | undefined;
let paletteFocusHandoff = false;

export function consumeFireFocusHandoff() {
  if (!paletteFocusHandoff) return false;
  paletteFocusHandoff = false;
  return true;
}

export function openFireBox(request: FireBoxRequest = {}) {
  openBox?.({ ...request, view: request.view ?? takeView() });
}

async function requestCapture(request: OpenRequest) {
  const bridge: CaptureBridge | undefined = window.desktopBridge;
  if (!bridge?.requestFireCapture || !getClientSettings().fireScreenshot) {
    openFireBox(request);
    return;
  }
  try {
    const capture = await bridge.requestFireCapture();
    openFireBox({ ...request, ...capture });
  } catch {
    openFireBox({ ...request, failed: true });
  }
}

export function openFireBoxFromPalette() {
  paletteFocusHandoff = true;
  const view = viewBeforePalette();
  const opener = getCommandPaletteReturnFocus();
  const openerSelection = selectionBeforePalette();
  return requestCapture({
    view,
    ...(opener instanceof HTMLElement ? { opener } : {}),
    ...(openerSelection ? { openerSelection } : {}),
  });
}

let lastNativePress = -Infinity;
let lastLocalPress = -Infinity;

export function listenForFireKeys(doc: Document) {
  const held = new Set<string>();
  const view = doc.defaultView ?? window;
  const reset = () => held.clear();
  const up = (event: KeyboardEvent) => held.delete(event.code);
  const down = (event: KeyboardEvent) => {
    if (event.repeat || event.defaultPrevented || event.isComposing || !doc.hasFocus()) return;
    if (
      doc.activeElement?.closest("[data-keybinding-capture]") ||
      (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
    ) {
      reset();
      return;
    }
    const settings = getClientSettings();
    const native = !!window.desktopBridge?.onFireKey;
    if (
      native &&
      settings.fireFromOtherApps &&
      appAtomRegistry.get(desktopSnapShotAtom).state?.shortcutRegistered !== false
    )
      return;
    const shortcut = settings.snapShotShortcut;
    if (isModifierPairShortcut(shortcut)) {
      const modifier = snapShotShortcutModifierPair(shortcut);
      const code = modifier[0]!.toUpperCase() + modifier.slice(1);
      if (event.code !== code + "Left" && event.code !== code + "Right") return;
      held.add(event.code);
      if (!held.has(code + "Left") || !held.has(code + "Right")) return;
      reset();
    } else {
      if (
        !createKeybindingShortcutMatcher(event, navigator.platform, getKeyboardLayoutMap()).matches(
          shortcut,
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
    }
    if (performance.now() - lastNativePress < 300) return;
    lastLocalPress = performance.now();
    const snapshot = takeView(true);
    const opener = doc.activeElement;
    const openerSelection = captureSelection(opener);
    const request = {
      view: snapshot,
      ...(opener instanceof HTMLElement ? { opener } : {}),
      ...(openerSelection ? { openerSelection } : {}),
    };
    if (native) void requestCapture(request);
    else openFireBox(request);
  };
  doc.addEventListener("keydown", down, true);
  doc.addEventListener("keyup", up, true);
  view.addEventListener("blur", reset);
  return () => {
    doc.removeEventListener("keydown", down, true);
    doc.removeEventListener("keyup", up, true);
    view.removeEventListener("blur", reset);
  };
}

export function installFireTriggers(
  router: Parameters<typeof observeFireView>[0],
  open: (request: OpenRequest) => void,
) {
  openBox = open;
  lastNativePress = lastLocalPress = -Infinity;
  const stopView = observeFireView(router, listenForFireKeys);
  const stopState = window.desktopBridge?.onFireKey
    ? appAtomRegistry.mount(desktopSnapShotAtom)
    : undefined;
  const stopNative = window.desktopBridge?.onFireKey?.((event) => {
    if (
      performance.now() - lastLocalPress < 300 ||
      document.activeElement?.closest("[data-keybinding-capture]")
    ) {
      if (event.captureId) void window.desktopBridge?.discardCapture?.(event.captureId);
      return;
    }
    lastNativePress = performance.now();
    openFireBox({ ...event, view: takeView(event.inFront) });
  });
  return () => {
    stopNative?.();
    stopState?.();
    stopView();
    if (openBox === open) openBox = undefined;
  };
}
