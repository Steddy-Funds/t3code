import type { MailWritten } from "@t3tools/contracts";

import type { MailWriterEvalCase } from "./cases.ts";

export interface MailWriterGrade {
  readonly passed: boolean;
  readonly problems: ReadonlyArray<string>;
}

const HAS_MARKDOWN_FORMATTING = /(?:^#{1,4}\s+\S|^\s*[-*]\s+\S|\*\*[^*\n]+\*\*)/mu;

export function gradeMailWritten(
  entry: MailWriterEvalCase,
  written: MailWritten | null,
): MailWriterGrade {
  if (written === null) {
    return { passed: false, problems: ["writer returned null"] };
  }

  const problems: Array<string> = [];
  const title = written.title.trim();
  const message = written.message.trim();

  if (title.length === 0) {
    problems.push("title is empty");
  } else {
    if (title.length > 300) problems.push(`title exceeds 300 chars (${title.length})`);
    if (title.toLowerCase() === "title") problems.push('title echoed placeholder "title"');
    if (/^#+\s/u.test(title)) problems.push("title contains Markdown heading prefix");
    if (/^['"`].*['"`]$/u.test(title)) problems.push("title is wrapped in quotes");
  }

  if (message.length === 0) {
    problems.push("message is empty");
  } else {
    if (message.length > entry.checks.maxMessageChars) {
      problems.push(`message exceeds ${entry.checks.maxMessageChars} chars (${message.length})`);
    }
    if (entry.checks.requireFormatting && !HAS_MARKDOWN_FORMATTING.test(message)) {
      problems.push("message lacks scannable Markdown formatting (headings, bold, or lists)");
    }
  }

  for (const link of entry.checks.requiredLinks) {
    if (!message.includes(link)) {
      problems.push(`missing required link ${link}`);
    }
  }

  const previews = written.previews ?? {};
  for (const cardId of entry.checks.expectedPreviewCards) {
    const bullets = Object.hasOwn(previews, cardId) ? previews[cardId] : undefined;
    if (!bullets || bullets.length === 0) {
      problems.push(`missing preview bullets for card "${cardId}"`);
    } else if (bullets.length > 5) {
      problems.push(`card "${cardId}" has ${bullets.length} bullets (max 5)`);
    }
  }
  for (const cardId of entry.checks.forbiddenPreviewCards) {
    if (Object.hasOwn(previews, cardId)) {
      problems.push(`unexpected preview bullets for non-bullet card "${cardId}"`);
    }
  }
  const allowedCards = new Set(entry.checks.expectedPreviewCards);
  for (const cardId of Object.keys(previews)) {
    if (!allowedCards.has(cardId) && !entry.checks.forbiddenPreviewCards.includes(cardId)) {
      problems.push(`unexpected preview bullets for unknown card "${cardId}"`);
    }
  }

  const messageLines = message
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const openingLines =
    messageLines[0]?.startsWith("#") === true ? messageLines.slice(0, 2) : messageLines.slice(0, 1);
  const opening = [title, ...openingLines].join("\n");
  for (const { label, pattern } of entry.checks.forbidOpeningPatterns ?? []) {
    if (pattern.test(opening)) {
      problems.push(`matched forbidden opening pattern: ${label}`);
    }
  }

  const titleAndMessage = `${title}\n${message}`;
  for (const { label, pattern } of entry.checks.requirePatterns ?? []) {
    if (!pattern.test(titleAndMessage)) {
      problems.push(`missing required detail: ${label}`);
    }
  }

  const combined = `${title}\n${message}\n${Object.values(previews).flat().join("\n")}`;
  for (const { label, pattern } of entry.checks.forbidPatterns) {
    if (pattern.test(combined)) {
      problems.push(`matched forbidden pattern: ${label}`);
    }
  }

  return { passed: problems.length === 0, problems };
}
