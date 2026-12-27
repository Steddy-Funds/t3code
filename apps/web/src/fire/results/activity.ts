import { useSyncExternalStore } from "react";

export const FIRE_TYPING_GRACE_MS = 1_500;
export type FireActivity = "away" | "typing" | "idle";

export function hasTextCaret(element: Element | null): boolean {
  if (element instanceof HTMLTextAreaElement) return !!element.value;
  if (element instanceof HTMLInputElement) {
    return (
      !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(element.type) &&
      !!element.value
    );
  }
  return element instanceof HTMLElement && element.isContentEditable && !!element.textContent;
}

let lastKey = -Infinity;

export function fireActivity(): FireActivity {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return "away";
  return performance.now() - lastKey < FIRE_TYPING_GRACE_MS || hasTextCaret(document.activeElement)
    ? "typing"
    : "idle";
}

function subscribe(listener: () => void) {
  let timer: number | undefined;
  const refresh = () => {
    window.clearTimeout(timer);
    const remaining = FIRE_TYPING_GRACE_MS - (performance.now() - lastKey);
    if (remaining > 0) timer = window.setTimeout(refresh, Math.ceil(remaining));
    listener();
  };
  const key = () => {
    lastKey = performance.now();
    refresh();
  };
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  window.addEventListener("keydown", key, options);
  window.addEventListener("focus", refresh, options);
  window.addEventListener("blur", refresh, options);
  document.addEventListener("visibilitychange", refresh, options);
  document.addEventListener("input", refresh, options);
  document.addEventListener("focusin", refresh, options);
  document.addEventListener("focusout", refresh, options);
  refresh();
  return () => {
    events.abort();
    window.clearTimeout(timer);
  };
}

export function useFireActivity() {
  return useSyncExternalStore(subscribe, fireActivity, () => "away" as const);
}
