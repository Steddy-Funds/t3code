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

export const isUsersTurn = ({ status }: Pick<MailDetail, "status">): boolean =>
  status.state === "open" || status.state === "incoming" || status.state === "delayed";

export function mailTakesDone({
  status,
  messages,
}: Pick<MailDetail, "status"> & { readonly messages: MailMessages }): boolean {
  if (status.state !== "open") return false;
  const { questions, actions } = mailOpenAsks(messages);
  return questions.length === 0 && (actions.length === 0 || messages.some(isUserMessage));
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

function mailReplyAfterUndo(undone: MailReply, newer: MailReply): MailReply {
  const { action: _, ...back } = undone;
  const commentIds = new Set(back.comments.map(({ id }) => id));
  return {
    text: [back.text, newer.text].filter((text) => text.trim() !== "").join("\n\n"),
    answers: { ...back.answers, ...newer.answers },
    comments: [...back.comments, ...newer.comments.filter(({ id }) => !commentIds.has(id))],
    files: bothFiles(back.files, newer.files),
  };
}

export interface LocalMailDraft {
  readonly reply: MailReply;
  readonly newest: number;
  readonly unsaved: boolean;
  readonly saved: ReadonlyArray<MailReply>;
  readonly sent?: { readonly messageId: MailMessageId; readonly draftSavedAt: string | null };
}

type MailWithDraft = Pick<MailDetail, "draft"> & { readonly messages: MailMessages };

const savedAtOf = (draft: MailDetail["draft"]): string | null => draft?.savedAt ?? null;

const wasSent = ({ reply, newest }: LocalMailDraft, messages: MailMessages): boolean =>
  messages
    .filter(isUserMessage)
    .some((message) => message.seq > newest && message.reply.text.trim() === reply.text.trim());

export function localMailDraftStands(
  local: LocalMailDraft,
  { draft, messages }: MailWithDraft,
): boolean {
  if (local.unsaved) return isMailReplyEmpty(local.reply) || !wasSent(local, messages);
  if (local.sent !== undefined) {
    const { messageId, draftSavedAt } = local.sent;
    return !messages.some(({ id }) => id === messageId) && draftSavedAt === savedAtOf(draft);
  }
  if (messages.some((message) => isUserMessage(message) && message.seq > local.newest))
    return false;
  return draft === null || local.saved.some((saved) => Equal.equals(saved, draft.reply));
}

export const mailDraftReply = (
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
): MailReply =>
  local !== undefined && (mail === null || localMailDraftStands(local, mail))
    ? local.reply
    : (mail?.draft?.reply ?? EMPTY_MAIL_REPLY);

export function editedMailDraft(
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
  change: (reply: MailReply) => MailReply,
): LocalMailDraft {
  const stands = local !== undefined && (mail === null || localMailDraftStands(local, mail));
  const known = mail?.draft ? [mail.draft.reply] : [];
  return {
    reply: change(mailDraftReply(local, mail)),
    newest: Math.max(stands ? local.newest : 0, newestMailSeq(mail?.messages ?? [])),
    unsaved: true,
    saved: stands ? local.saved : known,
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

export const sentMailDraft = (mail: MailWithDraft, messageId: MailMessageId): LocalMailDraft => ({
  reply: EMPTY_MAIL_REPLY,
  newest: newestMailSeq(mail.messages) + 1,
  unsaved: false,
  saved: mail.draft ? [mail.draft.reply] : [],
  sent: { messageId, draftSavedAt: savedAtOf(mail.draft) },
});

export function undoneMailDraft(
  local: LocalMailDraft | undefined,
  mail: MailWithDraft | null,
  undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
): LocalMailDraft {
  return {
    reply: mailReplyAfterUndo(undone.reply, mailDraftReply(local, mail)),
    newest:
      mail === null
        ? (local?.newest ?? 1)
        : newestMailSeq(mail.messages.filter(({ id }) => id !== undone.messageId)),
    unsaved: true,
    saved: mail?.draft ? [mail.draft.reply] : [],
  };
}
