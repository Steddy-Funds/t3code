import {
  T3_CODE_DARK_THEME_COLORS,
  T3_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColors,
} from "./themePalettes.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import {
  HOST_CONTEXT_CHANGED_METHOD,
  OPEN_LINK_METHOD,
  SIZE_CHANGED_METHOD,
  SHORTCUTS_METHOD,
  KEY_DOWN_METHOD,
  OPEN_IMAGE_METHOD,
  COMPOSER_FILL_METHOD,
  COMPOSER_PANEL_OPENING_CLICK_METHOD,
  COMMENT_PART_METHOD,
  COMMENT_PART_FRAGMENT_KEY,
  COMMENT_PART_LIMIT,
  COMMENT_QUOTE_LIMIT,
  THEME_FRAGMENT_KEY,
  CONTAIN_SCROLL_FRAGMENT_KEY,
  FILE_PREVIEW_SCROLL_METHOD,
  FILE_PREVIEW_RESTORE_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_RESTORED_METHOD,
  FILE_WINDOW_METHOD,
  PAGE_ENTERED_METHOD,
  PAGE_STARTED_METHOD,
  STILL_PARAM,
  STILL_THEME_PARAM,
} from "./htmlRender/protocol.ts";
import {
  base as baseCss,
  bootstrap,
  composerPanel,
  escape,
  nativeOpenImage,
  filePreviewScroll,
  still,
  stillClean,
  stillHooks,
} from "./htmlRender/assets.generated.ts";
import { collectAssistantCitations } from "./assistantCitations.ts";
import { collectComposerContextReferences } from "./composerContextReferences.ts";
import { collectComposerInlineTokens } from "./composerInlineTokens.ts";
import {
  COMPOSER_FILL_LIMIT_METHOD,
  COMPOSER_PANEL_ERROR_METHOD,
  HTML_RENDER_MAX_COMPOSER_FILL_CHARS,
  HTML_RENDER_MAX_COMPOSER_PANEL_STATE_CHARS,
  normalizeComposerFillText,
} from "./htmlRender/composerFill.ts";
import { graphemeCutIndex } from "./String.ts";

export { pagePress } from "./htmlRender/pagePress.ts";
export { stillCleaner } from "./htmlRender/stillCleaner.ts";
export { COMPOSER_FILL_METHOD, COMPOSER_PANEL_ERROR_METHOD, HTML_RENDER_MAX_COMPOSER_FILL_CHARS };

export const HTML_RENDER_TOOL_NAME = "html_render";
export const HTML_RENDER_MIN_HEIGHT = 80;
export const HTML_RENDER_MAX_HEIGHT = 2000;
// A client fits the frame to the live page up to this height. It only stops a
// page that grows with its frame, since vh units are rejected at publish.
export const HTML_RENDER_MAX_FIT_HEIGHT = 20_000;
export const HTML_RENDER_MAX_TITLE_LENGTH = 200;
export const COMPOSER_PANEL_META_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; webrtc 'block'";
export const COMPOSER_PANEL_POLICY = `${COMPOSER_PANEL_META_CSP}; sandbox allow-scripts`;
export const HTML_RENDER_COMMENT_PART_FRAGMENT = `&${COMMENT_PART_FRAGMENT_KEY}`;

export interface HtmlRenderReference {
  readonly attachmentId: string;
  readonly title: string;
  readonly height: number;
  readonly heights?: ReadonlyArray<readonly [width: number, height: number]>;
}

export const HTML_RENDER_MEASURE_WIDTHS = [320, 375, 430, 520, 640, 728, 860, 1000, 1144] as const;

export const HTML_RENDER_COLUMN_WIDTH = 728;

const MAX_MEASURED_HEIGHTS = 24;

function readMeasuredHeights(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) {
    return undefined;
  }
  const heights = value.flatMap((entry) =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    Number.isInteger(entry[0]) &&
    entry[0] >= 1 &&
    entry[0] <= 10_000 &&
    typeof entry[1] === "number" &&
    Number.isFinite(entry[1])
      ? [[entry[0] as number, clampHtmlRenderHeight(entry[1])] as const]
      : [],
  );
  return heights.length === value.length
    ? [...heights].sort((left, right) => left[0] - right[0])
    : undefined;
}

export function readHtmlRenderReference(value: unknown): HtmlRenderReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { attachmentId, title, height, heights } = value as Record<string, unknown>;
  if (
    typeof attachmentId !== "string" ||
    attachmentId.length === 0 ||
    attachmentId.length > 256 ||
    typeof title !== "string" ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  const measured = readMeasuredHeights(heights);
  return {
    attachmentId,
    title: title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH) || "HTML",
    height: clampHtmlRenderHeight(height),
    ...(measured === undefined ? {} : { heights: measured }),
  };
}

export function htmlRenderReferencesEqual(left: HtmlRenderReference, right: HtmlRenderReference) {
  return (
    left.attachmentId === right.attachmentId &&
    left.title === right.title &&
    left.height === right.height &&
    (left.heights ?? []).length === (right.heights ?? []).length &&
    (left.heights ?? []).every(
      ([width, height], index) =>
        right.heights?.[index]?.[0] === width && right.heights[index][1] === height,
    )
  );
}

// Use the taller neighboring measurement because breakpoints can select either height.
function measuredHeight(heights: NonNullable<HtmlRenderReference["heights"]>, width: number) {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width);
  if (above === -1) return heights[heights.length - 1]![1];
  const low = heights[above]![0] === width ? above : Math.max(0, above - 1);
  return Math.max(heights[low]![1], heights[above]![1]);
}

/**
 * A page even a few pixels taller than its frame scrolls inside it and takes
 * the reader's scroll, so the frame fits the page. A client that measured the
 * live page passes `contentHeight`, which wins over the agent's height: client
 * fonts often wrap the page taller than the server or agent measured it.
 */
export function htmlRenderFrameHeight(
  reference: HtmlRenderReference,
  width: number,
  contentHeight?: number,
) {
  if (contentHeight !== undefined) return fitHtmlRenderHeight(contentHeight);
  const heights = reference.heights;
  if (heights === undefined || heights.length === 0) {
    return clampHtmlRenderHeight(reference.height);
  }
  const cap =
    measuredHeight(heights, HTML_RENDER_COLUMN_WIDTH) > reference.height
      ? reference.height
      : HTML_RENDER_MAX_HEIGHT;
  return clampHtmlRenderHeight(Math.min(cap, measuredHeight(heights, width)));
}

const fitHtmlRenderHeight = (contentHeight: number) =>
  Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.ceil(contentHeight)));

export function htmlRenderFileName(title: string) {
  const name = title
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return `${name || "Page"}.html`;
}

export function clampHtmlRenderHeight(height: number): number {
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

export const HTML_RENDER_STILL_LAYOUTS: ReadonlyArray<
  readonly [appearance: ThemeAppearance, width: number]
> = [
  ["dark", HTML_RENDER_COLUMN_WIDTH],
  ["light", 340],
  ["light", HTML_RENDER_COLUMN_WIDTH],
  ["dark", 340],
  ["dark", 520],
  ["light", 520],
  ["dark", 1000],
  ["light", 1000],
];

export {
  still as HTML_RENDER_STILL_SCRIPT,
  stillClean as HTML_RENDER_STILL_CLEAN_SCRIPT,
  stillHooks as HTML_RENDER_STILL_HOOKS_SCRIPT,
};

export const HTML_RENDER_STILL_POLICY = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export {
  STILL_PARAM as HTML_RENDER_STILL_PARAM,
  STILL_THEME_PARAM as HTML_RENDER_STILL_THEME_PARAM,
};

export interface HtmlRenderStill {
  readonly drawn: ReadonlyArray<
    readonly [appearance: ThemeAppearance, width: number, copy: number]
  >;
  readonly heights: ReadonlyArray<ReadonlyArray<readonly [width: number, height: number]>>;
}

function readStillHeights(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const isSize = (size: unknown): size is number => Number.isFinite(size) && (size as number) > 0;
  return value.every((entry) => Array.isArray(entry) && isSize(entry[0]) && isSize(entry[1]))
    ? (value as ReadonlyArray<readonly [number, number]>)
    : undefined;
}

export function readHtmlRenderStill(data: unknown): HtmlRenderStill | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { drawn, heights } = data as Record<string, unknown>;
  if (!Array.isArray(drawn) || !Array.isArray(heights)) return undefined;
  const measured = heights.map(readStillHeights);
  const layouts = drawn.flatMap((entry) =>
    Array.isArray(entry) &&
    (entry[0] === "dark" || entry[0] === "light") &&
    typeof entry[1] === "number" &&
    measured[entry[2] as number] !== undefined
      ? [[entry[0], entry[1], entry[2] as number] as const]
      : [],
  );
  if (layouts.length === 0) return undefined;
  return { drawn: layouts, heights: measured.map((entry) => entry ?? []) };
}

export function htmlRenderStillFor(
  still: HtmlRenderStill,
  appearance: ThemeAppearance,
  width: number,
) {
  const inAppearance = still.drawn.filter((entry) => entry[0] === appearance);
  const layouts = [...(inAppearance.length > 0 ? inAppearance : still.drawn)].sort(
    (left, right) => left[1] - right[1],
  );
  const copy = (layouts.findLast((entry) => entry[1] <= width) ?? layouts[0]!)[2];
  return { copy, height: fitHtmlRenderHeight(measuredHeight(still.heights[copy]!, width)) };
}

export function htmlRenderStillUrl(
  src: string,
  copy: { readonly index: number; readonly theme: HtmlRenderTheme } | undefined,
): string {
  const url = `${src.split("#", 1)[0]}`;
  const index = copy === undefined ? "" : String(copy.index);
  const theme =
    copy === undefined
      ? ""
      : `&${STILL_THEME_PARAM}=${encodeURIComponent(JSON.stringify(copy.theme))}`;
  return `${url}${url.includes("?") ? "&" : "?"}${STILL_PARAM}=${index}${theme}`;
}

export const HTML_RENDER_STILL_THEME_PART = -1;

export function htmlRenderStillDocument(
  parts: ReadonlyArray<string | number>,
  pictures: ReadonlyArray<string>,
  theme: string | null,
): string {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      return part === HTML_RENDER_STILL_THEME_PART
        ? rootRule(readStillTheme(theme))
        : (pictures[part] ?? "");
    })
    .join("");
}

function readStillTheme(theme: string | null): HtmlRenderTheme {
  try {
    const { appearance, variables } = JSON.parse(theme ?? "") as Partial<HtmlRenderTheme>;
    return {
      appearance: appearance === "light" ? "light" : "dark",
      variables: Object.fromEntries(
        Object.entries(variables ?? {}).flatMap(([name, value]) =>
          /^--[a-z0-9-]+$/.test(name) ? [[name, String(value).replace(/[;{}<>]/g, "")]] : [],
        ),
      ),
    };
  } catch {
    return htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark");
  }
}

export interface HtmlRenderFonts {
  readonly sans: string;
  readonly mono: string;
}

export const HTML_RENDER_DEFAULT_FONTS: HtmlRenderFonts = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  // Concrete names only: some engines alias `ui-monospace` to the proportional UI font.
  mono: '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
};

/** Arial-metric substitutes keep measured wrapping close to client system fonts. */
export const HTML_RENDER_MEASURE_FONTS: HtmlRenderFonts = {
  sans: '"Liberation Sans", Arimo, Arial, Helvetica, sans-serif',
  mono: '"Liberation Mono", Cousine, Menlo, Consolas, monospace',
};

export interface HtmlRenderTheme {
  readonly appearance: ThemeAppearance;
  readonly variables: Readonly<Record<string, string>>;
}

const FIXED_COLORS = {
  light: {
    success: "#10b981",
    successForeground: "#047857",
    info: "#3b82f6",
    infoForeground: "#1d4ed8",
    chart: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
  },
  dark: {
    success: "#10b981",
    successForeground: "#34d399",
    info: "#3b82f6",
    infoForeground: "#60a5fa",
    chart: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
  },
} as const;

type Rgb = readonly [number, number, number];

function parseHexColor(color: string): Rgb | undefined {
  if (!/^#[0-9a-f]{6}$/iu.test(color)) return undefined;
  const channel = (offset: number) => Number.parseInt(color.slice(offset, offset + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const scaled = value / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Moves `color` toward white or black until lines drawn with it reach WCAG's 3:1 on `background`. */
function graphicColorOn(color: string, background: string): string {
  const ink = parseHexColor(color);
  const paper = parseHexColor(background);
  if (ink === undefined || paper === undefined || contrastRatio(ink, paper) >= 3) return color;
  const target = contrastRatio([255, 255, 255], paper) >= contrastRatio([0, 0, 0], paper) ? 255 : 0;
  let mixed = ink;
  for (let step = 1; step <= 20 && contrastRatio(mixed, paper) < 3; step += 1) {
    const toward = (value: number) => Math.round(value + ((target - value) * step) / 20);
    mixed = [toward(ink[0]), toward(ink[1]), toward(ink[2])];
  }
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

/** Uses app tokens, except --accent is the brand color rather than a neutral hover surface. */
export function htmlRenderTheme(
  colors: ThemeColors,
  appearance: ThemeAppearance,
  fonts: HtmlRenderFonts = HTML_RENDER_DEFAULT_FONTS,
): HtmlRenderTheme {
  const fixed = FIXED_COLORS[appearance];
  const accent = graphicColorOn(colors.accent, colors.canvas);
  return {
    appearance,
    variables: {
      "--background": colors.canvas,
      "--foreground": colors.text,
      "--muted": colors.muted,
      "--muted-foreground": colors.mutedForeground,
      "--card": colors.surface,
      "--card-foreground": colors.text,
      "--popover": colors.surfaceOverlay,
      "--popover-foreground": colors.text,
      "--secondary": colors.secondary,
      "--secondary-foreground": colors.secondaryForeground,
      "--border": colors.border,
      "--input": colors.input,
      "--ring": colors.focus,
      "--primary": colors.messageAction,
      "--primary-foreground": colors.messageActionForeground,
      "--accent": accent,
      "--accent-foreground": colors.accentForeground,
      "--accent-surface": colors.accentSurface,
      "--accent-surface-foreground": colors.accentSurfaceForeground,
      "--destructive": colors.error,
      "--destructive-foreground": colors.errorForeground,
      "--destructive-surface": colors.errorSurface,
      "--warning": colors.warning,
      "--warning-foreground": colors.warningForeground,
      "--warning-surface": colors.warningSurface,
      "--success": fixed.success,
      "--success-foreground": fixed.successForeground,
      "--info": fixed.info,
      "--info-foreground": fixed.infoForeground,
      "--code-background": colors.codeBackground,
      "--code-foreground": colors.codeForeground,
      "--chart-1": accent,
      ...Object.fromEntries(fixed.chart.map((color, index) => [`--chart-${index + 2}`, color])),
      "--radius": "0.625rem",
      "--font-sans": fonts.sans,
      "--font-mono": fonts.mono,
    },
  };
}

export const HTML_RENDER_THEME_GUIDE = [
  "Use theme CSS variables on :root, not fixed colors:",
  "--background, --foreground, --muted, --card, --popover, --secondary, --border, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background",
  "(most have a matching -foreground; accent, destructive, and warning also have -surface),",
  "--chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
  "The base sheet sets background, text, and font.",
].join(" ");

export const HTML_RENDER_LAYOUT_GUIDE = [
  `Frame width is reply width (${HTML_RENDER_COLUMN_WIDTH}px desktop, ~360px phones), on the thread background.`,
  "Leave html, body, and the outer element with no background color, no outer card, border, banner title, or side padding. This wins over any rule that sets a page background.",
  "T3 adds an overridable 8px html gutter for selection rings and shadows. Use fluid widths; wrap wide tables in overflow-x:auto divs.",
  "A box that needs its own background gets 16px padding and var(--radius) corners. Give charts fixed pixel heights.",
  "Let content set height; vh or height:100% on html/body is rejected or loops.",
].join(" ");

export const HTML_RENDER_FULLSCREEN_PARAM = "t3-fullscreen";

// Served with the fullscreen document so previously published pages get the bridge too.
export const HTML_RENDER_ESCAPE_SCRIPT = `<script>${escape}</script>`;

export function readHtmlRenderContentHeight(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SIZE_CHANGED_METHOD) return undefined;
  const height =
    typeof params === "object" && params !== null
      ? (params as { height?: unknown }).height
      : undefined;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

/**
 * A page that sizes itself from its frame's height can chase the frame forever and shake the
 * thread. Once reported heights change direction several times within a second, the frame holds
 * the taller of the last two for the rest of the page's life.
 */
export function htmlRenderHeightFollower() {
  let previous: number | undefined;
  let direction = 0;
  let flips: number[] = [];
  let held: number | undefined;
  return (reported: number, now: number): number => {
    if (held !== undefined) return held;
    // Flips count as the frame shows them, so a page past the fit cap is never held.
    const height = fitHtmlRenderHeight(reported);
    const next = previous === undefined ? 0 : Math.sign(height - previous);
    if (next !== 0 && next === -direction) {
      flips = [...flips.filter((at) => now - at < 1000), now];
      if (flips.length >= 4) held = Math.max(height, previous ?? height);
    }
    if (next !== 0) direction = next;
    previous = height;
    return held ?? height;
  };
}

export function readHtmlRenderLinkRequest(data: unknown):
  | {
      readonly id: string | number;
      readonly url: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, id, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_LINK_METHOD) return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { url, metaKey, ctrlKey } = params as Record<string, unknown>;
  return typeof url === "string" && /^https?:\/\//i.test(url)
    ? { id, url, metaKey: metaKey === true, ctrlKey: ctrlKey === true }
    : undefined;
}

interface HtmlRenderImage {
  readonly src: string;
  readonly name: string;
}

function isHtmlRenderImageSource(src: string): boolean {
  if (/^https?:\/\//i.test(src)) return true;
  if (!/^data:/i.test(src)) return false;
  const end = src.search(/[;,]/);
  if (end < 0) return false;
  // Browsers sniff the bytes of untyped or generic data URLs, so the page renders them.
  const mimeType = src.slice(5, end).trim().toLowerCase();
  return mimeType.startsWith("image/") || mimeType === "" || GENERIC_MIME_TYPES.has(mimeType);
}

function readHtmlRenderImage(src: unknown, name: unknown): HtmlRenderImage | undefined {
  if (typeof src !== "string" || !isHtmlRenderImageSource(src)) return undefined;
  const trimmed = typeof name === "string" ? name.trim() : "";
  // The page sends any alt text; never end the label inside a grapheme cluster.
  const label = cutGraphemeText(trimmed, HTML_RENDER_MAX_TITLE_LENGTH);
  return { src, name: label || "Image" };
}

/**
 * Published local images arrive as `data:image/` URLs. `images` and `index` carry the
 * page's other images; a page bootstrapped by an older server sends only `src` and `name`.
 */
export function readHtmlRenderImageRequest(
  data: unknown,
): { readonly images: ReadonlyArray<HtmlRenderImage>; readonly index: number } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_IMAGE_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { src, name, images, index } = params as Record<string, unknown>;
  const clicked = readHtmlRenderImage(src, name);
  if (clicked === undefined) return undefined;
  const gallery: HtmlRenderImage[] = [];
  let at = -1;
  if (Array.isArray(images)) {
    images.forEach((entry: unknown, position) => {
      if (typeof entry !== "object" || entry === null) return;
      const image = readHtmlRenderImage(
        (entry as Record<string, unknown>).src,
        (entry as Record<string, unknown>).name,
      );
      if (image === undefined) return;
      if (position === index) at = gallery.length;
      gallery.push(image);
    });
  }
  return at >= 0 && gallery[at]?.src === clicked.src
    ? { images: gallery, index: at }
    : { images: [clicked], index: 0 };
}

export type HtmlRenderComposerFillResult =
  | { readonly status: "accepted"; readonly text: string; readonly state?: string }
  | { readonly status: "refused" };

export function readHtmlRenderComposerFillResult(
  data: unknown,
): HtmlRenderComposerFillResult | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== COMPOSER_FILL_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { text, state } = params as Record<string, unknown>;
  if (typeof text !== "string") return undefined;
  const normalized = normalizeComposerFillText(text);
  if (normalized.status === "refused") return normalized;
  const defused = normalized.text;
  if (
    collectAssistantCitations(defused).length > 0 ||
    collectComposerContextReferences(defused).length > 0 ||
    collectComposerInlineTokens(`${defused} `).length > 0
  ) {
    return { status: "refused" };
  }
  return typeof state === "string" && state.length <= HTML_RENDER_MAX_COMPOSER_PANEL_STATE_CHARS
    ? { status: "accepted", text: defused, state }
    : { status: "accepted", text: defused };
}

export function readHtmlRenderComposerFill(data: unknown): string | undefined {
  const result = readHtmlRenderComposerFillResult(data);
  return result?.status === "accepted" ? result.text : undefined;
}

export interface HtmlRenderCommentPart {
  readonly part: string;
  readonly quote?: string | undefined;
}

function cutGraphemeText(text: string, maxUnits: number): string {
  const characters = Array.from(text);
  let end = 0;
  for (let units = 0; end < characters.length; end++) {
    units += characters[end]!.length;
    if (units > maxUnits) break;
  }
  return characters.slice(0, graphemeCutIndex(characters, end)).join("");
}

export function readHtmlRenderCommentPart(data: unknown): HtmlRenderCommentPart | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== COMMENT_PART_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { part, quote } = params as Record<string, unknown>;
  if (typeof part !== "string" || part.length > 2 * COMMENT_PART_LIMIT || part.includes("\0"))
    return undefined;
  const name = cutGraphemeText(part.replace(/\s+/g, " ").trim(), COMMENT_PART_LIMIT).trimEnd();
  if (name.length === 0) return undefined;
  if (quote === undefined) return { part: name };
  if (typeof quote !== "string" || quote.length > 2 * COMMENT_QUOTE_LIMIT || quote.includes("\0"))
    return undefined;
  const excerpt = cutGraphemeText(quote.replace(/\s+/g, " ").trim(), COMMENT_QUOTE_LIMIT).trimEnd();
  return excerpt.length > 0 ? { part: name, quote: excerpt } : { part: name };
}

export function readHtmlRenderKeyDown(data: unknown):
  | {
      readonly key: string;
      readonly code: string;
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
      readonly shiftKey: boolean;
      readonly altKey: boolean;
      readonly repeat: boolean;
    }
  | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== KEY_DOWN_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { key, code, metaKey, ctrlKey, shiftKey, altKey, repeat } = params as Record<
    string,
    unknown
  >;
  if (typeof key !== "string" || typeof code !== "string") return undefined;
  return {
    key,
    code,
    metaKey: metaKey === true,
    ctrlKey: ctrlKey === true,
    shiftKey: shiftKey === true,
    altKey: altKey === true,
    repeat: repeat === true,
  };
}

export interface HtmlRenderShortcut {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

export function htmlRenderShortcutsMessage(
  shortcuts: ReadonlyArray<HtmlRenderShortcut>,
  blocked: ReadonlyArray<HtmlRenderShortcut>,
) {
  return { jsonrpc: "2.0", method: SHORTCUTS_METHOD, params: { shortcuts, blocked } } as const;
}

export function htmlRenderResult(id: string | number) {
  return { jsonrpc: "2.0", id, result: {} } as const;
}

export function htmlRenderThemeFragment(theme: HtmlRenderTheme): string {
  return `#${THEME_FRAGMENT_KEY}=${encodeURIComponent(JSON.stringify(theme))}`;
}

export function isHtmlRenderComposerPanelError(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).jsonrpc === "2.0" &&
    (data as Record<string, unknown>).method === COMPOSER_PANEL_ERROR_METHOD
  );
}

function composerPanelRelayFrameSource(src: string): string {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return "'none'";
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname === "" ||
    url.pathname.endsWith("/")
  ) {
    return "'none'";
  }
  const path = url.pathname.replaceAll(";", "%3B").replaceAll(",", "%2C").replaceAll("'", "%27");
  if (/[\s'"<>]/.test(path)) return "'none'";
  const pathComparedUndecodedByFirefox = path.replaceAll("%", "%25");
  return [...new Set([path, pathComparedUndecodedByFirefox])]
    .map((each) => `${url.origin}${each}`)
    .join(" ");
}

export function composerPanelRelayCsp(src: string): string {
  const frameSrc = composerPanelRelayFrameSource(src);
  return `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${frameSrc}; child-src ${frameSrc}; form-action 'none'; object-src 'none'; base-uri 'none'; webrtc 'block'`;
}

export function htmlRenderComposerFillLimitMessage(maxChars: number) {
  return {
    jsonrpc: "2.0",
    method: COMPOSER_FILL_LIMIT_METHOD,
    params: { maxChars },
  } as const;
}

export interface ComposerPanelOpeningClick {
  readonly x: number;
  readonly y: number;
  readonly scrollTop: number;
  readonly at: number;
  readonly place: string;
  readonly placeApartFromPicks: string;
}

const OPENING_CLICK_LASTS_MS = 3_000;
const OPENING_FILL_LASTS_MS = 1_500;
const POINTER_WAITS_AT_MOST_MS = 250;

export function composerPanelRelayDocument(
  src: string,
  options?: {
    readonly secret?: string;
    readonly title?: string;
    readonly appearance?: ThemeAppearance;
    readonly maxFillChars?: number;
    readonly openingClick?: ComposerPanelOpeningClick;
    readonly state?: string;
  },
): string {
  const scriptValue = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
  const cspAttr = composerPanelRelayCsp(src).replaceAll("&", "&amp;");
  const secret = options?.secret ?? null;
  const title = options?.title ?? "";
  const state = options?.state ?? "";
  const initialFillLimit =
    options?.maxFillChars !== undefined
      ? htmlRenderComposerFillLimitMessage(options.maxFillChars)
      : null;
  const openingClick =
    options?.openingClick === undefined
      ? null
      : {
          jsonrpc: "2.0",
          method: COMPOSER_PANEL_OPENING_CLICK_METHOD,
          params: options.openingClick,
        };
  const scheme =
    options?.appearance === "light"
      ? "light"
      : options?.appearance === "dark"
        ? "dark"
        : "light dark";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${cspAttr}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="${scheme}">
<style>:root{color-scheme:${scheme}}html,body,iframe{margin:0;border:0;display:block;width:100%;height:100%;overflow:hidden;background:transparent}</style></head>
<body><script>(function(){
const frame=document.createElement("iframe"),secret=${scriptValue(secret)};
const openingClick=${scriptValue(openingClick)};
let ready=false,loaded=false,live=true,theme=null,openingFill=false,fillLimit=${scriptValue(initialFillLimit)};
function takeOpeningFill(){const allowed=openingFill;openingFill=false;return allowed}
function takeThePointer(){frame.style.pointerEvents=""}
if(openingClick){
frame.style.pointerEvents="none";
setTimeout(takeThePointer,openingClick.params.at+${OPENING_CLICK_LASTS_MS}-Date.now());
}
function passOpeningClickOn(){
if(!openingClick)return;
if(!live||!frame.contentWindow||Date.now()-openingClick.params.at>${OPENING_CLICK_LASTS_MS}){takeThePointer();return}
if(!document.hasFocus()){setTimeout(passOpeningClickOn,16);return}
frame.focus();
openingFill=true;
setTimeout(()=>{openingFill=false},${OPENING_FILL_LASTS_MS});
frame.contentWindow.postMessage(openingClick,"*");
}
function setScheme(m){const s=m?.params?.theme;if((s==="light"||s==="dark")&&document.documentElement?.style)document.documentElement.style.colorScheme=s}
function send(message){
if(secret!==null){window.ReactNativeWebView.postMessage(JSON.stringify({secret,message}));return}
if(message!==null&&window.parent&&window.parent!==window)window.parent.postMessage(message,"*");
}
function fail(){
if(!live)return;
live=false;
frame.remove&&frame.remove();
send(secret!==null?null:{jsonrpc:"2.0",method:${scriptValue(COMPOSER_PANEL_ERROR_METHOD)}});
}
window.t3PostTheme=function(m){theme=m;setScheme(m);if(loaded&&live&&frame.contentWindow)frame.contentWindow.postMessage(m,"*")};
window.t3PostFillLimit=function(m){fillLimit=m;if(loaded&&live&&frame.contentWindow)frame.contentWindow.postMessage(m,"*")};
document.addEventListener&&document.addEventListener("securitypolicyviolation",fail);
frame.addEventListener("error",fail);
frame.addEventListener("load",()=>{
  if(loaded){fail();return}
  loaded=true;
  if(theme&&frame.contentWindow)frame.contentWindow.postMessage(theme,"*");
  if(fillLimit&&frame.contentWindow)frame.contentWindow.postMessage(fillLimit,"*");
  if(openingClick)setTimeout(takeThePointer,${POINTER_WAITS_AT_MOST_MS});
  passOpeningClickOn();
  if(!ready)setTimeout(()=>{if(!ready)fail()},1500);
});
window.addEventListener("message",e=>{
  if(secret===null&&e.source===window.parent&&e.data?.jsonrpc==="2.0"){
    if(e.data.method===${scriptValue(HOST_CONTEXT_CHANGED_METHOD)}){
      theme=e.data;
      setScheme(theme);
      if(loaded&&live&&frame.contentWindow)frame.contentWindow.postMessage(theme,"*");
      return;
    }
    if(e.data.method===${scriptValue(PAGE_ENTERED_METHOD)}){
      if(!live||!frame.contentWindow)return;
      if(document.activeElement!==frame)frame.focus();
      frame.contentWindow.focus();
      frame.contentWindow.postMessage(e.data,"*");
      return;
    }
    if(e.data.method===${scriptValue(COMPOSER_FILL_LIMIT_METHOD)}){
      fillLimit=e.data;
      if(loaded&&live&&frame.contentWindow)frame.contentWindow.postMessage(fillLimit,"*");
      return;
    }
  }
  if(!live||e.source!==frame.contentWindow||e.data?.jsonrpc!=="2.0")return;
  if(e.data.method===${scriptValue(SIZE_CHANGED_METHOD)}){
    ready=true;
    if(secret===null&&typeof e.data.params?.height==="number"&&Number.isFinite(e.data.params.height)&&e.data.params.height>0){
      send({jsonrpc:"2.0",method:${scriptValue(SIZE_CHANGED_METHOD)},params:{height:e.data.params.height}});
    }
    return;
  }
  if(e.data.method===${scriptValue(COMPOSER_PANEL_OPENING_CLICK_METHOD)}){takeThePointer();return}
  if(e.data.method===${scriptValue(PAGE_STARTED_METHOD)}){if(secret===null)send(${scriptValue({ jsonrpc: "2.0", method: PAGE_STARTED_METHOD })});return}
  if(e.data.method===${scriptValue(FILE_WINDOW_METHOD)}){
    if(secret===null)window.parent.postMessage({jsonrpc:"2.0",method:e.data.method},"*",[...e.ports]);
    else e.ports[0]?.postMessage(null);
    return;
  }
  if(e.data.method!==${scriptValue(COMPOSER_FILL_METHOD)}||!(document.activeElement===frame&&navigator.userActivation?.isActive||takeOpeningFill()))return;
  if(typeof e.data.params?.text==="string")send({jsonrpc:"2.0",method:e.data.method,params:{text:e.data.params.text,state:e.data.params.state}});
});
frame.setAttribute("sandbox","allow-scripts");
frame.setAttribute("referrerpolicy","no-referrer");
if(${scriptValue(title)})frame.setAttribute("title",${scriptValue(title)});
frame.name=${scriptValue(state)};
frame.src=${scriptValue(src)};
document.body.append(frame);
})();</script></body></html>`;
}

/** Appended after the theme fragment for a frame whose page must not scroll the host. */
export const HTML_RENDER_CONTAIN_SCROLL_FRAGMENT = `&${CONTAIN_SCROLL_FRAGMENT_KEY}`;

export function htmlRenderThemeMessage(theme: HtmlRenderTheme) {
  return {
    jsonrpc: "2.0",
    method: HOST_CONTEXT_CHANGED_METHOD,
    params: { theme: theme.appearance, styles: { variables: theme.variables } },
  } as const;
}

function rootRule(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

/**
 * A native WebView loads the render as its top page, where the bootstrap's frame bridge stays off.
 * Inject this there and read its messages with `readHtmlRenderImageRequest`.
 */
export const HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT = `${nativeOpenImage}true;`;

// The tag patterns below stop at the next `<` outside a quoted value, so matching stays linear in
// the length of the document.
function hasViewportMeta(markup: string): boolean {
  for (const [, attrs = ""] of markup.matchAll(/<meta(?=[\s/])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    for (const [, attrName, doubleQuoted, singleQuoted, unquoted] of attrs.matchAll(
      /([^\s"'/<=>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      if (attrName?.toLowerCase() === "name") {
        const value = doubleQuoted ?? singleQuoted ?? unquoted;
        if (value?.toLowerCase() === "viewport") return true;
        break;
      }
    }
  }
  return false;
}

function bootstrapMarkup(markup: string, options?: { readonly composerPanel?: boolean }): string {
  const dark = htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark");
  const light = htmlRenderTheme(T3_CODE_LIGHT_THEME_COLORS, "light");
  const defaultCss = `${rootRule(dark)}@media (prefers-color-scheme: light){${rootRule(light)}}`;
  return [
    /<meta\s[^<>]*charset/i.test(markup.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    options?.composerPanel
      ? `<meta http-equiv="Content-Security-Policy" content="${COMPOSER_PANEL_META_CSP}">`
      : "",
    hasViewportMeta(markup)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="t3-theme">${defaultCss}</style>`,
    `<style>${baseCss}</style>`,
    `<script>${bootstrap}</script>`,
    options?.composerPanel ? `<script>${composerPanel}</script>` : "",
  ].join("");
}

const blankStartTagAttributes = (scan: string) =>
  scan.replace(/<[a-z](?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gi, (tag) =>
    tag.replace(/"[^"]*(?:"|$)|'[^']*(?:'|$)/g, (quoted) =>
      quoted.length >= 2 && quoted.endsWith(quoted[0]!)
        ? quoted[0] + " ".repeat(quoted.length - 2) + quoted[0]
        : quoted[0] + " ".repeat(quoted.length - 1),
    ),
  );

// Blank inert content without shifting offsets so it cannot receive the bootstrap.
const blankNonMarkup = (html: string) => {
  const scan = html.replace(
    /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let at = 0;
  for (const match of scan.matchAll(/<(\/?)template(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gi)) {
    if (!match[1]) {
      if (depth++ === 0) start = match.index;
    } else if (depth > 0 && --depth === 0) {
      const end = match.index + match[0].length;
      parts.push(scan.slice(at, start), " ".repeat(end - start));
      at = end;
    }
  }
  if (depth > 0) {
    parts.push(scan.slice(at, start), " ".repeat(scan.length - start));
    at = scan.length;
  }
  parts.push(scan.slice(at));
  return parts.join("");
};

export function injectHtmlRenderBootstrap(
  html: string,
  options?: { readonly composerPanel?: boolean },
): string {
  const scan = blankNonMarkup(html);
  const markup = bootstrapMarkup(scan, options);
  const headScan = options?.composerPanel ? blankStartTagAttributes(scan) : scan;
  const headOpen = /<head(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(headScan);
  const firstContent = options?.composerPanel
    ? /<(?!html(?=[\s/>])|head(?=[\s/>]))[a-z]/i.exec(
        html.replace(/<!--(?:-?>|[\s\S]*?(?:--!?>|$))/g, (match) => " ".repeat(match.length)),
      )
    : null;
  if (headOpen && (firstContent === null || headOpen.index < firstContent.index)) {
    const at = headOpen.index + headOpen[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const htmlOpen = /<html(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?>/i.exec(headScan);
  if (htmlOpen && (firstContent === null || htmlOpen.index < firstContent.index)) {
    const at = htmlOpen.index + htmlOpen[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}

export interface FilePreviewScroll {
  readonly x: number;
  readonly y: number;
}

/**
 * Appended after a served workspace page so it lands at the end of the body without changing
 * the doctype. A preview frame is an opaque origin, so only the page can report and restore its
 * scroll position across the reload that follows each workspace change.
 */
export const FILE_PREVIEW_SCROLL_SCRIPT = `<script>${filePreviewScroll}</script>`;

export function readFilePreviewScroll(data: unknown): FilePreviewScroll | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== FILE_PREVIEW_SCROLL_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { x, y } = params as Record<string, unknown>;
  return typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)
    ? { x, y }
    : undefined;
}

export function isFilePreviewScrollRestored(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).jsonrpc === "2.0" &&
    (data as Record<string, unknown>).method === FILE_PREVIEW_SCROLL_RESTORED_METHOD
  );
}

export function asksForFileWindow(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).jsonrpc === "2.0" &&
    (data as Record<string, unknown>).method === FILE_WINDOW_METHOD
  );
}

export function saysPageStarted(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).jsonrpc === "2.0" &&
    (data as Record<string, unknown>).method === PAGE_STARTED_METHOD
  );
}

export const PAGE_ENTERED_MESSAGE = { jsonrpc: "2.0", method: PAGE_ENTERED_METHOD } as const;

export function filePreviewRestoreScrollMessage(scroll: FilePreviewScroll) {
  return {
    jsonrpc: "2.0",
    method: FILE_PREVIEW_RESTORE_SCROLL_METHOD,
    params: { x: scroll.x, y: scroll.y },
  } as const;
}
