import {
  type CodeScopeAnchor,
  type CodeScopePlacement,
  type CodeScopeSection,
  EDIT_PREDICTION_SCOPE_COMMENT_MAX_LENGTH,
  type EditPredictionEdit,
  type EditPredictionScopeCandidate,
  isTspScopeCandidate,
  isTspScopeNamespace,
  isTspScopePath,
  scopeCandidatesKey,
} from "@t3tools/contracts";

export { scopeCandidatesKey };

/**
 * A comment on its own lines at a ```tsp block's top level: it may say where the code under it
 * lives. Lines are zero-based block lines; positions are UTF-16 characters, as LSP counts them.
 */
export interface ScopeComment {
  readonly line: number;
  readonly lineCount: number;
  /** Where the comment ends on its last line: the chip sits after it. */
  readonly endCharacter: number;
  /** The comment's words, its delimiters gone and its whitespace collapsed. */
  readonly words: string;
  /** Already TSP's placement marker (`/* path: namespace ns *\/`). */
  readonly marker: CodeScopePlacement | null;
  /** A TSP path its words name. */
  readonly path: string | null;
}

export function predictionTouchesScopeComment(
  edits: ReadonlyArray<EditPredictionEdit>,
  comments: ReadonlyArray<ScopeComment>,
): boolean {
  return edits.some(({ range }) =>
    comments.some(
      ({ line, lineCount }) => range.start.line < line + lineCount && range.end.line >= line,
    ),
  );
}

const MARKER = /^\/\*[ \t]+([^:\s]+?\.tspx?)(?:#[^:\s]+)?:([^\r\n]*)\*\/$/;
const DIRECTIVE = /^[ \t]*namespace[ \t]+([^,;\s]+)[ \t]*(?:$|[,;][ \t])/;
const PATH = /(?:^|[\s(,'"`])(?:\.\/)?((?:[\w.-]+\/)*[\w-][\w.-]*\.tspx?)(?=$|[\s),.;:'"`])/;

/**
 * The block's standalone top-level comments, in order. A comment beside code, or inside braces,
 * is ordinary: TSP reads no marker there either.
 */
export function scopeComments(text: string): ReadonlyArray<ScopeComment> {
  const found: Array<ScopeComment> = [];
  let depth = 0;
  let line = 0;
  let lineStart = 0;
  let index = 0;
  const onlySpaceBefore = (at: number) => text.slice(lineStart, at).trim() === "";
  while (index < text.length) {
    const character = text[index]!;
    if (character === "\n") {
      line += 1;
      lineStart = index + 1;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      const end = endOfString(text, index);
      for (let at = index; at < end; at += 1) {
        if (text[at] === "\n") {
          line += 1;
          lineStart = at + 1;
        }
      }
      index = end;
      continue;
    }
    const opensBlock = text.startsWith("/*", index);
    const opensLine = text.startsWith("//", index);
    if (opensBlock || opensLine) {
      const startLine = line;
      const standalone = depth === 0 && onlySpaceBefore(index);
      const close = opensBlock ? text.indexOf("*/", index + 2) : -1;
      const end = opensBlock
        ? close === -1
          ? text.length
          : close + 2
        : (() => {
            const newline = text.indexOf("\n", index);
            return newline === -1 ? text.length : newline;
          })();
      const raw = text.slice(index, end);
      for (let at = index; at < end; at += 1) {
        if (text[at] === "\n") {
          line += 1;
          lineStart = at + 1;
        }
      }
      const restOfLine = text.slice(end, nextNewline(text, end));
      if (standalone && restOfLine.trim() === "" && (!opensBlock || close !== -1)) {
        found.push(commentAt(raw, startLine, line - startLine + 1, end - lineStart, opensBlock));
      }
      index = end;
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") depth = Math.max(0, depth - 1);
    index += 1;
  }
  return found;
}

function nextNewline(text: string, from: number) {
  const newline = text.indexOf("\n", from);
  return newline === -1 ? text.length : newline;
}

function endOfString(text: string, open: number) {
  const quote = text[open];
  let index = open + 1;
  while (index < text.length) {
    const character = text[index];
    if (character === "\\") index += 2;
    else if (character === quote) return index + 1;
    // An unclosed quote ends with its line, as a recovering parser reads it.
    else if (character === "\n" && quote !== "`") return index;
    else index += 1;
  }
  return text.length;
}

function commentAt(
  raw: string,
  line: number,
  lineCount: number,
  endCharacter: number,
  block: boolean,
): ScopeComment {
  const words = (block ? raw.slice(2, -2) : raw.slice(2)).replace(/\s+/g, " ").trim();
  const match = MARKER.exec(raw);
  const namespace = match && DIRECTIVE.exec(match[2]!)?.[1];
  const marker =
    match && isTspScopePath(match[1]!)
      ? { path: match[1]!, namespace: namespace && isTspScopeNamespace(namespace) ? namespace : "" }
      : null;
  return {
    line,
    lineCount,
    endCharacter,
    words,
    marker,
    path: marker?.path ?? PATH.exec(words)?.[1] ?? null,
  };
}

/** A placement the client writes into the language server's copy. */
export interface ScopeResolution {
  readonly comment: ScopeComment;
  readonly anchor: Pick<CodeScopeAnchor, "path" | "namespace">;
}

/**
 * The text the language server checks: each resolved comment becomes TSP's marker on its first
 * line, and the comment's other lines go blank. Line count and every code line stay as they are,
 * so a block position is a document position. TSP reads the namespace only at the tail's start.
 */
export function lowerBlock(text: string, resolutions: ReadonlyArray<ScopeResolution>): string {
  if (resolutions.length === 0) return text;
  const lines = text.split("\n");
  for (const { comment, anchor } of resolutions) {
    if (comment.marker !== null || !isTspScopeCandidate(anchor)) continue;
    // A standalone // comment can contain a block terminator.
    const words = comment.words.replaceAll("*/", "* /");
    // At the root there is no namespace directive. Don't let the prose supply one.
    const directive = anchor.namespace === "" ? "" : `namespace ${anchor.namespace}`;
    const tail =
      directive || DIRECTIVE.test(words) ? `${directive}${words ? `; ${words}` : ""}` : words;
    const carriage = lines[comment.line]?.endsWith("\r") === true ? "\r" : "";
    lines[comment.line] = `/* ${anchor.path}: ${tail} */${carriage}`;
    for (let line = comment.line + 1; line < comment.line + comment.lineCount; line += 1) {
      lines[line] = lines[line]?.endsWith("\r") === true ? "\r" : "";
    }
  }
  return lines.join("\n");
}

type ScopeCandidates = ReadonlyArray<EditPredictionScopeCandidate>;

export type ScopeModelResolution =
  | { readonly _tag: "pending"; readonly candidates: ScopeCandidates }
  | {
      readonly _tag: "chosen";
      readonly candidate: EditPredictionScopeCandidate;
      readonly candidates: ScopeCandidates;
    }
  | { readonly _tag: "none"; readonly candidates: ScopeCandidates }
  | { readonly _tag: "failed"; readonly candidates: ScopeCandidates }
  | { readonly _tag: "paused" };

export type ScopePick = CodeScopeAnchor | "none";
type PickLookup = (comment: ScopeComment) => ScopePick | undefined;
type ResolutionLookup = (
  comment: ScopeComment,
) => (ScopeModelResolution & { readonly candidatesKey?: string }) | undefined;

export type ScopeChipState =
  | { readonly _tag: "resolving" }
  | {
      readonly _tag: "resolved";
      readonly anchor: CodeScopeAnchor;
      readonly by: "marker" | "path" | "user" | "evidence" | "model";
      /** The places the server weighed for it, when it weighed more than one. */
      readonly candidates: ReadonlyArray<CodeScopePlacement>;
    }
  | { readonly _tag: "unresolved"; readonly candidates: ReadonlyArray<CodeScopePlacement> };

export interface ScopeChip {
  readonly comment: ScopeComment;
  /** The block lines the comment governs: its own, through the line before the next chip's. */
  readonly governs: { readonly start: number; readonly end: number };
  readonly state: ScopeChipState;
}

/** `undefined`: not asked yet. `null`: not a TSP path this workspace allows. */
export type AnchorLookup = (path: string) => CodeScopeAnchor | null | undefined;

const placementAnchor = (placement: CodeScopePlacement): CodeScopeAnchor | null =>
  placement.path === undefined
    ? null
    : { path: placement.path, namespace: placement.namespace, exists: true };

const sectionFor = (comment: ScopeComment, sections: ReadonlyArray<CodeScopeSection>) =>
  sections.find(
    ({ range }) =>
      range.start.line === comment.line || range.start.line === comment.line + comment.lineCount,
  );

export function scopeAsks(
  comments: ReadonlyArray<ScopeComment>,
  sections: ReadonlyArray<CodeScopeSection>,
  picked: PickLookup,
  resolved: ResolutionLookup,
) {
  return comments.flatMap((comment) => {
    if (
      comment.path !== null ||
      comment.marker !== null ||
      picked(comment) !== undefined ||
      comment.words === "" ||
      comment.words.length > EDIT_PREDICTION_SCOPE_COMMENT_MAX_LENGTH
    )
      return [];
    const section = sectionFor(comment, sections);
    if (!section || section.source === "marker" || section.source === "evidence") return [];
    const candidates = section.candidates.filter(isTspScopeCandidate);
    if (candidates.length === 0) return [];
    const previous = resolved(comment);
    if (previous) {
      const key =
        previous.candidatesKey ??
        (previous._tag === "paused" ? undefined : scopeCandidatesKey(previous.candidates));
      if (key === undefined || key === scopeCandidatesKey(candidates)) return [];
    }
    return [{ comment, candidates }];
  });
}

/** A pick outranks the path, the server's evidence and the model's choice. */
export function scopeChips(
  comments: ReadonlyArray<ScopeComment>,
  lineCount: number,
  lookup: AnchorLookup,
  picked: PickLookup,
  sections: ReadonlyArray<CodeScopeSection>,
  resolved: ResolutionLookup = () => undefined,
): ReadonlyArray<ScopeChip> {
  const atPath = (
    path: string,
    by: "marker" | "path" | "model",
    candidates: ReadonlyArray<CodeScopePlacement>,
    namespace?: string,
  ): ScopeChipState => {
    const anchor = lookup(path);
    if (anchor === undefined) return { _tag: "resolving" };
    if (anchor === null) return { _tag: "unresolved", candidates };
    return {
      _tag: "resolved",
      anchor: namespace === undefined ? anchor : { ...anchor, namespace },
      by,
      candidates,
    };
  };
  const states = comments.map((comment): ScopeChipState | null => {
    const section = sectionFor(comment, sections);
    const candidates =
      section !== undefined && section.candidates.length > 1 ? section.candidates : [];
    const pick = picked(comment);
    if (pick === "none") return null;
    if (pick !== undefined) return { _tag: "resolved", anchor: pick, by: "user", candidates };
    if (comment.path !== null) {
      return atPath(
        comment.path,
        comment.marker === null ? "path" : "marker",
        candidates,
        comment.marker?.namespace || undefined,
      );
    }
    if (section?.source === "evidence") {
      const anchor = placementAnchor(section.placement);
      return anchor === null ? null : { _tag: "resolved", anchor, by: "evidence", candidates };
    }
    const resolution = resolved(comment);
    if (resolution === undefined) return null;
    switch (resolution._tag) {
      case "pending":
      case "paused":
        return { _tag: "resolving" };
      case "chosen":
        return atPath(
          resolution.candidate.path,
          "model",
          resolution.candidates,
          resolution.candidate.namespace,
        );
      case "none":
      case "failed":
        return { _tag: "unresolved", candidates: resolution.candidates };
    }
  });
  const chipped = comments
    .map((comment, index) => ({ comment, state: states[index] ?? null }))
    .filter(
      (entry): entry is { comment: ScopeComment; state: ScopeChipState } => entry.state !== null,
    );
  return chipped.map(({ comment, state }, index) => ({
    comment,
    governs: {
      start: comment.line,
      end: (chipped[index + 1]?.comment.line ?? lineCount) - 1,
    },
    state,
  }));
}

/**
 * The comments whose place lowering writes: resolved by a path, a pick or the model. The server's evidence
 * stays the server's: written as a marker, it would read back as the user's own.
 */
export function scopeResolutions(chips: ReadonlyArray<ScopeChip>): ReadonlyArray<ScopeResolution> {
  return chips.flatMap((chip) =>
    chip.state._tag === "resolved" &&
    (chip.state.by === "path" || chip.state.by === "user" || chip.state.by === "model")
      ? [{ comment: chip.comment, anchor: chip.state.anchor }]
      : [],
  );
}
