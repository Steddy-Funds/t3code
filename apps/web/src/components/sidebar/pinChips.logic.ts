import type { PinChip } from "@t3tools/client-runtime/state/pin-chips";
import { DEFAULT_PIN_TAG, type PinTagSlug } from "@t3tools/contracts";

/**
 * Chips whose rows are only the pinned rows this sidebar lists (its project scope, and its
 * config-loaded snooze gate), so the default tab and auto-add follow what can be drawn.
 */
export function narrowPinChipRows<C extends Pick<PinChip, "rows">>(
  chips: ReadonlyArray<C>,
  listedKeys: ReadonlySet<string>,
): ReadonlyArray<C> {
  let changed = false;
  const narrowed = chips.map((chip) => {
    const rows = chip.rows.filter((key) => listedKeys.has(key));
    if (rows.length === chip.rows.length) return chip;
    changed = true;
    return { ...chip, rows };
  });
  return changed ? narrowed : chips;
}

/** Each chip member's class, keyed by its scoped thread key. */
export function pinClassByThreadKey(
  chips: ReadonlyArray<Pick<PinChip, "slug" | "members">>,
): ReadonlyMap<string, PinTagSlug> {
  const classes = new Map<string, PinTagSlug>();
  for (const chip of chips) {
    for (const key of chip.members) classes.set(key, chip.slug);
  }
  return classes;
}

/**
 * The pinned rows the shown chips let through, in order. The open thread's row stays, as every
 * collapsed shelf keeps it, and so does a row no chip holds yet (a drop the server has not echoed).
 */
export function filterPinnedRowsByChips<T>(
  rows: ReadonlyArray<T>,
  keyOf: (row: T) => string,
  classByKey: ReadonlyMap<string, PinTagSlug>,
  shown: ReadonlyArray<PinTagSlug>,
  routeKey: string | null,
): ReadonlyArray<T> {
  const filtered = rows.filter((row) => {
    const key = keyOf(row);
    const slug = classByKey.get(key);
    return slug === undefined || shown.includes(slug) || key === routeKey;
  });
  return filtered.length === rows.length ? rows : filtered;
}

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

/**
 * What the user picked after they pin a thread as `slug`, so it never drops out of sight: the
 * shown set plus the class. Nothing picked yet is fixed too, since the default can move.
 * Null when there is nothing to write.
 */
export function revealPinClass(
  picked: ReadonlyArray<PinTagSlug> | null,
  shown: ReadonlyArray<PinTagSlug>,
  slug: PinTagSlug,
): ReadonlyArray<PinTagSlug> | null {
  if (shown.includes(slug)) return picked === null ? shown : null;
  return [...shown, slug];
}

export const PIN_CHIP_GAP = 4;
export const PIN_CHIP_FOLD_WIDTH = 32;
const PIN_CHIP_ICON_WIDTH = 24;
const PIN_CHIP_DIGIT_WIDTH = 7;
const PIN_CHIP_COUNT_GAP = 3;

/** Past 99 the chip shows `99+`; zero shows the icon alone. */
export function pinChipCountLabel(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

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

/** An attention-count chip with someone waiting is the one filled state. */
export function pinChipFilled(chip: Pick<PinChip, "definition" | "shown">): boolean {
  return chip.definition.countMode === "attention" && chip.shown > 0;
}
