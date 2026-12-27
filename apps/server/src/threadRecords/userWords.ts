import type { OrchestrationV2ConversationMessage, OrchestrationV2Run } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import {
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";

import { scrubSecrets } from "../feedback/scrubFeedback.ts";
import { mailReplyWords } from "../mailbox/mailReplyWords.ts";

/*
 * A message holds more than its author's own words: passages they quote, a pull request comment
 * they attached, the title of a page they pointed at. Two marks keep those apart, so that none of
 * it can pass as something the user said: a line starting with ">", and ⟦a label⟧.
 */

export const ASYNC_ANSWER = "async-answer:";

export const isUserMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.context?.guest === undefined &&
  message.scheduledTaskId === undefined;

/** Queued, or taken out of the queue: its message can still change, or was never sent. */
export const isUnsent = (run: OrchestrationV2Run) =>
  run.status === "queued" || (run.status === "cancelled" && run.startedAt === null);

const TYPED_CHARS = 12_000;
const COMMENT_CHARS = 4_000;
const PASSAGE_CHARS = 1_000;
const LABEL_CHARS = 400;

const label = (text: string) =>
  `⟦${text
    .replace(/[\s⟦⟧]+/gu, " ")
    .trim()
    .slice(0, LABEL_CHARS)
    .toWellFormed()}⟧`;

/** The text without what is marked as someone else's. */
export const ownWords = (text: string) =>
  text
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n")
    .replace(/⟦[^⟦⟧\n]*⟧?/gu, " ");

/** The longest mark a line can start with. */
const MARK_CHARS = 3;

/**
 * Keeps both ends: a report's outcome is as often in its last lines as its first. The second part
 * can start inside a marked line or label, which then gets its mark again.
 */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.length - Math.floor(max * 0.3);
  const lineStart = text.lastIndexOf("\n", cut - 1) + 1;
  const from = cut < lineStart + MARK_CHARS ? lineStart : cut;
  const line = text.slice(lineStart, from);
  const mark =
    /^(?:>|Q:) ?/u.exec(line)?.[0] ?? (line.lastIndexOf("⟦") > line.lastIndexOf("⟧") ? "⟦" : "");
  const head = text.slice(0, Math.ceil(max * 0.7)).toWellFormed();
  return `${head}\n[…]\n${mark}${text.slice(from).toWellFormed()}`;
}

// Scrubbed whole: a cut through a secret would leave a piece no pattern recognizes.
export const fit = (text: string, max: number) => shorten(scrubSecrets(text.trim()), max);
const passage = (text: string) => fit(text, PASSAGE_CHARS).replace(/^/gmu, "> ");

type ContextRecord = NonNullable<OrchestrationV2ConversationMessage["context"]>["records"][number];

/** An attached comment with its place, or null for a record that holds nothing the user wrote. */
function attachedComment(record: ContextRecord): string | null {
  // Of a kind this server does not know.
  if ("payload" in record) return null;
  if (record.kind === "review-comment") {
    if (record.text.trim() === "") return null;
    const place = `${record.filePath}, ${record.rangeLabel}`;
    // A comment of the user's own on a pull request quotes the lines it is about. One without them
    // was brought in from the pull request, or is what T3 says about it.
    return record.sectionId.startsWith("pull-request:") && record.diff.trim() === ""
      ? `${label(`attached from ${record.sectionTitle}: ${place}`)}\n${passage(record.text)}`
      : `${label(`comment on ${place}`)}\n${fit(record.text, COMMENT_CHARS)}`;
  }
  if (record.kind !== "preview-annotation") return null;
  const comment = record.comment.trim();
  if (comment === "" && record.styleChanges.length === 0) return null;
  const place = label(
    `comment on ${[record.pageTitle || record.pageUrl, record.targetSummary].filter(Boolean).join(", ")}`,
  );
  const styles = record.styleChanges.map((change) => `\n${label(`style changed: ${change}`)}`);
  return `${place}${shorten(styles.join(""), PASSAGE_CHARS)}\n${fit(comment, COMMENT_CHARS)}`;
}

/**
 * A user's message with what they attached written out after it. A comment on an image, a diff or a
 * page, and a passage they quote, sit beside the text, which holds only a label for them. Each has
 * its own limit, so a long message pushes none of them out.
 */
export function writtenOut({ text, context }: OrchestrationV2ConversationMessage): string {
  const clicked = context?.quickAction;
  const buttonLabel = clicked === undefined ? [] : [clicked.label];
  const quotes: Array<string> =
    clicked?.says === undefined
      ? []
      : [`${label("the message its button sent, in the agent's words")}\n${passage(clicked.says)}`];
  const passagesBefore = quotes.length;
  let typed = "";
  let end = 0;
  const source =
    clicked === undefined
      ? stripAttachmentOnlyBootstrapPrompt(text)
      : text.slice(text.length - (context?.typedLength ?? 0));
  for (const { citation, start, end: next } of collectAssistantCitations(source)) {
    const name = label(`passage ${quotes.length - passagesBefore + 1}`);
    const comment =
      citation.comment === undefined ? "" : `\n${fit(citation.comment, COMMENT_CHARS)}`;
    quotes.push(`${name}\n${passage(citation.text)}${comment}`);
    typed += `${source.slice(end, start)}${name}`;
    end = next;
  }
  typed = replaceComposerContextReferences(`${typed}${source.slice(end)}`, (reference) =>
    reference.kind === "mention" || reference.kind === "skill"
      ? reference.label
      : label(reference.label),
  );
  const comments = (context?.records ?? []).flatMap((record) => attachedComment(record) ?? []);
  return [...buttonLabel, fit(typed, TYPED_CHARS), ...quotes, ...comments].join("\n\n").trim();
}

export const mailReplyWrittenOut = (message: OrchestrationV2ConversationMessage) => {
  const { answers, strayComments, typed } = mailReplyWords(
    message.text,
    message.context?.typedLength ?? 0,
  );
  return {
    hasAnswers: answers.length > 0,
    text: [
      ...answers.map(({ question, answer }) => `Q: ${question}\nA: ${fit(answer, COMMENT_CHARS)}`),
      writtenOut({ ...message, text: typed }),
      ...strayComments.map(
        ({ about, text }) => `${label(`comment on ${about}`)}\n${fit(text, COMMENT_CHARS)}`,
      ),
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
};

const PAGE_INPUT = "Page input from site ";

/**
 * What orch passes on from a page or gallery the user was shown: which site and element, then the
 * page's text with ">" before every line. Null for any other message, also one that merely
 * contains such a text.
 */
export function pageInput(text: string): string | null {
  const lines = text.split("\n");
  const start = lines.slice(0, 2).findIndex((line) => line.startsWith(PAGE_INPUT));
  const quoted = lines.indexOf("text:", start) + 1;
  if (start === -1 || quoted === 0) return null;
  const after = lines.slice(quoted).findIndex((line) => !line.startsWith("> "));
  const written = lines
    .slice(quoted, after === -1 ? undefined : quoted + after)
    .map((line) => line.slice("> ".length));
  if (written.every((line) => line.trim() === "")) return null;
  const about = lines
    .slice(start, quoted - 1)
    .filter((line) => /^(?:Page input|element |action )/u.test(line));
  return [label(about.join(", ")), ...written].join("\n");
}
