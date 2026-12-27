import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AppearancePreferencesProvider } from "../../features/settings/appearance/AppearancePreferencesProvider";
import {
  Toast,
  dampDownwardDrag,
  resolveToastSwipeRelease,
  toastEntryOriginY,
  toastInlineAction,
  toastSwipeGestureMode,
  topToastOffset,
} from "./Toast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ unmount: () => void; container: HTMLDivElement }> = [];

async function renderToast(props: ComponentProps<typeof Toast>) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  roots.push({ unmount: () => root.unmount(), container });
  await act(async () => {
    root.render(
      <SafeAreaInsetsContext value={{ top: 59, right: 0, bottom: 34, left: 0 }}>
        <AppearancePreferencesProvider>
          <Toast {...props} />
        </AppearancePreferencesProvider>
      </SafeAreaInsetsContext>,
    );
  });
  return container;
}

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => entry.unmount());
    entry.container.remove();
  }
});

describe("Toast top placement layout and gesture logic", () => {
  it("keeps top actions inline with descriptions at normal font scales while preserving bottom stacking", () => {
    expect(
      toastInlineAction({
        isTop: true,
        singleLine: false,
        hasDescription: true,
        hasPairedActions: false,
        fontScale: 1,
        windowWidth: 390,
      }),
    ).toBe(true);

    expect(
      toastInlineAction({
        isTop: true,
        singleLine: false,
        hasDescription: true,
        hasPairedActions: true,
        fontScale: 1,
        windowWidth: 390,
      }),
    ).toBe(true);

    expect(
      toastInlineAction({
        isTop: true,
        singleLine: false,
        hasDescription: true,
        hasPairedActions: true,
        fontScale: 1,
        windowWidth: 320,
      }),
    ).toBe(false);

    expect(
      toastInlineAction({
        isTop: true,
        singleLine: false,
        hasDescription: true,
        hasPairedActions: false,
        fontScale: 1.5,
        windowWidth: 390,
      }),
    ).toBe(false);

    expect(
      toastInlineAction({
        isTop: false,
        singleLine: false,
        hasDescription: true,
        hasPairedActions: false,
        fontScale: 1,
        windowWidth: 390,
      }),
    ).toBe(false);

    expect(
      toastInlineAction({
        isTop: false,
        singleLine: false,
        hasDescription: false,
        hasPairedActions: false,
        fontScale: 1,
        windowWidth: 390,
      }),
    ).toBe(true);

    expect(topToastOffset(0)).toBe(12);
    expect(topToastOffset(59)).toBe(63);
  });

  it("enters from above the top edge for top placement and from below for bottom placement", () => {
    expect(toastEntryOriginY({ isTop: true, targetOriginY: 63, targetHeight: 52 })).toBe(
      63 - 52 - 12,
    );
    expect(toastEntryOriginY({ isTop: false, targetOriginY: 740, targetHeight: 52 })).toBe(
      740 + 52 + 12,
    );
  });

  it("tracks upward drag 1:1 and progressively rubber-bands downward drag without clamping", () => {
    expect(dampDownwardDrag(-24)).toBe(-24);
    expect(dampDownwardDrag(0)).toBe(0);

    const pull20 = dampDownwardDrag(20);
    const pull80 = dampDownwardDrag(80);
    const pull200 = dampDownwardDrag(200);
    expect(pull20).toBeGreaterThan(0);
    expect(pull20).toBeLessThan(20);
    expect(pull80).toBeGreaterThan(pull20);
    expect(pull200).toBeGreaterThan(pull80);
    expect(pull200).toBeLessThan(28);
  });

  it("dismisses top toasts on quick upward drag/flick or horizontal swipe, cancels on pullback, and leaves bottom toasts horizontal-only", () => {
    const base = {
      isTop: true,
      canceled: false,
      translationX: 0,
      translationY: 0,
      velocityX: 0,
      velocityY: 0,
      width: 366,
      height: 56,
      topInset: 59,
    } as const;

    expect(resolveToastSwipeRelease({ ...base, translationY: -20 })).toEqual({
      kind: "dismiss-up",
      targetY: -(56 + 59 + 24),
    });

    expect(resolveToastSwipeRelease({ ...base, translationY: -10, velocityY: -650 })).toEqual({
      kind: "dismiss-up",
      targetY: -(56 + 59 + 24),
    });

    expect(resolveToastSwipeRelease({ ...base, translationY: -6, velocityY: 0 })).toEqual({
      kind: "reset",
    });

    expect(resolveToastSwipeRelease({ ...base, translationY: 10, velocityY: -700 })).toEqual({
      kind: "reset",
    });

    expect(
      resolveToastSwipeRelease({ ...base, canceled: true, translationY: -40, velocityY: -900 }),
    ).toEqual({ kind: "reset" });

    expect(resolveToastSwipeRelease({ ...base, translationX: -110, translationY: -6 })).toEqual({
      kind: "dismiss-horizontal",
      targetX: -(366 + 24),
    });

    expect(resolveToastSwipeRelease({ ...base, translationX: 12, velocityX: 900 })).toEqual({
      kind: "dismiss-horizontal",
      targetX: 366 + 24,
    });

    expect(resolveToastSwipeRelease({ ...base, translationX: 20, velocityX: -900 })).toEqual({
      kind: "reset",
    });

    expect(resolveToastSwipeRelease({ ...base, width: 0, height: 0, translationY: -8 })).toEqual({
      kind: "reset",
    });

    expect(
      resolveToastSwipeRelease({
        ...base,
        isTop: false,
        translationY: -40,
        velocityY: -900,
      }),
    ).toEqual({ kind: "reset" });

    expect(
      resolveToastSwipeRelease({
        ...base,
        isTop: false,
        translationX: 120,
      }),
    ).toEqual({
      kind: "dismiss-horizontal",
      targetX: 366 + 24,
    });

    expect(toastSwipeGestureMode({ isTop: true, hasExpandedChildren: false })).toBe(
      "full-vertical-and-horizontal",
    );
    expect(toastSwipeGestureMode({ isTop: true, hasExpandedChildren: true })).toBe(
      "header-vertical-card-horizontal",
    );
    expect(toastSwipeGestureMode({ isTop: false, hasExpandedChildren: false })).toBe(
      "horizontal-only",
    );
    expect(toastSwipeGestureMode({ isTop: false, hasExpandedChildren: true })).toBe(
      "horizontal-only",
    );
  });

  it("renders top single and paired actions inside the header row while keeping bottom toasts with descriptions stacked", async () => {
    const onMove = vi.fn();
    const onOpen = vi.fn();
    const topDom = await renderToast({
      placement: "top",
      message: "Added to Mobile builds to iPhone",
      description: "Build server",
      dismissMode: "swipe",
      onDismiss: vi.fn(),
      secondaryAction: { label: "Move to", onPress: onMove },
      action: { label: "Open", onPress: onOpen },
    });

    const headerRow = topDom.querySelector<HTMLElement>('[data-testid="toast-header-row"]');
    const actionsCluster = topDom.querySelector<HTMLElement>('[data-testid="toast-actions"]');
    const moveButton = topDom.querySelector<HTMLElement>('[role="button"][aria-label="Move to"]');
    const openButton = topDom.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(headerRow).not.toBeNull();
    expect(actionsCluster).not.toBeNull();
    expect(moveButton).not.toBeNull();
    expect(openButton).not.toBeNull();
    expect(headerRow!.contains(actionsCluster!)).toBe(true);
    expect(actionsCluster!.contains(moveButton!)).toBe(true);
    expect(actionsCluster!.contains(openButton!)).toBe(true);
    expect(topDom.querySelector('[data-testid="toast-stacked-actions"]')).toBeNull();
    expect(topDom.querySelector('[data-testid="toast-expansion"]')).toBeNull();

    await act(async () => {
      moveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      openButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);

    const bottomDom = await renderToast({
      message: "Bottom notice",
      description: "Extra details",
      dismissMode: "swipe",
      onDismiss: vi.fn(),
      action: { label: "Undo", onPress: vi.fn() },
    });
    const stackedActions = bottomDom.querySelector<HTMLElement>(
      '[data-testid="toast-stacked-actions"]',
    );
    const undoButton = bottomDom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]');
    expect(stackedActions).not.toBeNull();
    expect(undoButton).not.toBeNull();
    expect(stackedActions!.contains(undoButton!)).toBe(true);
  });
});
