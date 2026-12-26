import { HTML_RENDER_MAX_COMPOSER_FILL_CHARS } from "./protocol.ts";

export type ComposerFillNormalizationResult =
  | { readonly status: "accepted"; readonly text: string }
  | { readonly status: "refused" };

const HIDDEN_CHARACTERS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0D\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]/gu;

const isEmojiPart = (codePoint: number | undefined) =>
  codePoint !== undefined &&
  ((codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x2190 && codePoint <= 0x2bff) ||
    codePoint === 0xfe0f);

const BLANK_CHAR = /[\s\u180E\u2800]/;
const COMPOSER_FILL_BLANK_LINE = /^(?:[^\S\n]|[\u180E\u2800\uFE0E\uFE0F\u200D])*$/;
const INLINE_BLANK_RUN = /(?:[^\S\n]|[\u180E\u2800])+/g;
const OPENING_FENCE = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const CODE_FENCE_LANGUAGE = /^[A-Za-z0-9_+#.-]{1,14}$/;
const REFUSED_CHIP_SYNTAX =
  /\[[^[\]\n]*\]\(\s*(?:t3-citation|t3-context):|\b[A-Za-z_][A-Za-z0-9_]{0,63} \(saved in `[^`\r\n]+[\\/]secrets[\\/]files[\\/][0-9a-f]{32}`; read it inside commands and never print it\)/i;

const SCRIPT_PUNCTUATION_SOURCE = String.raw`(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]`;
const MAX_FILE_LINK_LABEL_LENGTH = 512;
const FILE_LINK_TRAILING_CHARS = String.raw`*~)\x22\x27«“‘‹.,!?;:…’”»›`;
const FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:^|\\s|${SCRIPT_PUNCTUATION_SOURCE})[(*~\\x22\\x27“‘«»„‚‹›]*)\\[((?:\\\\.|&#9[13];|&(?!#9[13];)|[^[\\]\\\\&]){0,${MAX_FILE_LINK_LABEL_LENGTH}})\\]\\(`,
  "gu",
);
const FILE_LINK_DESTINATION_REGEX = new RegExp(
  `([^)\\s]+)\\)(?=[${FILE_LINK_TRAILING_CHARS}]*(?:\\s|${SCRIPT_PUNCTUATION_SOURCE}))`,
  "uy",
);
const FILE_LINK_DESTINATION_RUN_REGEX = /[^)\s]*/y;
const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;

function stripHiddenCharacters(raw: string): {
  readonly text: string;
  readonly hiddenCharacters: number;
} {
  let hiddenCharacters = 0;
  const withoutHidden = Array.from(
    raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(HIDDEN_CHARACTERS, () => {
      hiddenCharacters += 1;
      return "";
    }),
  );
  const withoutStraySelectors: string[] = [];
  for (const character of withoutHidden) {
    if (character === "\uFE0E" || character === "\uFE0F") {
      const previous = withoutStraySelectors[withoutStraySelectors.length - 1];
      if (
        previous === undefined ||
        BLANK_CHAR.test(previous) ||
        previous === "\u200D" ||
        previous === "\uFE0E" ||
        previous === "\uFE0F"
      ) {
        hiddenCharacters += 1;
        continue;
      }
    }
    withoutStraySelectors.push(character);
  }
  const text = withoutStraySelectors
    .filter((character, index) => {
      if (character !== "\u200D") return true;
      const kept =
        isEmojiPart(withoutStraySelectors[index - 1]?.codePointAt(0)) &&
        isEmojiPart(withoutStraySelectors[index + 1]?.codePointAt(0));
      if (!kept) hiddenCharacters += 1;
      return kept;
    })
    .join("");
  return { text, hiddenCharacters };
}

function collapseBlankLinesAndRuns(text: string): string {
  const collapsed = text
    .split("\n")
    .map((line) => {
      if (COMPOSER_FILL_BLANK_LINE.test(line)) return "";
      return line.replace(INLINE_BLANK_RUN, (run, offset: number) => {
        if (/^ +$/.test(run)) {
          if (offset === 0) return run.length > 4 ? "    " : run;
          return run.length > 2 ? " " : run;
        }
        return run.length > 2 ? " " : run;
      });
    })
    .join("\n")
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return collapsed.includes("\n") ? collapsed : collapsed.trimStart();
}

function trimCodeFenceInfoStrings(text: string): string {
  let openFence: { readonly char: string; readonly length: number } | null = null;
  return text
    .split("\n")
    .map((line) => {
      if (openFence !== null) {
        const close = CLOSING_FENCE.exec(line);
        if (close && close[1]![0] === openFence.char && close[1]!.length >= openFence.length) {
          openFence = null;
        }
        return line;
      }
      const open = OPENING_FENCE.exec(line);
      if (!open) return line;
      const indent = open[1]!;
      const fence = open[2]!;
      const info = open[3]!;
      if (fence.startsWith("`") && info.includes("`")) return line;
      openFence = { char: fence[0]!, length: fence.length };
      const firstWord = info.trim().split(/[\s\u180E\u2800]+/, 1)[0] ?? "";
      const language = CODE_FENCE_LANGUAGE.test(firstWord) ? firstWord : "";
      return `${indent}${fence}${language}`;
    })
    .join("\n");
}

function hasMarkdownFileLinkMention(text: string): boolean {
  if (!text.includes("](")) return false;
  const padded = `${text} `;
  const open = new RegExp(FILE_LINK_OPEN_REGEX);
  let failedThrough = -1;
  for (let match = open.exec(padded); match; match = open.exec(padded)) {
    const destinationStart = match.index + match[0].length;
    FILE_LINK_DESTINATION_REGEX.lastIndex = destinationStart;
    const destination =
      destinationStart > failedThrough ? FILE_LINK_DESTINATION_REGEX.exec(padded) : null;
    if (!destination) {
      if (destinationStart > failedThrough) {
        FILE_LINK_DESTINATION_RUN_REGEX.lastIndex = destinationStart;
        FILE_LINK_DESTINATION_RUN_REGEX.exec(padded);
        failedThrough = FILE_LINK_DESTINATION_RUN_REGEX.lastIndex;
      }
      open.lastIndex = match.index + 1;
      continue;
    }
    open.lastIndex = FILE_LINK_DESTINATION_REGEX.lastIndex;
    const encodedPath = destination[1] ?? "";
    if (encodedPath.startsWith("//")) continue;
    let path = encodedPath;
    try {
      path = decodeURIComponent(encodedPath);
    } catch {}
    if (!path) continue;
    const hasExternalScheme = URI_SCHEME_REGEX.test(path) && !WINDOWS_DRIVE_PATH_REGEX.test(path);
    if (hasExternalScheme) continue;
    const label = (match[2] ?? "").replace(
      /\\(.)|&#9(1|3);/g,
      (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
    );
    const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    const basename = separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
    if (label === basename) return true;
  }
  return false;
}

export function normalizeComposerFillText(raw: string): ComposerFillNormalizationResult {
  if (raw.length > HTML_RENDER_MAX_COMPOSER_FILL_CHARS || raw.includes("\0")) {
    return { status: "refused" };
  }
  const stripped = stripHiddenCharacters(raw);
  const collapsed = collapseBlankLinesAndRuns(stripped.text);
  if (collapsed === "" && stripped.hiddenCharacters > 0) {
    return { status: "refused" };
  }
  const normalized = trimCodeFenceInfoStrings(collapsed);
  if (REFUSED_CHIP_SYNTAX.test(normalized) || hasMarkdownFileLinkMention(normalized)) {
    return { status: "refused" };
  }
  return { status: "accepted", text: normalized };
}

export function isComposerFillAllowed(raw: unknown): boolean {
  return typeof raw === "string" && normalizeComposerFillText(raw).status === "accepted";
}
