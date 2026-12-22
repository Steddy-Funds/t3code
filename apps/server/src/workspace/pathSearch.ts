// Finds paths in a list the way fff finds them in a folder. The sandbox worker bundles this, so it
// can't import fff's native library.
import type { ProjectEntry } from "@t3tools/contracts";
import { PATH_QUERY_PREFIX_PATTERN, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

export function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

export function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  // An indexed parent may still need its own ancestors. Stop only at an expanded chain.
  const expanded = new Set<string>();
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath && !expanded.has(parentPath)) {
      expanded.add(parentPath);
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

const GLOB_WORD = /[*?]|\{[^}]*,/;
const EXTENSION_GLOB = /^\*\.([^*?{}/]+)$/;

// fff matches plain words smart-case but globs case-sensitively, so only plain words fold.
function lowercasePlainWords(query: string): string {
  return query.replace(/\S+/g, (word) => (GLOB_WORD.test(word) ? word : word.toLowerCase()));
}

/**
 * Reads filter words out of a query the way fff does: bare `*.ext` words are case-insensitive
 * extensions ORed together, other globs must each match the whole path, and a leading `!`
 * excludes paths matching the rest of the word.
 */
function parseGlobQuery(query: string) {
  const extensions: string[] = [];
  const filters: Array<(path: string) => boolean> = [];
  const fuzzy: string[] = [];
  for (const word of query.split(/\s+/).filter(Boolean)) {
    // fff reads `!` plus fewer than three characters as ordinary text, not an exclusion.
    if (word.startsWith("!") && word.length > 3) {
      const excluded = exclusionMatcher(word.slice(1));
      filters.push((path) => !excluded(path));
      continue;
    }
    const extension = EXTENSION_GLOB.exec(word)?.[1];
    if (extension) extensions.push(`.${extension.toLowerCase()}`);
    else if (GLOB_WORD.test(word)) filters.push(globMatcher(word));
    else fuzzy.push(word);
  }
  return {
    fuzzy,
    matches: (path: string) => {
      if (extensions.length > 0) {
        const lower = path.toLowerCase();
        let matchedExtension = false;
        for (let i = 0; i < extensions.length; i += 1) {
          if (lower.endsWith(extensions[i]!)) {
            matchedExtension = true;
            break;
          }
        }
        if (!matchedExtension) return false;
      }
      for (let i = 0; i < filters.length; i += 1) {
        if (!filters[i]!(path)) return false;
      }
      return true;
    },
  };
}

function exclusionMatcher(word: string): (path: string) => boolean {
  const extension = EXTENSION_GLOB.exec(word)?.[1]?.toLowerCase();
  if (extension) return (path) => path.toLowerCase().endsWith(`.${extension}`);
  if (GLOB_WORD.test(word)) return globMatcher(word);
  const needle = word.toLowerCase();
  // fff reads a word with a leading or trailing slash as whole folder names.
  if (needle.startsWith("/") || needle.endsWith("/")) {
    const folders = `/${needle.replace(/^\/+|\/+$/g, "")}/`;
    return (path) => `/${path.toLowerCase()}`.includes(folders);
  }
  return (path) => path.toLowerCase().includes(needle);
}

type GlobToken =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "any"; readonly count: number }
  | { readonly kind: "star" }
  | { readonly kind: "folders" }
  | { readonly kind: "alternatives"; readonly options: ReadonlyArray<ReadonlyArray<GlobToken>> };

function maxAlternativeDepth(tokens: ReadonlyArray<GlobToken>): number {
  let max = 0;
  for (const token of tokens) {
    if (token.kind !== "alternatives") continue;
    for (const option of token.options) {
      if (option.length === 0) continue;
      const depth = 1 + maxAlternativeDepth(option);
      if (depth > max) max = depth;
    }
  }
  return max;
}

function minTokenLength(tokens: ReadonlyArray<GlobToken>): number {
  let total = 0;
  for (const token of tokens) {
    if (token.kind === "literal") total += token.value.length;
    else if (token.kind === "any") total += token.count;
    else if (token.kind === "alternatives" && token.options.length > 0) {
      let shortest = Number.POSITIVE_INFINITY;
      for (const option of token.options) {
        const len = minTokenLength(option);
        if (len < shortest) shortest = len;
      }
      total += shortest;
    }
  }
  return total;
}

// fff's `*` and `?` cross folders. Matching tracks every reachable path offset at once, so a
// typed glob costs its length times the path length, however many wildcards or braces it has.
function globMatcher(glob: string): (path: string) => boolean {
  const tokens = parseGlob(glob, 0, glob.length, 0);
  if (tokens.length === 0) return (path) => path.length === 0;
  const firstToken = tokens[0]!;
  if (tokens.length === 1) {
    if (firstToken.kind === "literal") {
      const literal = firstToken.value;
      return (path) => path === literal;
    }
    if (firstToken.kind === "star") return () => true;
  }
  if (tokens.length === 2 && firstToken.kind === "folders" && tokens[1]!.kind === "literal") {
    const literal = tokens[1]!.value;
    const slashLiteral = `/${literal}`;
    return (path) => path === literal || path.endsWith(slashLiteral);
  }
  const lastToken = tokens[tokens.length - 1]!;
  const lastIsLiteralAlternatives =
    lastToken.kind === "alternatives" &&
    lastToken.options.length > 0 &&
    lastToken.options.every(
      (option) => option.length === 0 || (option.length === 1 && option[0]!.kind === "literal"),
    );
  const foldedSuffixLiteral =
    lastIsLiteralAlternatives && tokens.length >= 2 && tokens[tokens.length - 2]!.kind === "literal"
      ? (tokens[tokens.length - 2]! as { readonly value: string }).value
      : null;
  const rawSuffixOptions = lastIsLiteralAlternatives
    ? lastToken.options
        .map(
          (option) =>
            (foldedSuffixLiteral ?? "") +
            (option.length === 1 ? (option[0]! as { readonly value: string }).value : ""),
        )
        .toSorted((left, right) => left.length - right.length)
    : null;
  if (
    rawSuffixOptions !== null &&
    (tokens.length === 1 || (tokens.length === 2 && foldedSuffixLiteral !== null))
  ) {
    return (path) => rawSuffixOptions.includes(path);
  }

  const minLength = minTokenLength(tokens);
  const suffixTokenCount =
    rawSuffixOptions !== null
      ? foldedSuffixLiteral !== null
        ? 2
        : 1
      : lastToken.kind === "literal"
        ? 1
        : 0;
  const requiredPrefix = firstToken.kind === "literal" ? firstToken.value : null;
  const requiredSuffix = lastToken.kind === "literal" ? lastToken.value : null;
  const requiredSuffixOptions =
    rawSuffixOptions !== null && rawSuffixOptions.every((option) => option.length > 0)
      ? rawSuffixOptions
      : null;
  const bodyEnd = tokens.length - suffixTokenCount;
  const requiredSubstrings: string[] = [];
  let onlyStarAndLiteral = true;
  for (let i = requiredPrefix !== null ? 1 : 0; i < bodyEnd; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "literal") {
      if (token.value.length > 0) requiredSubstrings.push(token.value);
    } else if (token.kind !== "star") {
      onlyStarAndLiteral = false;
    }
  }
  const canMatchDirectly =
    onlyStarAndLiteral &&
    (rawSuffixOptions === null || (bodyEnd > 0 && tokens[bodyEnd - 1]!.kind === "star"));
  if (canMatchDirectly) {
    const suffixChoices = rawSuffixOptions;
    if (
      requiredPrefix === null &&
      requiredSubstrings.length === 0 &&
      requiredSuffix !== null &&
      tokens.length === 2 &&
      firstToken.kind === "star"
    ) {
      return (path) => path.endsWith(requiredSuffix);
    }
    if (
      requiredSuffix === null &&
      suffixChoices === null &&
      requiredSubstrings.length === 0 &&
      requiredPrefix !== null &&
      tokens.length === 2 &&
      lastToken.kind === "star"
    ) {
      return (path) => path.startsWith(requiredPrefix);
    }
    return (path) => {
      if (path.length < minLength) return false;
      let pos = 0;
      if (requiredPrefix !== null) {
        if (!path.startsWith(requiredPrefix)) return false;
        pos = requiredPrefix.length;
      }
      let maxEnd = path.length;
      if (requiredSuffix !== null) {
        if (!path.endsWith(requiredSuffix)) return false;
        maxEnd = path.length - requiredSuffix.length;
      } else if (suffixChoices !== null) {
        let matchedLength = -1;
        for (let i = 0; i < suffixChoices.length; i += 1) {
          const suffix = suffixChoices[i]!;
          if (path.endsWith(suffix)) {
            matchedLength = suffix.length;
            break;
          }
        }
        if (matchedLength === -1) return false;
        maxEnd = path.length - matchedLength;
      }
      if (pos > maxEnd) return false;
      for (let i = 0; i < requiredSubstrings.length; i += 1) {
        const sub = requiredSubstrings[i]!;
        const found = path.indexOf(sub, pos);
        if (found === -1 || found + sub.length > maxEnd) return false;
        pos = found + sub.length;
      }
      return true;
    };
  }

  const slotCount = (maxAlternativeDepth(tokens) + 1) * 2;
  let slab = new Uint8Array(0);
  let stride = 0;
  let resultMin = 0;
  let resultMax = 0;

  // `slab[reachBase + offset]` is 1 when the tokens so far can end at that path offset.
  const matchTokens = (
    stepTokens: ReadonlyArray<GlobToken>,
    path: string,
    initialReachBase: number,
    len: number,
    depth: number,
    min: number,
    max: number,
  ): number => {
    const pathLen = len - 1;
    const slotA = depth * 2 * stride;
    const slotB = slotA + stride;
    let reachBase = initialReachBase;
    let otherBase = reachBase === slotA ? slotB : slotA;
    let rMin = min;
    let rMax = max;

    for (const token of stepTokens) {
      if (token.kind === "star") {
        if (rMin > 0) slab.fill(0, otherBase, otherBase + rMin);
        slab.fill(1, otherBase + rMin, otherBase + len);
        const prev = reachBase;
        reachBase = otherBase;
        otherBase = prev;
        rMax = pathLen;
        continue;
      }
      slab.fill(0, otherBase, otherBase + len);
      let nMin = -1;
      let nMax = -1;
      if (token.kind === "literal") {
        const value = token.value;
        const vLen = value.length;
        const limit = pathLen - vLen;
        if (rMin <= limit) {
          if (rMin === rMax) {
            if (path.startsWith(value, rMin)) {
              const endOffset = rMin + vLen;
              slab[otherBase + endOffset] = 1;
              nMin = endOffset;
              nMax = endOffset;
            }
          } else {
            const maxStart = rMax < limit ? rMax : limit;
            for (
              let offset = path.indexOf(value, rMin);
              offset !== -1 && offset <= maxStart;
              offset = path.indexOf(value, offset + 1)
            ) {
              if (slab[reachBase + offset] === 1) {
                const endOffset = offset + vLen;
                slab[otherBase + endOffset] = 1;
                if (nMin === -1) nMin = endOffset;
                nMax = endOffset;
              }
            }
          }
        }
      } else if (token.kind === "folders") {
        // `**/` matches either zero folders (keep current offsets) or any prefix ending in `/`.
        for (let offset = rMin; offset <= rMax; offset += 1) {
          if (slab[reachBase + offset] === 1) {
            slab[otherBase + offset] = 1;
            if (nMin === -1) nMin = offset;
            nMax = offset;
          }
        }
        for (
          let slash = path.indexOf("/", rMin);
          slash !== -1;
          slash = path.indexOf("/", slash + 1)
        ) {
          const after = slash + 1;
          slab[otherBase + after] = 1;
          if (nMin === -1 || after < nMin) nMin = after;
          if (after > nMax) nMax = after;
        }
      } else if (token.kind === "any") {
        const count = token.count;
        const limit = pathLen - count;
        if (rMin <= limit) {
          const maxStart = rMax < limit ? rMax : limit;
          for (let offset = rMin; offset <= maxStart; offset += 1) {
            if (slab[reachBase + offset] === 1) {
              const endOffset = offset + count;
              slab[otherBase + endOffset] = 1;
              if (nMin === -1) nMin = endOffset;
              nMax = endOffset;
            }
          }
        }
      } else {
        const childSlotA = (depth + 1) * 2 * stride;
        for (const option of token.options) {
          if (option.length === 0) {
            for (let offset = rMin; offset <= rMax; offset += 1) {
              if (slab[reachBase + offset] === 1) {
                slab[otherBase + offset] = 1;
                if (nMin === -1 || offset < nMin) nMin = offset;
                if (offset > nMax) nMax = offset;
              }
            }
            continue;
          }
          slab.fill(0, childSlotA, childSlotA + len);
          slab.copyWithin(childSlotA + rMin, reachBase + rMin, reachBase + rMax + 1);
          const optionBase = matchTokens(option, path, childSlotA, len, depth + 1, rMin, rMax);
          if (optionBase !== -1) {
            const oMin = resultMin;
            const oMax = resultMax;
            for (let offset = oMin; offset <= oMax; offset += 1) {
              if (slab[optionBase + offset] === 1) {
                slab[otherBase + offset] = 1;
                if (nMin === -1 || offset < nMin) nMin = offset;
                if (offset > nMax) nMax = offset;
              }
            }
          }
        }
      }
      if (nMin === -1) return -1;
      const prev = reachBase;
      reachBase = otherBase;
      otherBase = prev;
      rMin = nMin;
      rMax = nMax;
    }

    resultMin = rMin;
    resultMax = rMax;
    return reachBase;
  };

  return (path) => {
    if (path.length < minLength) return false;
    let pos = 0;
    if (requiredPrefix !== null) {
      if (!path.startsWith(requiredPrefix)) return false;
      pos = requiredPrefix.length;
    }
    let maxEnd = path.length;
    if (requiredSuffix !== null) {
      if (!path.endsWith(requiredSuffix)) return false;
      maxEnd = path.length - requiredSuffix.length;
    } else if (requiredSuffixOptions !== null) {
      let matchedLength = -1;
      for (let i = 0; i < requiredSuffixOptions.length; i += 1) {
        const suffix = requiredSuffixOptions[i]!;
        if (path.endsWith(suffix)) {
          matchedLength = suffix.length;
          break;
        }
      }
      if (matchedLength === -1) return false;
      maxEnd = path.length - matchedLength;
    }
    if (pos > maxEnd) return false;
    for (let i = 0; i < requiredSubstrings.length; i += 1) {
      const sub = requiredSubstrings[i]!;
      const found = path.indexOf(sub, pos);
      if (found === -1 || found + sub.length > maxEnd) return false;
      pos = found + sub.length;
    }
    const len = path.length + 1;
    if (len > stride) {
      stride = Math.max(len, 64);
      slab = new Uint8Array(stride * slotCount);
    }
    slab.fill(0, 0, len);
    slab[0] = 1;
    const finalBase = matchTokens(tokens, path, 0, len, 0, 0, 0);
    return finalBase !== -1 && slab[finalBase + path.length] === 1;
  };
}

// Deeper braces read as literal text, which bounds parse and match recursion on hostile queries.
const GLOB_BRACE_DEPTH_MAX = 8;

function parseGlob(glob: string, start: number, end: number, braceDepth: number): GlobToken[] {
  const tokens: GlobToken[] = [];
  let literal = "";
  const flushLiteral = () => {
    if (literal.length > 0) {
      tokens.push({ kind: "literal", value: literal });
      literal = "";
    }
  };
  const pushStar = () => {
    flushLiteral();
    if (tokens.at(-1)?.kind === "folders") tokens.pop();
    if (tokens.at(-1)?.kind !== "star") {
      tokens.push({ kind: "star" });
    }
  };
  const pushFolders = () => {
    flushLiteral();
    const lastKind = tokens.at(-1)?.kind;
    if (lastKind !== "star" && lastKind !== "folders") {
      tokens.push({ kind: "folders" });
    }
  };
  const pushAny = (count = 1) => {
    flushLiteral();
    const last = tokens.at(-1);
    if (last?.kind === "any") {
      tokens[tokens.length - 1] = { kind: "any", count: last.count + count };
    } else {
      tokens.push({ kind: "any", count });
    }
  };
  let index = start;
  while (index < end) {
    const char = glob[index]!;
    // `**/` is zero or more folders.
    if (glob.startsWith("**/", index) && (index === start || glob[index - 1] === "/")) {
      pushFolders();
      index += 3;
    } else if (char === "*") {
      pushStar();
      index += 1;
    } else if (char === "?") {
      pushAny();
      index += 1;
    } else if (char === "{") {
      const close = braceDepth < GLOB_BRACE_DEPTH_MAX ? closingBrace(glob, index, end) : undefined;
      if (close === undefined) {
        literal += char;
        index += 1;
        continue;
      }
      const options: GlobToken[][] = [];
      let optionStart = index + 1;
      let depth = 0;
      for (let cursor = index + 1; cursor < close; cursor += 1) {
        if (glob[cursor] === "{") depth += 1;
        else if (glob[cursor] === "}") depth -= 1;
        else if (glob[cursor] === "," && depth === 0) {
          options.push(parseGlob(glob, optionStart, cursor, braceDepth + 1));
          optionStart = cursor + 1;
        }
      }
      options.push(parseGlob(glob, optionStart, close, braceDepth + 1));
      if (options.length === 1) {
        for (const token of options[0]!) {
          if (token.kind === "literal") literal += token.value;
          else if (token.kind === "star") pushStar();
          else if (token.kind === "folders") pushFolders();
          else if (token.kind === "any") pushAny(token.count);
          else {
            flushLiteral();
            tokens.push(token);
          }
        }
      } else {
        flushLiteral();
        tokens.push({ kind: "alternatives", options });
      }
      index = close + 1;
    } else {
      literal += char;
      index += 1;
    }
  }
  flushLiteral();
  return tokens;
}

function closingBrace(glob: string, open: number, end: number): number | undefined {
  let depth = 0;
  for (let index = open + 1; index < end; index += 1) {
    if (glob[index] === "{") depth += 1;
    else if (glob[index] === "}") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return undefined;
}

/**
 * The queries to try in order, the second only when the first finds nothing. fff parses any word
 * containing "[" or "{" as a glob and has no escape for them; fuzzy matching is subsequence-based,
 * so dropping them still matches "[id]" and "a{b}" paths. "{" is dropped only when the query finds
 * nothing as a glob, so "*.{ts,tsx}" keeps working.
 */
export function searchQueries(rawQuery: string): readonly [string, string?] {
  const query = lowercasePlainWords(rawQuery.replaceAll("[", ""));
  return query.includes("{") ? [query, lowercasePlainWords(query.replaceAll("{", ""))] : [query];
}

/** Scores a path against a query: the lowest is the closest, and infinity is no match. */
export function pathScorer(query: string): (path: string) => number {
  const { fuzzy, matches } = parseGlobQuery(query);
  return (path) => {
    if (!matches(path)) return Number.POSITIVE_INFINITY;
    const lowerPath = path.toLowerCase();
    let total = 0;
    for (const word of fuzzy) {
      const wordScore = scoreSubsequenceMatch(lowerPath, word);
      if (wordScore === null) return Number.POSITIVE_INFINITY;
      total += wordScore;
    }
    return total;
  };
}

/** Whether a path ends in `word`, its last part starts with it or has it, or none of these. */
function nameRank(path: string, word: string): number {
  const lowerPath = `/${path.toLowerCase()}`;
  const at = lowerPath.lastIndexOf(`/${word}`);
  const rest = at === -1 ? null : lowerPath.slice(at + 1 + word.length);
  if (rest === "") return 0;
  if (rest !== null && !rest.includes("/")) return 1;
  return lowerPath.slice(lowerPath.lastIndexOf("/") + 1).includes(word) ? 2 : 3;
}

/** Every one of `paths` that a typed query matches: by name first, and then the closest. */
export function rankPaths(paths: Iterable<string>, typed: string): string[] {
  const candidates = [...paths];
  for (const query of searchQueries(typed.trim().replace(PATH_QUERY_PREFIX_PATTERN, ""))) {
    if (query === undefined) break;
    const score = pathScorer(query);
    const word = query.split(/\s+/).at(-1) ?? "";
    const found = candidates.flatMap((path) => {
      const value = score(path);
      return Number.isFinite(value) ? [{ path, value, rank: nameRank(path, word) }] : [];
    });
    if (found.length)
      return found
        .sort(
          (left, right) =>
            left.rank - right.rank ||
            left.value - right.value ||
            left.path.length - right.path.length ||
            (left.path < right.path ? -1 : 1),
        )
        .map(({ path }) => path);
  }
  return [];
}
