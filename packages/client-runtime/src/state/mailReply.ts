import {
  type ComposerAction,
  type MailAnswer,
  type MailCombinedAnswer,
  mailCombinedAnswers,
  type MailDetail,
  type MailFile,
  type MailMessageId,
  mailOpenAsks,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";

import { isMailWaiting } from "./mailbox.ts";

export type MailMessage = MailDetail["messages"][number];
export type MailMessages = ReadonlyArray<MailMessage>;
export type AgentMailMessage = Extract<MailMessage, { by: "agent" }>;
export type UserMailMessage = Extract<MailMessage, { by: "user" }>;

export const EMPTY_MAIL_REPLY: MailReply = { text: "", answers: {}, comments: [], files: [] };

export const isMailReplyEmpty = ({ text, action, answers, comments, files }: MailReply): boolean =>
  text.trim() === "" &&
  action === undefined &&
  Object.keys(answers).length === 0 &&
  comments.length === 0 &&
  files.length === 0;

const isAgentMessage = (message: MailMessage): message is AgentMailMessage =>
  message.by === "agent";

const isUserMessage = (message: MailMessage): message is UserMailMessage => message.by === "user";

export const newestMailSeq = (messages: MailMessages): number =>
  messages.reduce((newest, { seq }) => Math.max(newest, seq), 0);

export const newestAgentSeq = (messages: MailMessages): number =>
  newestMailSeq(messages.filter(isAgentMessage));

const newestSeenElsewhere = (messages: MailMessages): number =>
  messages.filter(isUserMessage).reduce((newest, { lastSeen }) => Math.max(newest, lastSeen), 0);

export const shownMailMessages = (messages: MailMessages, shownSeq: number): MailMessages =>
  messages.filter((message) => isUserMessage(message) || message.seq <= shownSeq);

export const waitingAgentMessages = (
  messages: MailMessages,
  shownSeq: number,
): ReadonlyArray<AgentMailMessage> =>
  messages.filter(isAgentMessage).filter(({ seq }) => seq > shownSeq);

export function nextShownSeq(
  messages: MailMessages,
  shownSeq: number,
  composerEmpty: boolean,
): number {
  const seen = Math.max(shownSeq, newestSeenElsewhere(messages));
  const firstWaiting = waitingAgentMessages(messages, seen)[0];
  if (firstWaiting === undefined || !composerEmpty) return seen;
  const before = messages.filter(({ seq }) => seq < firstWaiting.seq).at(-1);
  return before?.by === "user" ? newestAgentSeq(messages) : seen;
}

export function openMailReply(
  reply: MailReply,
  questions: ReadonlyArray<OpenMailQuestion>,
): MailReply {
  const open = new Set<string>(questions.map(({ id }) => id));
  const answers = Object.fromEntries(
    Object.entries(reply.answers).filter(
      ([id, answer]) => open.has(id) && ("picked" in answer || answer.typed.trim() !== ""),
    ),
  );
  return { ...reply, answers };
}

export type MailChip =
  | {
      readonly kind: "combined";
      readonly action: ComposerAction;
      readonly answers: MailReply["answers"];
    }
  | { readonly kind: "action"; readonly action: ComposerAction };

const combinedChip = (combined: MailCombinedAnswer, index: number): MailChip => ({
  kind: "combined",
  action: { id: `t3-combined:${index}`, label: combined.label },
  answers: mailCombinedAnswers(combined),
});

export function mailChips(messages: MailMessages): ReadonlyArray<MailChip> {
  const { combined, actions } = mailOpenAsks(messages);
  return [
    ...combined.map(combinedChip),
    ...actions.map((action): MailChip => ({ kind: "action", action })),
  ];
}

export const replyWithChip = (reply: MailReply, chip: MailChip): MailReply =>
  chip.kind === "combined"
    ? { ...reply, answers: { ...reply.answers, ...chip.answers } }
    : { ...reply, action: { id: chip.action.id, label: chip.action.label } };

export function withMailAnswer(
  reply: MailReply,
  questionId: string,
  answer: MailAnswer | null,
): MailReply {
  const { [questionId]: _, ...others } = reply.answers;
  return { ...reply, answers: answer === null ? others : { ...others, [questionId]: answer } };
}

export const isUsersTurn = (mail: Pick<MailDetail, "status">): boolean =>
  isMailWaiting(mail) || mail.status.state === "delayed";

export function mailTakesDone({
  status,
  messages,
}: Pick<MailDetail, "status"> & { readonly messages: MailMessages }): boolean {
  if (status.state !== "open" && status.state !== "delayed") return false;
  const { questions, actions } = mailOpenAsks(messages);
  const newestOffersActions = (messages.findLast(isAgentMessage)?.actions ?? []).length > 0;
  if (questions.length > 0 || newestOffersActions) return false;
  return actions.length === 0 || messages.some(isUserMessage);
}

export const mailFileNamesInUse = (messages: MailMessages, reply: MailReply): ReadonlySet<string> =>
  new Set(
    [...messages.filter(isUserMessage).map((message) => message.reply), reply].flatMap(
      ({ files }) => files.map(({ name }) => name),
    ),
  );

export function freeFileName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let count = 2;
  while (taken.has(`${stem}-${count}${extension}`)) count += 1;
  return `${stem}-${count}${extension}`;
}

const bothFiles = (
  first: ReadonlyArray<MailFile>,
  then: ReadonlyArray<MailFile>,
): ReadonlyArray<MailFile> => [
  ...first,
  ...then.filter(
    ({ name, sha256 }) => !first.some((file) => file.name === name && file.sha256 === sha256),
  ),
];

const withoutAction = ({ action: _, ...reply }: MailReply): MailReply => reply;

function bothReplies(first: MailReply, then: MailReply, text: string): MailReply {
  const commentIds = new Set(first.comments.map(({ id }) => id));
  return {
    text,
    answers: { ...first.answers, ...then.answers },
    comments: [...first.comments, ...then.comments.filter(({ id }) => !commentIds.has(id))],
    files: bothFiles(first.files, then.files),
  };
}

const inTwoParagraphs = (first: string, then: string): string =>
  [first, then].filter((text) => text.trim() !== "").join("\n\n");

const undoneInFront = (undone: MailReply, newer: MailReply): MailReply =>
  bothReplies(
    undone,
    newer,
    newer.text === undone.text || newer.text.startsWith(`${undone.text}\n`)
      ? newer.text
      : inTwoParagraphs(undone.text, newer.text),
  );

function bothVersions(theirs: MailReply, ours: MailReply): MailReply {
  const longer = [theirs.text, ours.text].find(
    (text) => text.startsWith(theirs.text) && text.startsWith(ours.text),
  );
  return bothReplies(theirs, ours, longer ?? inTwoParagraphs(theirs.text, ours.text));
}

export interface LocalMailDraft {
  readonly reply: MailReply;
  readonly newest: number;
  readonly unsaved: boolean;
  readonly basedOn: string | null;
  readonly saved: ReadonlyArray<MailReply>;
  readonly undone: ReadonlyArray<MailMessageId>;
  readonly restored?: true;
}

export type StoredMailDraft = Pick<LocalMailDraft, "reply" | "newest" | "basedOn">;

export const restoredMailDraft = (stored: StoredMailDraft): LocalMailDraft => ({
  ...stored,
  unsaved: true,
  saved: [],
  undone: [],
  restored: true,
});

type MailWithDraft = Pick<MailDetail, "draft"> & { readonly messages: MailMessages };

const savedAtOf = (draft: MailDetail["draft"]): string | null => draft?.savedAt ?? null;

const knowsDraft = ({ basedOn, saved }: LocalMailDraft, draft: MailDetail["draft"]): boolean =>
  draft === null ||
  draft.savedAt === basedOn ||
  saved.some((each) => Equal.equals(each, withoutAction(draft.reply)));

const wentWith = (sent: MailReply, draft: MailReply): boolean =>
  sent.text.trim() === draft.text.trim() &&
  Object.keys(draft.answers).every((id) => id in sent.answers) &&
  draft.comments.every(({ id }) => sent.comments.some((comment) => comment.id === id)) &&
  draft.files.every(({ name }) => sent.files.some((file) => file.name === name));

export function localMailDraftStands(
  local: LocalMailDraft,
  { draft, messages }: MailWithDraft,
): boolean {
  const sentSince = messages
    .filter(isUserMessage)
    .filter(({ id, seq }) => seq > local.newest && !local.undone.includes(id));
  return local.unsaved
    ? isMailReplyEmpty(local.reply) || !sentSince.some(({ reply }) => wentWith(reply, local.reply))
    : sentSince.length === 0 && knowsDraft(local, draft);
}

export function mailDraftReply(
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
): MailReply {
  const theirs = mail?.draft ? withoutAction(mail.draft.reply) : EMPTY_MAIL_REPLY;
  if (local === undefined || (mail !== null && !localMailDraftStands(local, mail))) return theirs;
  return local.restored && mail !== null && !knowsDraft(local, mail.draft)
    ? bothVersions(theirs, local.reply)
    : local.reply;
}

export function editedMailDraft(
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
  change: (reply: MailReply) => MailReply,
): LocalMailDraft {
  const kept =
    local !== undefined && (mail === null || localMailDraftStands(local, mail)) ? local : undefined;
  return {
    reply: change(mailDraftReply(local, mail)),
    newest: Math.max(kept?.newest ?? 0, newestMailSeq(mail?.messages ?? [])),
    unsaved: true,
    basedOn: mail === null ? (kept?.basedOn ?? null) : savedAtOf(mail.draft),
    saved: kept?.saved ?? [],
    undone: kept?.undone ?? [],
  };
}

const SAVES_REMEMBERED = 12;

export const savedMailDraft = (
  local: LocalMailDraft,
  saved: { readonly reply: MailReply; readonly newest: number },
): LocalMailDraft => ({
  ...local,
  newest: Math.max(local.newest, saved.newest),
  unsaved: local.reply !== saved.reply,
  saved: [...local.saved, saved.reply].slice(-SAVES_REMEMBERED),
});

export const sentMailDraft = (mail: MailWithDraft): LocalMailDraft => ({
  reply: EMPTY_MAIL_REPLY,
  newest: newestMailSeq(mail.messages) + 1,
  unsaved: false,
  basedOn: savedAtOf(mail.draft),
  saved: [],
  undone: [],
});

export function undoneMailDraft(
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
  { messageId, reply }: { readonly messageId: MailMessageId; readonly reply: MailReply },
): LocalMailDraft {
  const undone = withoutAction(reply);
  return {
    reply: undoneInFront(undone, mailDraftReply(local, mail)),
    newest:
      mail === null
        ? (local?.newest ?? 1)
        : newestMailSeq(mail.messages.filter(({ id }) => id !== messageId)),
    unsaved: true,
    basedOn: savedAtOf(mail?.draft ?? null),
    saved: [undone],
    undone: [...(local?.undone ?? []), messageId],
  };
}
