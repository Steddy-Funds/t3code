interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const COLUMN_ZERO_OPENING_FENCE = /^(`{3,}|~{3,})([^\n]*)$/;
const COLUMN_ZERO_CLOSING_FENCE = /^(`{3,}|~{3,})[ \t]*\r?$/;
// Keep in sync with packages/client-runtime/src/composerEditor/richText.ts HTML_OPEN_TAG.
const HTML_OPEN_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y;

function insideExcluded(offset: number, excluded: ReadonlyArray<TextSpan>): TextSpan | undefined {
  for (const span of excluded) {
    if (offset < span.start) return undefined;
    if (offset < span.end) return span;
  }
  return undefined;
}

/**
 * Source ranges of column-0 fenced code bodies and single-line backtick code spans,
 * skipping fences and backticks inside `excluded` (parser math ranges) or, when
 * omitted, inside closed `$$…$$` / `\[…\]` blocks.
 */
export function composerCodeRanges(
  text: string,
  excluded?: ReadonlyArray<TextSpan>,
): ReadonlyArray<TextSpan> {
  if (!text.includes("`") && !text.includes("~")) return [];
  const spans: TextSpan[] = [];
  let openFence: { readonly char: string; readonly length: number } | null = null;
  const mathState = { doubleDollar: false, bracket: false };
  const lines = text.split("\n");
  let lineStart = 0;

  for (const line of lines) {
    const lineEnd = lineStart + line.length;
    if (openFence !== null) {
      const close = COLUMN_ZERO_CLOSING_FENCE.exec(line);
      if (close && close[1]![0] === openFence.char && close[1]!.length >= openFence.length) {
        openFence = null;
      } else if (line.length > 0) {
        spans.push({ start: lineStart, end: lineEnd });
      }
      lineStart = lineEnd + 1;
      continue;
    }

    const blockedAtStart = excluded
      ? insideExcluded(lineStart, excluded) !== undefined
      : mathState.doubleDollar || mathState.bracket;
    if (!blockedAtStart) {
      const open = COLUMN_ZERO_OPENING_FENCE.exec(line);
      if (open && !(open[1]!.startsWith("`") && open[2]!.includes("`"))) {
        openFence = { char: open[1]![0]!, length: open[1]!.length };
        lineStart = lineEnd + 1;
        continue;
      }
    }

    if (
      excluded !== undefined
        ? !line.includes("`")
        : !mathState.doubleDollar &&
          !mathState.bracket &&
          !line.includes("`") &&
          !line.includes("$$") &&
          !line.includes("\\[")
    ) {
      lineStart = lineEnd + 1;
      continue;
    }

    for (let index = 0; index < line.length;) {
      if (excluded !== undefined) {
        const blocked = insideExcluded(lineStart + index, excluded);
        if (blocked) {
          index = Math.max(index + 1, blocked.end - lineStart);
          continue;
        }
      } else {
        if (mathState.bracket) {
          if (line.startsWith("\\]", index)) {
            mathState.bracket = false;
            index += 2;
          } else {
            index += 1;
          }
          continue;
        }
        if (mathState.doubleDollar) {
          if (line.startsWith("$$", index)) {
            mathState.doubleDollar = false;
            index += 2;
          } else {
            index += 1;
          }
          continue;
        }
        if (line.startsWith("$$", index) && text.indexOf("$$", lineStart + index + 2) !== -1) {
          mathState.doubleDollar = true;
          index += 2;
          continue;
        }
        if (line.startsWith("\\[", index) && text.indexOf("\\]", lineStart + index + 2) !== -1) {
          mathState.bracket = true;
          index += 2;
          continue;
        }
      }

      const character = line[index]!;
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (character === "<") {
        HTML_OPEN_TAG.lastIndex = index;
        const tag = HTML_OPEN_TAG.exec(line)?.[0];
        if (tag?.includes("`")) {
          index += tag.length;
          continue;
        }
      }
      if (character !== "`") {
        index += 1;
        continue;
      }

      let open = index;
      while (line[open] === "`") open += 1;
      const length = open - index;
      let close = -1;
      for (let at = open; at < line.length;) {
        const blockedClose = excluded ? insideExcluded(lineStart + at, excluded) : undefined;
        if (blockedClose) {
          at = Math.max(at + 1, blockedClose.end - lineStart);
          continue;
        }
        let end = at;
        while (line[end] === "`") end += 1;
        if (end - at === length) {
          close = at;
          break;
        }
        at = Math.max(end, at + 1);
      }
      if (close === -1) {
        index = open;
      } else {
        spans.push({ start: lineStart + index, end: lineStart + close + length });
        index = close + length;
      }
    }

    lineStart = lineEnd + 1;
  }

  return spans;
}
