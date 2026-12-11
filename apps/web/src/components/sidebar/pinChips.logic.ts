import {
  narrowPinChipRows,
  pinClassByThreadKey,
  filterPinnedRowsByChips,
  revealPinClass,
  pinChipCountLabel,
  pinChipFilled,
} from "@t3tools/client-runtime/state/pin-chips";
import { DEFAULT_PIN_TAG, type PinTagSlug } from "@t3tools/contracts";

export {
  narrowPinChipRows,
  pinClassByThreadKey,
  filterPinnedRowsByChips,
  revealPinClass,
  pinChipCountLabel,
  pinChipFilled,
};

/**
 * A drop planned over the displayed pinned rows, widened back to every pinned thread. Each hidden
 * row stays behind the displayed row it followed, so the reorder writes no key between hidden rows.
 */
export function widenPinnedDropOrder(
  wholeOrder: ReadonlyArray<string>,
  displayedOrder: ReadonlyArray<string>,
  movedKey: string,
): ReadonlyArray<string> {
  const displayed = new Set(displayedOrder);
  const before = wholeOrder.filter((key) => displayed.has(key));
  if (
    before.length === displayedOrder.length &&
    before.every((key, index) => key === displayedOrder[index])
  ) {
    return wholeOrder;
  }
  const leading: string[] = [];
  const followers = new Map<string, string[]>();
  let anchor: string | null = null;
  for (const key of wholeOrder) {
    if (key === movedKey) continue;
    if (displayed.has(key)) {
      anchor = key;
      continue;
    }
    if (anchor === null) leading.push(key);
    else {
      const list = followers.get(anchor);
      if (list === undefined) followers.set(anchor, [key]);
      else list.push(key);
    }
  }
  return [
    ...leading,
    ...displayedOrder.flatMap((key) => [
      key,
      ...(key === movedKey ? [] : (followers.get(key) ?? [])),
    ]),
  ];
}

/**
 * The class a drop that pins a thread asks for: the only shown chip's, else that of the row it
 * lands beside (above, else below), else plain. The pin itself falls back to plain when the
 * thread's own node lacks the class.
 */
export function dropPinClass(input: {
  readonly shown: ReadonlyArray<PinTagSlug>;
  /** The displayed pinned order after the drop, the dropped thread included. */
  readonly droppedOrder: ReadonlyArray<string>;
  readonly movedKey: string;
  readonly classByKey: ReadonlyMap<string, PinTagSlug>;
}): PinTagSlug {
  if (input.shown.length === 1) return input.shown[0]!;
  const index = input.droppedOrder.indexOf(input.movedKey);
  const beside =
    index === -1 ? undefined : (input.droppedOrder[index - 1] ?? input.droppedOrder[index + 1]);
  return beside === undefined ? DEFAULT_PIN_TAG : (input.classByKey.get(beside) ?? DEFAULT_PIN_TAG);
}

/** A drop's class, only for a thread the drop pins: a pin woken from its shelf keeps its own. */
export function pinDropTag(
  input: Parameters<typeof dropPinClass>[0] & { readonly alreadyPinned: boolean },
): PinTagSlug | undefined {
  return input.alreadyPinned ? undefined : dropPinClass(input);
}

export const PIN_CHIP_GAP = 4;
export const PIN_CHIP_FOLD_WIDTH = 32;
const PIN_CHIP_ICON_WIDTH = 24;
const PIN_CHIP_DIGIT_WIDTH = 7;
const PIN_CHIP_COUNT_GAP = 3;

/** Fixed per count, so what folds is known before layout. */
export function pinChipWidth(count: number): number {
  const label = pinChipCountLabel(count);
  return label === null
    ? PIN_CHIP_ICON_WIDTH
    : PIN_CHIP_ICON_WIDTH + PIN_CHIP_COUNT_GAP + label.length * PIN_CHIP_DIGIT_WIDTH;
}

/** How many chips show before the rest fold into one, lowest priority first; never wraps. */
export function foldPinChips(widths: ReadonlyArray<number>, available: number): number {
  const total = (count: number) =>
    widths.slice(0, count).reduce((sum, width) => sum + width, 0) +
    Math.max(0, count - 1) * PIN_CHIP_GAP;
  if (total(widths.length) <= available) return widths.length;
  let count = widths.length - 1;
  while (count > 0 && total(count) + PIN_CHIP_GAP + PIN_CHIP_FOLD_WIDTH > available) count -= 1;
  return count;
}
