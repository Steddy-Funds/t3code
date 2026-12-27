import { MessageId } from "@t3tools/contracts";
import { ReplyIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useClientSettings } from "~/hooks/useSettings";
import { isGlintDialogOpen } from "~/lib/glint";
import { isMomentumTail, MOMENTUM_SAMPLE_SIZE } from "~/lib/trackpadMomentum";
import { isMacPlatform } from "~/lib/utils";
import {
  IDLE_SWIPE_REPLY,
  IGNORED_SWIPE_REPLY,
  MARKDOWN_IMAGE_SELECTOR,
  stepSwipeReply,
  swipeReplyArmed,
  swipeReplyOffset,
  swipeReplyReach,
  swipeReplyTravel,
  SWIPE_REPLY_COOLDOWN_MS as REPLY_COOLDOWN_MS,
  SWIPE_REPLY_DESKTOP_RELEASE_FALLBACK_MS,
  SWIPE_REPLY_RELEASE_IDLE_MS,
  SWIPE_REPLY_ROW_SELECTOR,
  SWIPE_REPLY_SECTION_HOLD_MS as SECTION_HOLD_MS,
  SWIPE_REPLY_THRESHOLD_PX,
  type SwipeReplyGesture,
} from "./messageSwipeReply.logic";

// The spring in index.css settles within this; afterwards the row drops its inline styles.
const SNAP_BACK_MS = 340;
const INDICATOR_SIZE_PX = 28;
const INDICATOR_GAP_PX = 8;

function hasTableCells(row: Element): boolean {
  for (const child of row.children) {
    if (child.tagName === "TD" || child.tagName === "TH") return true;
  }
  return false;
}

export function tableDataRows(table: Element): HTMLElement[] {
  const head: HTMLElement[] = [];
  const body: HTMLElement[] = [];
  const foot: HTMLElement[] = [];
  for (const child of table.children) {
    if (child.tagName === "TR" && hasTableCells(child)) {
      body.push(child as HTMLElement);
    } else if (child.tagName === "THEAD") {
      for (const row of child.children) {
        if (row.tagName === "TR" && hasTableCells(row)) head.push(row as HTMLElement);
      }
    } else if (child.tagName === "TBODY") {
      for (const row of child.children) {
        if (row.tagName === "TR" && hasTableCells(row)) body.push(row as HTMLElement);
      }
    } else if (child.tagName === "TFOOT") {
      for (const row of child.children) {
        if (row.tagName === "TR" && hasTableCells(row)) foot.push(row as HTMLElement);
      }
    }
  }
  const data = [...body, ...foot];
  return head.length > 0 ? data : data.slice(1);
}

function tableOf(block: Element): HTMLElement | null {
  if (block.tagName === "TABLE") return block as HTMLElement;
  if (block.classList.contains("chat-markdown-table-container")) {
    return block.querySelector<HTMLElement>("table");
  }
  return null;
}

function owningTableRow(target: Element, table: Element): HTMLElement | null {
  let row = target.closest<HTMLElement>("tr");
  while (row && row.closest("table") !== table) {
    row = row.parentElement?.closest<HTMLElement>("tr") ?? null;
  }
  return row;
}

function tableSectionAt(target: Element, block: HTMLElement, table: Element): HTMLElement {
  const rows = tableDataRows(table);
  const row = owningTableRow(target, table);
  return row && rows.includes(row) ? row : block;
}

function sectionAt(
  target: EventTarget | null,
  viewport: HTMLElement,
  y: number,
): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const row = swipeRowAt(target, viewport);
  if (!row) return null;
  const root = target.closest(".chat-markdown");
  if (!root || !row.contains(root)) return nearestSection(row, y);
  const image = target.closest<HTMLElement>(MARKDOWN_IMAGE_SELECTOR);
  const movable =
    image && (image.tagName === "IMG" || getComputedStyle(image).display !== "inline");
  if (movable && root.contains(image) && !image.closest("table, blockquote")) return image;
  const docDiff = target.closest<HTMLElement>("[data-doc-diff]");
  if (docDiff && root.contains(docDiff)) {
    const docBlock = target.closest<HTMLElement>("[data-doc-diff-block]");
    if (docBlock && docDiff.contains(docBlock)) {
      const list = docBlock.querySelector<HTMLElement>(":scope > ul, :scope > ol");
      if (list) {
        const item = target.closest<HTMLElement>("li");
        if (item && list.contains(item)) return item;
        return nearestTo([...list.querySelectorAll<HTMLElement>("li")], y) ?? docBlock;
      }
      return docBlock;
    }
    return nearestDocSection(docDiff, y) ?? docDiff;
  }
  let section: Element | null = target;
  while (section && section.parentElement !== root) section = section.parentElement;
  if (!(section instanceof HTMLElement)) return nearestSection(row, y);
  if (section.hasAttribute("data-swipe-reply-ignore")) return null;
  const table = tableOf(section);
  if (table) return tableSectionAt(target, section, table);
  if (!isList(section)) return section;
  const item = target.closest<HTMLElement>("li");
  if (item && section.contains(item)) return item;
  return nearestTo([...section.querySelectorAll<HTMLElement>("li")], y) ?? section;
}

const isList = (element: Element) => element.tagName === "UL" || element.tagName === "OL";

function docDiffSections(docDiff: HTMLElement): HTMLElement[] {
  return [...docDiff.querySelectorAll<HTMLElement>("[data-doc-diff-block]")].flatMap((docBlock) => {
    const list = docBlock.querySelector<HTMLElement>(":scope > ul, :scope > ol");
    return list ? [...list.querySelectorAll<HTMLElement>("li")] : [docBlock];
  });
}

function nearestDocSection(docDiff: HTMLElement, y: number): HTMLElement | null {
  return nearestTo(docDiffSections(docDiff), y);
}

function blockSections(block: HTMLElement): HTMLElement[] {
  if (block.hasAttribute("data-swipe-reply-ignore")) return [];
  if (block.matches("[data-doc-diff]")) {
    const sections = docDiffSections(block);
    return sections.length > 0 ? sections : [block];
  }
  const table = tableOf(block);
  if (table) return [block, ...tableDataRows(table)];
  return isList(block) ? [...block.querySelectorAll<HTMLElement>("li")] : [block];
}

function nearestSection(row: HTMLElement, y: number): HTMLElement | null {
  const blocks = [...row.querySelectorAll<HTMLElement>(".chat-markdown > *")];
  return nearestTo(blocks.flatMap(blockSections), y);
}

export function swipeableSectionsIn(root: Element): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".chat-markdown > *")].flatMap(blockSections);
}

export function swipeSectionAt(
  target: EventTarget | null,
  viewport: HTMLElement,
  y: number,
): HTMLElement | null {
  return sectionAt(target, viewport, y);
}

/** The element nearest a height; of those that contain it, the shortest (a nested item). */
function nearestTo(elements: ReadonlyArray<HTMLElement>, y: number): HTMLElement | null {
  let nearest: HTMLElement | null = null;
  let nearestDistance = Infinity;
  let nearestHeight = Infinity;
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    const distance = Math.max(rect.top - y, y - rect.bottom, 0);
    if (distance > nearestDistance) continue;
    if (distance === nearestDistance && rect.height >= nearestHeight) continue;
    nearest = element;
    nearestDistance = distance;
    nearestHeight = rect.height;
  }
  return nearest;
}

/** The message row a swipe moves, unless it has nothing to reply to or the content scrolls the same way. */
function swipeRowAt(target: EventTarget | null, viewport: HTMLElement): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  if (target.closest("[data-swipe-reply-ignore]")) return null;
  const row = target.closest<HTMLElement>(SWIPE_REPLY_ROW_SELECTOR);
  if (!row?.dataset.messageId || !viewport.contains(row)) return null;
  for (
    let element: Element | null = target;
    element && element !== row;
    element = element.parentElement
  ) {
    if (element.scrollLeft > 0 && /auto|scroll/.test(getComputedStyle(element).overflowX)) {
      return null;
    }
  }
  return row;
}

/**
 * Two-finger swipe right on a message replies to it, like WhatsApp on macOS. A plain swipe replies to
 * the Markdown section under the pointer or the whole message, per the setting; Cmd on macOS swaps it.
 */
export function MessageSwipeReply({
  viewport,
  onReply,
  swipeTarget,
}: {
  viewport: HTMLElement | null;
  onReply: (messageId: MessageId, section: HTMLElement | null) => void;
  swipeTarget?: "section" | "message" | undefined;
}) {
  const indicatorRef = useRef<HTMLDivElement>(null);
  const settingTarget = useClientSettings((settings) => settings.swipeReplyTarget);
  const plainSwipeTarget = swipeTarget ?? settingTarget;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows wheel gestures on the timeline viewport and moves the swiped row outside React
  useEffect(() => {
    if (!viewport) return;
    const mac = isMacPlatform(navigator.platform);
    // Elsewhere Meta is the Super key.
    const isSectionModifier = (event: { metaKey: boolean }) => mac && event.metaKey;
    // Section by default: highlighted once the swipe tracks. Otherwise Cmd shows it on hover first.
    const sectionByDefault = plainSwipeTarget === "section";
    const swipesSection = (event: { metaKey: boolean }) =>
      sectionByDefault !== isSectionModifier(event);
    let gesture: SwipeReplyGesture = IDLE_SWIPE_REPLY;
    let row: HTMLElement | null = null;
    let section: HTMLElement | null = null;
    let quietTimer: number | undefined;
    const desktop = window.desktopBridge;
    const releaseIdleMs = desktop
      ? SWIPE_REPLY_DESKTOP_RELEASE_FALLBACK_MS
      : SWIPE_REPLY_RELEASE_IDLE_MS;
    let quietMs = releaseIdleMs;
    let deltas: number[] = [];
    let reach = 0;
    let holdTimer: number | undefined;
    let holding = false;
    let pointer: { x: number; y: number } | null = null;
    let highlighted: HTMLElement | null = null;
    const snapping = new Map<HTMLElement, number>();

    const clearMoved = (element: HTMLElement) => {
      window.clearTimeout(snapping.get(element));
      snapping.delete(element);
      element.style.removeProperty("transform");
      delete element.dataset.swipeReplyRelease;
    };
    const highlight = (next: HTMLElement | null) => {
      if (next === highlighted) return;
      highlighted?.removeAttribute("data-swipe-reply-section");
      next?.setAttribute("data-swipe-reply-section", "");
      highlighted = next;
    };
    const stopHolding = () => {
      window.clearTimeout(holdTimer);
      holding = false;
      if (gesture.phase === "idle") highlight(null);
    };
    const sectionUnderPointer = () =>
      pointer
        ? sectionAt(document.elementFromPoint(pointer.x, pointer.y), viewport, pointer.y)
        : null;
    // Laid out once per swipe; after that the row and indicator only move by transform.
    const measure = (element: HTMLElement) => {
      clearMoved(element);
      const surface = element.querySelector<HTMLElement>("[data-swipe-reply-surface]") ?? element;
      const rect = surface.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      const middle = (Math.max(rect.top, bounds.top) + Math.min(rect.bottom, bounds.bottom)) / 2;
      reach = swipeReplyReach(rect, bounds.right);
      const indicator = indicatorRef.current;
      if (!indicator) return;
      indicator.style.left = `${rect.left - INDICATOR_SIZE_PX - INDICATOR_GAP_PX}px`;
      indicator.style.top = `${middle - INDICATOR_SIZE_PX / 2}px`;
    };
    const follow = (element: HTMLElement) => {
      const offset = swipeReplyOffset(gesture, reach);
      const armed = swipeReplyArmed(gesture);
      element.style.transform = `translate3d(${offset}px, 0, 0)`;
      const indicator = indicatorRef.current;
      if (!indicator) return;
      const progress = Math.min(1, offset / SWIPE_REPLY_THRESHOLD_PX);
      indicator.hidden = false;
      indicator.dataset.armed = String(armed);
      indicator.style.opacity = String(progress);
      indicator.style.transform = `translate3d(${offset}px, 0, 0) scale(${armed ? 1 : 0.5 + progress * 0.4})`;
    };
    // CSS springs the row back; the indicator goes the moment the fingers lift.
    const snapBack = (element: HTMLElement) => {
      element.dataset.swipeReplyRelease = "";
      element.style.transform = "translate3d(0, 0, 0)";
      snapping.set(
        element,
        window.setTimeout(() => clearMoved(element), SNAP_BACK_MS),
      );
      if (indicatorRef.current) indicatorRef.current.hidden = true;
    };
    const release = () => {
      const moved = gesture.phase === "tracking" ? row : null;
      const movedSection = section;
      const replied = swipeReplyArmed(gesture);
      row = null;
      deltas = [];
      section = null;
      gesture = replied ? IGNORED_SWIPE_REPLY : IDLE_SWIPE_REPLY;
      quietMs = replied ? REPLY_COOLDOWN_MS : releaseIdleMs;
      quietTimer = replied ? window.setTimeout(release, REPLY_COOLDOWN_MS) : undefined;
      highlight(null);
      if (!moved) return;
      snapBack(movedSection ?? moved);
      if (replied) onReply(MessageId.make(moved.dataset.messageId!), movedSection);
    };
    const lift = () => {
      window.clearTimeout(quietTimer);
      release();
    };
    const onWheel = (event: WheelEvent) => {
      // Shift turns a mouse wheel sideways. A pinch carries Control but never moves sideways.
      if (event.shiftKey || isGlintDialogOpen()) return;
      const travel = swipeReplyTravel(event);
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(release, quietMs);
      if (gesture.phase === "idle") {
        row = travel === null ? null : swipeRowAt(event.target, viewport);
        if (!row) gesture = IGNORED_SWIPE_REPLY;
        section =
          row && swipesSection(event) ? sectionAt(event.target, viewport, event.clientY) : null;
        if (section && !sectionByDefault) highlight(section);
      }
      if (travel === null || !row) return;
      if (gesture.phase === "tracking") {
        deltas = [...deltas.slice(1 - MOMENTUM_SAMPLE_SIZE), travel];
        // Chromium closes a trackpad scroll with an empty event; momentum decays steadily after it.
        // Short of the threshold, momentum still carries a flick far enough to arm.
        const lifted = (event.deltaX === 0 && event.deltaY === 0) || isMomentumTail(deltas);
        if (lifted && swipeReplyArmed(gesture)) return lift();
      }
      const wasTracking = gesture.phase === "tracking";
      gesture = stepSwipeReply(gesture, travel, event.deltaY, mac);
      if (gesture.phase !== "tracking") return;
      if (!wasTracking) {
        measure(section ?? row);
        if (sectionByDefault) highlight(section);
      }
      follow(section ?? row);
    };
    const onPointerMove = (event: PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
      if (gesture.phase !== "idle") return;
      highlight(
        holding && isSectionModifier(event)
          ? sectionAt(event.target, viewport, event.clientY)
          : null,
      );
    };
    const onPointerLeave = () => {
      pointer = null;
      if (gesture.phase === "idle") highlight(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat && holding) return;
      stopHolding();
      if (!isSectionModifier(event) || event.key !== "Meta") return;
      holdTimer = window.setTimeout(() => {
        holding = true;
        highlight(sectionUnderPointer());
      }, SECTION_HOLD_MS);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isSectionModifier(event)) stopHolding();
    };
    // The desktop app reports when the fingers touch and lift, so resting fingers never reply.
    const unsubscribeBegin = desktop?.onTrackpadScrollBegin(() => {
      if (gesture.phase === "tracking") return;
      gesture = IDLE_SWIPE_REPLY;
      quietMs = releaseIdleMs;
    });
    const unsubscribeEnd = desktop?.onTrackpadScrollEnd(() => {
      if (gesture.phase === "tracking") lift();
    });

    viewport.addEventListener("wheel", onWheel, { passive: true });
    if (mac && !sectionByDefault) {
      viewport.addEventListener("pointermove", onPointerMove, { passive: true });
      viewport.addEventListener("pointerleave", onPointerLeave);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
      window.addEventListener("blur", stopHolding);
    }
    return () => {
      unsubscribeBegin?.();
      unsubscribeEnd?.();
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", stopHolding);
      window.clearTimeout(quietTimer);
      window.clearTimeout(holdTimer);
      highlight(null);
      if (section) clearMoved(section);
      if (row) clearMoved(row);
      for (const element of snapping.keys()) clearMoved(element);
      if (indicatorRef.current) indicatorRef.current.hidden = true;
    };
  }, [onReply, plainSwipeTarget, viewport]);

  return createPortal(
    <div
      ref={indicatorRef}
      aria-hidden="true"
      hidden
      data-armed="false"
      className="swipe-reply-indicator pointer-events-none fixed z-50 flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground shadow-xs data-[armed=true]:bg-primary data-[armed=true]:text-primary-foreground"
    >
      <ReplyIcon className="size-4" />
    </div>,
    document.body,
  );
}
