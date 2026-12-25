import type { ThreadArtifactsOverview } from "@t3tools/contracts";

const KEPT = "keep/";
export const RENDERED_ARTIFACT_MAX_CHARS = 100_000;

export function artifactNoteGroups(notes: ReadonlyArray<string>) {
  return {
    saved: notes.filter((name) => !name.startsWith(KEPT)),
    kept: notes.filter((name) => name.startsWith(KEPT)),
  };
}

export const artifactNoteLabel = (name: string) =>
  name.startsWith(KEPT) ? name.slice(KEPT.length) : name;

export const hasArtifacts = (overview: ThreadArtifactsOverview | null) =>
  overview !== null && (overview.record !== null || overview.notes.length > 0);

function fileTypeOf(name: string) {
  const file = name.slice(name.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(dot + 1).toLowerCase() : null;
}

export function artifactMarkdown(note: string | null, text: string) {
  const type = note === null ? null : fileTypeOf(note);
  if (type === null || /^(?:md|mdx|markdown)$/u.test(type)) return text;
  const longestRun = Math.max(2, ...Array.from(text.matchAll(/`+/gu), ([run]) => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}${type}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}
