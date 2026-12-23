import type { PullRequestActivity, PullRequestDetail } from "@t3tools/contracts";
import type { ReviewGuideGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { limitSection } from "@t3tools/provider-core/server/textGenerationUtils";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

import { HUNK_HEADER } from "./pullRequestReviewGuideNormalize.ts";

const SETTLED_REMARK_CHARS = 200;
// Codex takes about a million characters in one message, its models less than half of that.
const CHANGE_CHARS = 400_000;
const FILE_DIFF_CHARS = 30_000;
const FULL_FILE_CHARS = 60_000;

function oneLine(text: string): string {
  const flat = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= SETTLED_REMARK_CHARS) return flat;
  const end = splitsSurrogatePair(flat, SETTLED_REMARK_CHARS)
    ? SETTLED_REMARK_CHARS - 1
    : SETTLED_REMARK_CHARS;
  return `${flat.slice(0, end)}…`;
}

function settledReviewSummary(activity: PullRequestActivity): string {
  return activity.reviewThreads
    .filter((thread) => thread.isResolved || thread.isOutdated)
    .flatMap((thread) => {
      const opener = thread.comments[0];
      if (opener === undefined) return [];
      const who = opener.author?.login ?? "ghost";
      const state = thread.isResolved ? "resolved" : "outdated";
      return [`- ${thread.path} (${state}, ${who}): ${oneLine(opener.body)}`];
    })
    .join("\n");
}

export function reviewGuideInputFromPullRequest(
  detail: PullRequestDetail,
  activity: PullRequestActivity,
  baseCommit: string,
): Omit<ReviewGuideGenerationInput, "cwd" | "projectCwd" | "readChange" | "modelSelection"> {
  return {
    number: detail.number,
    title: detail.title,
    description: detail.body,
    baseBranch: detail.baseBranch,
    baseCommit,
    settledReview: settledReviewSummary(activity),
  };
}

/** Each file's part of a patch, its lines numbered: old-side on removed lines, else new-side. */
function numberedFilePatches(patch: string): ReadonlyArray<string> {
  // Inside a hunk every line starts with its mark, so only a header can start a line like this.
  return `\n${patch}`
    .split("\ndiff --git ")
    .slice(1)
    .map((file) => {
      let oldLine = 0;
      let newLine = 0;
      let inHunks = false;
      const lines = file.split("\n").map((line) => {
        const header = HUNK_HEADER.exec(line);
        if (header !== null) {
          inHunks = true;
          oldLine = Number(header[1]);
          newLine = Number(header[3]);
          return line;
        }
        if (!inHunks) return line;
        const mark = line[0];
        if (mark === "-") return `-${oldLine++}\t${line.slice(1)}`;
        if (mark === "+") return `+${newLine++}\t${line.slice(1)}`;
        if (mark !== " ") return line;
        oldLine++;
        return ` ${newLine++}\t${line.slice(1)}`;
      });
      return `diff --git ${lines.join("\n").trimEnd()}`;
    });
}

/** The change for a prompt: every file's diff first, then whole files as far as there is room. */
export function reviewGuideChangeText(change: {
  readonly commits: string;
  /** `git diff --numstat` */
  readonly files: string;
  readonly patch: string;
  /** The same diff with whole files as context, or "" when it could not be read. */
  readonly fullPatch: string;
}): string {
  const diffs = numberedFilePatches(change.patch);
  const fullFiles = numberedFilePatches(change.fullPatch);
  let room = CHANGE_CHARS;
  const shown = diffs.map((diff) => {
    const text = limitSection(diff, FILE_DIFF_CHARS);
    if (text.length > room) return null;
    room -= text.length;
    return text;
  });
  const sections = shown.map((text, index) => {
    const full = fullFiles.length === diffs.length ? fullFiles[index] : undefined;
    if (text === null || full === undefined || full.length > FULL_FILE_CHARS) return text;
    if (full.length - text.length > room) return text;
    room -= full.length - text.length;
    return full;
  });
  const missing = sections.filter((section) => section === null).length;
  return [
    "Commits:",
    limitSection(change.commits.trim(), 8_000),
    "",
    "Changed files (lines added, lines removed, path):",
    limitSection(change.files.trim(), 60_000),
    "",
    "Diffs, with the whole file around the changes where there was room:",
    ...sections.filter((section) => section !== null),
    ...(missing > 0
      ? ["", `${missing} of the changed files listed above have no diff here, for length.`]
      : []),
  ].join("\n");
}
