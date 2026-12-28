import {
  type ChatAttachment,
  type ComposerContextRecord,
  type MailAgentMessage,
  type MailAnswer,
  type MailCard,
  mailCardOf,
  type MailComment,
  type MailId,
  mailOpenAsks,
  type MailQuestion,
  type MailReplyKind,
  type MailUserMessage,
  type ReviewCommentContextRecord,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { imageCommentSectionId } from "@t3tools/shared/reviewNote";
import { breakMentions, truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";

export const MAIL_REPLY_ID = "mail-reply:";
export const isMailReply = (messageId: string) => messageId.startsWith(MAIL_REPLY_ID);
export const THEY_SAY = "They say:";

const AGENT_TEXT_MAX_CHARS = 200;
const CHIP_MAX_CHARS = 60;
const QUOTE_MAX_CHARS = 2_000;
const ALL_QUOTES_MAX_CHARS = 10_000;
const OPEN_QUESTIONS_SHOWN = 10;
const TABLE_SEPARATOR_LINE = /^\|(?:\s*:?-+:?\s*\|)+$/;
const TRUNCATED_HEADER_MIN_CHARS = 8;

const parseTableRowQuote = (quote: string): readonly [string, string, string] | null => {
  const lines = quote
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length === 3 &&
    TABLE_SEPARATOR_LINE.test(lines[1]!) &&
    lines.every((line) => line.startsWith("|") && line.endsWith("|"))
    ? [lines[0]!, lines[1]!, lines[2]!]
    : null;
};

const truncateQuote = (quote: string, maxChars: number): string => {
  const trimmed = quote.trim();
  if (trimmed.length <= maxChars || maxChars <= 0) return truncate(trimmed, maxChars);
  const tableRow = parseTableRowQuote(trimmed);
  if (tableRow !== null) {
    const [header, separator, row] = tableRow;
    if (row.length >= maxChars) return truncate(row, maxChars);
    const tail = `\n${separator}\n${row}`;
    if (tail.length + TRUNCATED_HEADER_MIN_CHARS + 3 <= maxChars) {
      return `${truncate(header, maxChars - tail.length - 3)}${tail}`;
    }
    if (row.length + 1 + TRUNCATED_HEADER_MIN_CHARS + 3 <= maxChars) {
      return `${truncate(header, maxChars - row.length - 4)}\n${row}`;
    }
    return row;
  }
  return truncate(trimmed, maxChars);
};

export interface MailReplyMessageInput {
  readonly writtenBy: "agent" | "t3" | "policy_agent";
  readonly mailId: MailId;
  readonly title: string;
  readonly takesNoAnswer?: "returned" | "withdrawn" | null;
  readonly firstMessageSummarized?: boolean;
  readonly timeZone?: string | undefined;
  readonly waitingReply?: { readonly body: string; readonly deliverAt: string } | undefined;
  readonly earlier: ReadonlyArray<
    MailAgentMessage | (MailUserMessage & { readonly answered?: boolean })
  >;
  readonly message: MailUserMessage;
  readonly originalPath: (seq: number, file: string) => string | undefined;
  readonly attached: ReadonlyMap<string, ChatAttachment>;
}

export interface MailReplyMessage {
  readonly text: string;
  readonly typedLength: number;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

interface Remark {
  readonly record: ReviewCommentContextRecord;
  readonly about: string;
}

const T3_MARK = /t3-(?:context|citation)(?=:)|<(?=\/?(?:t3_context|assistant_citations)\b)/gi;

export const inert = (text: string) => breakMentions(text).replace(T3_MARK, "$&\u2060");

export const onOneLine = (text: string) => inert(text.replace(/[\s\u0085]+/g, " ").trim());

export const named = (text: string, maxChars = AGENT_TEXT_MAX_CHARS) =>
  JSON.stringify(truncate(onOneLine(text), maxChars));

const briefly = (text: string) => named(text, CHIP_MAX_CHARS);

const LINE_BREAK = /\r\n?|[\n\v\f\u0085\u2028\u2029]/;

export const everyLineAfter = (mark: string, words: string) =>
  words
    .split(LINE_BREAK)
    .map((line) => `${mark}${line}`.trimEnd())
    .join("\n");

export const quoted = (words: string) => everyLineAfter("  > ", words);

const agentMessages = (messages: MailReplyMessageInput["earlier"]) =>
  messages.filter((said) => said.by === "agent");

const pickedLabels = (question: MailQuestion | undefined, picks: readonly string[]) => {
  if (picks.length === 0) return "none of these";
  const labels = picks.map((picked) => {
    const option = question?.options.find(({ label, value }) => (value ?? label) === picked);
    return named(option?.label ?? picked);
  });
  return labels.join(", ");
};

const answerLine = (question: MailQuestion | undefined, id: string, answer: MailAnswer) => {
  const asked = named(question?.question ?? id);
  if ("typed" in answer) return `- ${asked}, in their own words:\n${quoted(answer.typed)}`;
  return `- ${asked}: ${pickedLabels(question, answer.picked)}`;
};

const sidesOfPairs = (said: MailAgentMessage, name: string) =>
  Object.values(said.cards ?? {}).flatMap(({ title, full }) =>
    full.preset === "before_after"
      ? full.pairs.flatMap((pair) =>
          (["before", "after"] as const)
            .filter((side) => pair[side] === name)
            .map(
              (side) =>
                `"${side}"${pair.title === undefined ? "" : ` of ${briefly(pair.title)}`} in ${briefly(title)}`,
            ),
        )
      : [],
  );

const pictureRoles = (said: MailAgentMessage, name: string) => {
  const file = said.files.find((each) => each.name === name);
  const desktop = said.files.find(({ mobile }) => mobile === name);
  return [
    ...(file?.caption ? [`caption ${briefly(file.caption)}`] : []),
    ...(desktop === undefined ? [] : [`the phone version of ${briefly(desktop.name)}`]),
    ...sidesOfPairs(said, name),
  ];
};

const documentTitle = (said: MailAgentMessage, file: string) =>
  said.documents?.find((document) => document.file === file)?.title ??
  Object.values(said.cards ?? {}).find(
    ({ full }) => full.preset === "document" && full.file === file,
  )?.title ??
  file;

const rowOf = (card: MailCard | undefined, id: string) =>
  card?.full.preset === "results" ? card.full.rows.find((row) => row.id === id) : undefined;

const plainTextOf = (text: string) =>
  text
    .replace(/!?\[([^\]\n]+)\]\([^)\n]+\)/gu, "$1")
    .replace(/(\*\*|__|~~|`)/gu, "")
    .replace(/(?<!\w)[*_]+|[*_]+(?!\w)/gu, "")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();

const tableRowCells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/gu, "")
    .split("|")
    .map(plainTextOf)
    .join(" | ");

const isQuoteInBody = (body: string, quote: string): boolean => {
  const trimmed = quote.trim();
  if (trimmed.length === 0) return true;
  if (body.includes(trimmed)) return true;
  if (body.replace(/\s+/gu, " ").includes(trimmed.replace(/\s+/gu, " "))) return true;
  if (plainTextOf(body).includes(plainTextOf(trimmed))) return true;
  const tableRow = parseTableRowQuote(trimmed);
  if (tableRow !== null) {
    const [header, , row] = tableRow;
    const headerCells = tableRowCells(header);
    const rowCells = tableRowCells(row);
    let sawHeader = false;
    for (const line of body.split(/\r?\n/)) {
      if (!line.includes("|")) continue;
      const cells = tableRowCells(line);
      if (!sawHeader) {
        if (cells === headerCells) sawHeader = true;
      } else if (cells === rowCells) {
        return true;
      }
    }
  }
  return false;
};

const remarkOf = (
  {
    mailId,
    firstMessageSummarized,
    earlier,
    message,
    originalPath,
    attached,
  }: MailReplyMessageInput,
  comment: MailComment,
  quoteChars: number,
): Remark | null => {
  const { seq, on } = comment;
  const said = agentMessages(earlier).find((each) => each.seq === seq);
  if (said === undefined) return null;

  const remark = (
    about: string,
    place: { label: string; file: string; range: string; quote?: string },
    rest: Partial<ReviewCommentContextRecord> = {},
  ): Remark => ({
    about,
    record: {
      version: 1,
      contextId: toKindScopedComposerContextId("review-comment", `${message.id}-${comment.id}`),
      kind: "review-comment",
      label: sanitizeComposerContextLabel(
        truncate(onOneLine(place.label), CHIP_MAX_CHARS),
        "review-comment",
      ),
      sectionId: `mail:${mailId}:${seq}`,
      sectionTitle: "Mail comment",
      filePath: place.file,
      startIndex: 0,
      endIndex: 0,
      rangeLabel: truncate(onOneLine(place.range), CHIP_MAX_CHARS),
      text: comment.text,
      diff: truncateQuote(place.quote ?? "", quoteChars),
      fenceLanguage: "text",
      ...rest,
    },
  });
  const onDisk = (file: string) => {
    const path = originalPath(seq, file);
    return path === undefined || path.trim() === "" || /[\r\n]/.test(path) ? undefined : path;
  };
  const pathOf = (file: string) => {
    const path = onDisk(file);
    return path !== undefined && path.length <= 2_048 ? path : file;
  };
  const mail = `mail ${mailId}, message ${seq}`;

  switch (on.what) {
    case "picture": {
      if (!said.files.some(({ name }) => name === on.file)) return null;
      const path = onDisk(on.file);
      const image =
        path !== undefined && path.length <= 4_096
          ? ({ source: "file", path } as const)
          : ({ source: "mail-file", mailId, seq, file: on.file } as const);
      const marked = on.marked === undefined ? undefined : attached.get(on.marked);
      return remark(
        [`the picture ${briefly(on.file)}`, ...pictureRoles(said, on.file)].join(", "),
        { label: `pin ${on.pin} on ${on.file}`, file: pathOf(on.file), range: `pin ${on.pin}` },
        {
          sectionId: imageCommentSectionId(image),
          image: {
            image,
            name: on.file,
            x: on.x,
            y: on.y,
            pin: on.pin,
            ...(marked?.type === "image"
              ? { markedContextId: toKindScopedComposerContextId("image", marked.id) }
              : {}),
          },
        },
      );
    }
    case "text": {
      const fromSummary =
        on.file === null &&
        seq === 1 &&
        firstMessageSummarized === true &&
        !isQuoteInBody(said.body, on.quote);
      const title =
        on.file === null
          ? fromSummary
            ? "T3's summary of your message"
            : "your message"
          : documentTitle(said, on.file);
      const heading = on.heading?.trim();
      return remark(
        [
          fromSummary
            ? "a passage from T3's summary of your message"
            : `a passage of ${on.file === null ? title : briefly(title)}`,
          ...(on.file === null ? [] : sidesOfPairs(said, on.file)),
          ...(heading ? [`under ${briefly(heading)}`] : []),
        ].join(", "),
        {
          label: fromSummary ? "passage from T3's summary of your message" : `passage of ${title}`,
          file: on.file === null ? mail : pathOf(on.file),
          range: heading || "passage",
          quote: on.quote,
        },
        { startIndex: on.start, endIndex: on.end },
      );
    }
    case "result": {
      const card = mailCardOf(said.cards, on.card);
      const row = rowOf(card, on.row);
      if (card === undefined || row === undefined) return null;
      return remark(`the result ${briefly(row.title)} (${row.state}) in ${briefly(card.title)}`, {
        label: row.title,
        file: mail,
        range: row.title,
        quote: [row.note, row.detail].filter(Boolean).join("\n"),
      });
    }
    case "html": {
      const card = mailCardOf(said.cards, on.card);
      if (card === undefined) return null;
      const part = on.part?.trim();
      return remark(
        `${part ? `the part ${briefly(part)} of ` : ""}the page ${briefly(card.title)}`,
        {
          label: part || card.title,
          file: card.full.preset === "html" ? pathOf(card.full.file) : mail,
          range: part || "whole page",
          quote: on.quote ?? "",
        },
      );
    }
    case "question": {
      const question = agentMessages(earlier)
        .flatMap(({ questions = [] }) => questions)
        .find(({ id }) => id === on.question);
      if (question === undefined) return null;
      return remark(`the question ${briefly(question.question)}`, {
        label: question.header || question.question,
        file: mail,
        range: "question",
        quote: question.question,
      });
    }
  }
};

const attachmentRecord = ({
  type,
  id,
  name,
  mimeType,
  sizeBytes,
}: ChatAttachment): ComposerContextRecord => {
  const kind = type === "image" ? "image" : "file";
  const record = {
    version: 1,
    contextId: toKindScopedComposerContextId(kind, id),
    label: sanitizeComposerContextLabel(name, kind),
    attachmentId: id,
    name,
    mimeType,
    sizeBytes,
  } as const;
  return kind === "image" ? { ...record, kind } : { ...record, kind };
};

const section = (title: string, lines: ReadonlyArray<string>) =>
  lines.length === 0 ? [] : [[title, ...lines].join("\n")];

export const clickedAction = (
  earlier: MailReplyMessageInput["earlier"],
  { action }: MailUserMessage["reply"],
) =>
  action &&
  mailOpenAsks(earlier).actions.find(({ id, label }) => id === action.id && label === action.label);

export const dayOnTheirClock = (timeZone?: string) =>
  `A day without a time means 08:00 on their clock${timeZone === undefined ? "" : ` (${timeZone})`}.`;

export const whenToReply = (timeZone?: string) =>
  `They read the mail. Always answer questions they need answered there with \`t3_mail\`, action \`reply\`, even if you answered in this thread. A conditional yes, even a worry phrased as a question, means go ahead silently if the condition holds, else stop and reply first. Reply once with what they asked to see or be told, when they must act or decide (including a question that blocks you), or with news they need now. For later, such as Monday or in 30 minutes, use \`reply\` now with \`deliverAt\` for then. ${dayOnTheirClock(timeZone)} Say nothing before. To bring back open questions, send just the body and time. Above the questions, say what is new and what they have to decide, nothing about the wait. Never repeat the questions. Put a new ask in \`questions\` so it comes back even after Done. Carry out a change or decision silently unless they asked to be told. A clean check or verification needs no reply: reply only if something failed or needs them. No receipt, start, confirmation, or progress update. Keep to this topic. Send other topics in their own mail when the user can act on them.`;

export const onTheirClock = (at: string, timeZone?: string) =>
  timeZone === undefined
    ? at
    : DateTime.formatIsoZoned(DateTime.setZoneNamedUnsafe(DateTime.makeUnsafe(at), timeZone));

export const replyKindLine = ({ is, by }: MailReplyKind) => {
  if (by === "t3") return is === "chat" ? "T3 reads this as chat." : "T3 reads this as an answer.";
  return is === "chat"
    ? "The user chose to keep this mail open."
    : "The user chose to send this as an answer.";
};

export const EARLIER_ANSWER_DUE =
  "You still owe them an answer to what they wrote before this if it left an open question or concern on this topic: give it in this mail with `t3_mail`, action `reply`, even if there is nothing to say about their latest message. Keep to this topic: send another topic in its own mail with `t3_mail_send`, and skip replying if nothing is left for them on this topic.";

export const isMailChat = (message: Pick<MailUserMessage, "kind" | "bundle">) =>
  message.bundle === undefined && message.kind?.is === "chat";

export const openChats = (earlier: MailReplyMessageInput["earlier"]) =>
  earlier.filter(
    (each): each is MailUserMessage => each.by === "user" && !each.answered && isMailChat(each),
  );

const earlierQuestion = (
  { earlier, message, writtenBy, takesNoAnswer }: MailReplyMessageInput,
  questions: readonly MailQuestion[],
) => {
  if (writtenBy !== "agent" || takesNoAnswer != null || isMailChat(message)) return [];
  const chats = openChats(earlier);
  if (chats.length === 0) return [];
  const words = chats
    .flatMap(({ reply }) => [
      reply.text,
      ...Object.entries(reply.answers).map(([id, answer]) =>
        "typed" in answer
          ? answer.typed
          : pickedLabels(
              questions.find((question) => question.id === id),
              answer.picked,
            ),
      ),
      ...reply.comments.map(({ text }) => text),
      ...reply.files.map(({ name }) => name),
      reply.action?.label,
    ])
    .filter(Boolean)
    .join(" ");
  return [EARLIER_ANSWER_DUE, quoted(truncate(onOneLine(words), QUOTE_MAX_CHARS))];
};

export const waitingReplyNotice = (
  reply: MailReplyMessageInput["waitingReply"],
  timeZone?: string,
) =>
  reply === undefined
    ? []
    : [
        `Your reply ${named(reply.body)} is waiting for ${onTheirClock(reply.deliverAt, timeZone)}. Any new reply replaces it.`,
      ];

const openingOf = ({
  writtenBy,
  title,
  mailId,
  message,
  timeZone,
  takesNoAnswer = null,
}: MailReplyMessageInput) => {
  const mail = `${named(title)} (${mailId})`;
  switch (writtenBy) {
    case "agent":
      if (takesNoAnswer !== null) {
        const isReturned = takesNoAnswer === "returned";
        return [
          `The user wrote to you in your mail ${mail}, which ${isReturned ? "the policy agent had returned" : "had been withdrawn"}.`,
          `Go on by the user's words here${isReturned ? ": they come before the ones the policy agent quoted" : ""}. That mail takes no answer, and what you say in this thread doesn't reach it. Only if their words leave something open, send a new mail with \`t3_mail_send\` that asks for that. Otherwise send none, not even to say that it's done.`,
        ];
      }
      if (message.kind !== undefined && message.bundle === undefined) {
        const { kind } = message;
        const guidance =
          kind.is === "chat"
            ? "Answer open questions or concerns on this topic in this mail with `t3_mail`, action `reply`, even if you answered in this thread. Keep to this topic: a side question on another topic gets its own mail with `t3_mail_send`. When nothing is left for them on this topic (a go-ahead, a note, a question they settled themselves, long work, or only another topic), close this mail with `t3_mail`, action `done`, now or later; not when you're about to reply or can answer on this topic now. A later `reply` brings it back. Do what they clearly decided, their picks count. The rest is still open: don't act on it. No receipt or progress update."
            : `Do what they asked first. ${whenToReply(timeZone)}`;
        return [`The user wrote in your mail ${mail}.`, `${replyKindLine(kind)} ${guidance}`];
      }
      return [
        `The user answered your mail ${mail}.`,
        `Do what they asked first. ${whenToReply(timeZone)}`,
      ];
    case "t3":
      return [
        `The user answered a mail from T3 Code about this thread, ${mail}.`,
        "T3 Code wrote that mail, not you, so don't answer it with `t3_mail`.",
      ];
    case "policy_agent":
      return [
        `The user answered the question you put to them in the mail ${mail}.`,
        "Another thread sent that mail and doesn't get this answer. It can't be answered with `t3_mail`.",
      ];
  }
};

export const mailReplyMessage = (input: MailReplyMessageInput): MailReplyMessage => {
  const { earlier, message, attached, takesNoAnswer = null } = input;
  const { bundle, reply } = message;
  const stillOpen = mailOpenAsks([...earlier, message]).questions;
  const questions = agentMessages(earlier).flatMap((said) => said.questions ?? []);
  const clicked = clickedAction(earlier, reply);

  const quoteChars = Math.min(
    QUOTE_MAX_CHARS,
    Math.floor(ALL_QUOTES_MAX_CHARS / Math.max(reply.comments.length, 1)),
  );
  const remarks = reply.comments.map((comment) => ({
    comment,
    remark: remarkOf(input, comment, quoteChars),
  }));
  const attachments = reply.files.flatMap(({ name }) => attached.get(name) ?? []);
  const attachmentRecords = attachments.map(attachmentRecord);
  const lost = reply.files.filter(({ name }) => !attached.has(name));

  const answers = Object.entries(reply.answers).map(([id, answer]) =>
    answerLine(
      questions.find((question) => question.id === id),
      id,
      answer,
    ),
  );
  const open = stillOpen
    .slice(0, OPEN_QUESTIONS_SHOWN)
    .map(({ question }) => `- ${named(question)}`);
  const comments = remarks.map(({ comment, remark }) =>
    remark === null
      ? `- On something in message ${comment.seq} that isn't there any more:\n${quoted(comment.text)}`
      : `- ${formatComposerContextReference(remark.record)}: on ${remark.about}`,
  );

  const fromT3 = [
    openingOf(input).join("\n"),
    ...earlierQuestion(input, questions),
    ...(takesNoAnswer === null ? waitingReplyNotice(input.waitingReply, input.timeZone) : []),
    ...(bundle === undefined
      ? []
      : [`This reply went to ${bundle.mails} mails at once. Yours is row ${bundle.row}.`]),
    ...(clicked?.says === undefined
      ? []
      : [`They clicked ${named(clicked.label)}, which says:\n${quoted(inert(clicked.says))}`]),
    ...(reply.action !== undefined && clicked === undefined
      ? [`They clicked ${named(reply.action.label)}, which the mail doesn't offer any more.`]
      : []),
    ...section("Their answers:", answers),
    ...section(takesNoAnswer === null ? "Not answered yet:" : "That mail had asked:", [
      ...open,
      ...(stillOpen.length > open.length ? [`- and ${stillOpen.length - open.length} more`] : []),
    ]),
    ...section("Their comments:", comments),
    ...section("Files they added:", [
      ...attachmentRecords.map((record) => `- ${formatComposerContextReference(record)}`),
      ...lost.map(({ name }) => `- ${named(name)}: it couldn't be attached`),
    ]),
  ];

  const typed = [onOneLine(clicked?.label ?? ""), reply.text.trim()].filter(Boolean).join("\n\n");
  return {
    text: [...fromT3, ...(typed === "" ? [] : [THEY_SAY, typed])].join("\n\n"),
    typedLength: typed.length,
    records: [
      ...attachmentRecords,
      ...remarks.flatMap(({ remark }) => (remark === null ? [] : [remark.record])),
    ],
  };
};
