import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  mailOptionDescription,
  mailOptionValue,
} from "@t3tools/client-runtime/state/mailQuestions";
import {
  isMailReplyEmpty,
  type MailMessages,
  openMailReply,
} from "@t3tools/client-runtime/state/mailReply";
import {
  type MailAnswer,
  type MailDetail,
  type MailId,
  mailIsMoney,
  mailOpenAsks,
  type MailReply,
  mailReplyProblem,
  type MailSummary,
  type OpenMailQuestion,
} from "@t3tools/contracts";

export interface OpenMailBundleSummary {
  readonly id: string;
  readonly title: string;
  readonly message?: string;
  readonly queuedAt: string;
  readonly opened: boolean;
  readonly leadMailId: MailId;
  readonly mails: ReadonlyArray<MailSummary>;
  readonly senders: ReadonlyArray<string>;
  readonly isExternal: boolean;
}

export type MailQueueRow =
  | {
      readonly kind: "mail";
      readonly leadMailId: MailId;
      readonly queuedAt: string;
      readonly mail: MailSummary;
    }
  | {
      readonly kind: "bundle";
      readonly leadMailId: MailId;
      readonly queuedAt: string;
      readonly bundle: OpenMailBundleSummary;
    };

const ROW_OPTION_MAX_CHARS = 14;

const queueTimeOf = ({ queuedAt, sentAt }: MailSummary): string => queuedAt ?? sentAt;

const compareMembers = (left: MailSummary, right: MailSummary): number =>
  queueTimeOf(left).localeCompare(queueTimeOf(right)) ||
  left.sentAt.localeCompare(right.sentAt) ||
  left.id.localeCompare(right.id);

const compareNewestFirst = (left: MailSummary, right: MailSummary): number =>
  queueTimeOf(right).localeCompare(queueTimeOf(left)) ||
  right.revision - left.revision ||
  left.id.localeCompare(right.id);

const bundleIdOf = (mail: MailSummary): string | undefined =>
  mail.status.state === "open" && !mailIsMoney(mail) && mail.origin.claimed.origin !== "t3"
    ? mail.bundle?.id
    : undefined;

export function mailQueueRows(queue: ReadonlyArray<MailSummary>): ReadonlyArray<MailQueueRow> {
  const byBundle = new Map<string, Array<MailSummary>>();
  for (const mail of queue) {
    const bundleId = bundleIdOf(mail);
    if (bundleId === undefined) continue;
    const group = byBundle.get(bundleId);
    if (group === undefined) byBundle.set(bundleId, [mail]);
    else group.push(mail);
  }

  const emittedBundles = new Set<string>();
  const rows: Array<MailQueueRow> = [];

  for (const mail of queue) {
    const bundleId = bundleIdOf(mail);
    const members = bundleId === undefined ? undefined : byBundle.get(bundleId);
    if (bundleId === undefined || members === undefined || members.length < 2) {
      rows.push({ kind: "mail", leadMailId: mail.id, queuedAt: queueTimeOf(mail), mail });
      continue;
    }
    if (emittedBundles.has(bundleId)) continue;
    emittedBundles.add(bundleId);

    const ordered = [...members].sort(compareMembers);
    const newest = [...members].sort(compareNewestFirst)[0]!;
    const meta = newest.bundle!;
    const lead = ordered[0]!;
    const senders = [...new Set(ordered.map(({ origin }) => mailAgentName(origin)))];
    const bundle: OpenMailBundleSummary = {
      id: bundleId,
      title: meta.title,
      ...(meta.message === undefined ? {} : { message: meta.message }),
      queuedAt: queueTimeOf(newest),
      opened: ordered.every((each) => each.opened),
      leadMailId: lead.id,
      mails: ordered,
      senders,
      isExternal: ordered.every(({ origin }) => origin.claimed.origin === "external"),
    };
    rows.push({ kind: "bundle", leadMailId: lead.id, queuedAt: bundle.queuedAt, bundle });
  }

  return rows.sort((left, right) => right.queuedAt.localeCompare(left.queuedAt));
}

export function openBundleForMail(
  queue: ReadonlyArray<MailSummary>,
  mailId: MailId,
): OpenMailBundleSummary | null {
  for (const row of mailQueueRows(queue)) {
    if (row.kind === "bundle" && row.bundle.mails.some(({ id }) => id === mailId)) {
      return row.bundle;
    }
  }
  return null;
}

export function leadMailIdForOpenMail(
  queue: ReadonlyArray<MailSummary>,
  openMailId: string | null,
): string | null {
  if (openMailId === null) return null;
  const bundle = openBundleForMail(queue, openMailId as MailId);
  return bundle === null ? openMailId : bundle.leadMailId;
}

export function nextMailAfterBundle(
  queue: ReadonlyArray<MailSummary>,
  bundle: Pick<OpenMailBundleSummary, "id" | "queuedAt">,
): MailId | null {
  const others = mailQueueRows(queue).filter(
    (row) => row.kind !== "bundle" || row.bundle.id !== bundle.id,
  );
  const older = others.find((row) => row.queuedAt < bundle.queuedAt);
  return (older ?? others.at(-1))?.leadMailId ?? null;
}

export const isSingleInlineRowQuestion = (questions: ReadonlyArray<OpenMailQuestion>): boolean => {
  if (questions.length !== 1) return false;
  const question = questions[0]!;
  return (
    question.options.length === 2 &&
    question.multiSelect !== true &&
    question.allowCustomAnswer !== true &&
    question.options.every(
      (option) =>
        option.label.length <= ROW_OPTION_MAX_CHARS &&
        mailOptionDescription(option) === undefined &&
        !option.preview,
    )
  );
};

export function findYesOptionValue(question: OpenMailQuestion): string | null {
  if (question.multiSelect === true) return null;
  const match = question.options.find(
    (option) =>
      option.label.trim().toLowerCase() === "yes" || option.value?.trim().toLowerCase() === "yes",
  );
  return match === undefined ? null : mailOptionValue(match);
}

export interface BundleRowReplySource {
  readonly mail: MailDetail;
  readonly shownMessages: MailMessages;
  readonly lastSeen: number;
  readonly draft: MailReply;
  readonly openQuestions: ReadonlyArray<OpenMailQuestion>;
}

export interface BundleYesAllPlan {
  readonly mode: "all" | "remaining";
  readonly count: number;
  readonly answersByMailId: ReadonlyMap<MailId, MailReply["answers"]>;
}

export function composeBundleRowText(composerText: string, rowNote: string): string {
  if (composerText === "") return rowNote;
  if (rowNote === "") return composerText;
  return `${rowNote}\n\n${composerText}`;
}

function splitParagraphsFromRight(text: string): ReadonlyArray<string> {
  const parts: Array<string> = [];
  let end = text.length;
  while (end >= 2) {
    const index = text.lastIndexOf("\n\n", end - 2);
    if (index < 0) break;
    parts.push(text.slice(index + 2, end));
    end = index;
  }
  parts.push(text.slice(0, end));
  parts.reverse();
  return parts;
}

export function splitBundleDraftTexts(
  texts: ReadonlyArray<string>,
  pinnedShared?: string,
): {
  readonly shared: string;
  readonly notes: ReadonlyArray<string>;
} {
  if (texts.length === 0) return { shared: "", notes: [] };
  if (pinnedShared !== undefined) {
    if (pinnedShared === "") return { shared: "", notes: [...texts] };
    const suffix = `\n\n${pinnedShared}`;
    if (texts.every((text) => text === pinnedShared || text.endsWith(suffix))) {
      return {
        shared: pinnedShared,
        notes: texts.map((text) => (text === pinnedShared ? "" : text.slice(0, -suffix.length))),
      };
    }
  }
  const first = texts[0]!;
  if (texts.every((text) => text === first)) {
    return { shared: first, notes: texts.map(() => "") };
  }
  const split = texts.map(splitParagraphsFromRight);
  const minParts = Math.min(...split.map((parts) => parts.length));
  let common = 0;
  while (common < minParts) {
    const candidate = split[0]![split[0]!.length - 1 - common]!;
    if (split.every((parts) => parts[parts.length - 1 - common] === candidate)) {
      common += 1;
    } else {
      break;
    }
  }
  if (common === 0) return { shared: "", notes: [...texts] };
  const shared = split[0]!.slice(split[0]!.length - common).join("\n\n");
  if (shared === "") return { shared: "", notes: [...texts] };
  return {
    shared,
    notes: split.map((parts) => parts.slice(0, parts.length - common).join("\n\n")),
  };
}

export function bundleYesAllPlan(rows: ReadonlyArray<BundleRowReplySource>): BundleYesAllPlan | null {
  if (rows.length < 2) return null;
  let totalQuestions = 0;
  let unansweredCount = 0;
  let hasNonYesAnswer = false;
  const answersByMailId = new Map<MailId, MailReply["answers"]>();

  for (const row of rows) {
    const cleaned = openMailReply(row.draft, row.openQuestions);
    const additions: Record<string, MailAnswer> = {};
    let rowHasQuestion = false;
    for (const question of row.openQuestions) {
      rowHasQuestion = true;
      totalQuestions += 1;
      const yesValue = findYesOptionValue(question);
      if (yesValue === null) return null;
      const existing = cleaned.answers[question.id];
      if (existing === undefined) {
        unansweredCount += 1;
        additions[question.id] = { picked: [yesValue] };
      } else {
        const isYes =
          "picked" in existing && existing.picked.length === 1 && existing.picked[0] === yesValue;
        if (!isYes) hasNonYesAnswer = true;
      }
    }
    if (!rowHasQuestion && isMailReplyEmpty(cleaned)) {
      return null;
    }
    if (Object.keys(additions).length > 0) {
      answersByMailId.set(row.mail.id, additions);
    }
  }

  if (totalQuestions === 0 || unansweredCount === 0) return null;
  return {
    mode: hasNonYesAnswer ? "remaining" : "all",
    count: hasNonYesAnswer ? unansweredCount : totalQuestions,
    answersByMailId,
  };
}

export interface BuiltBundleReplyEntry {
  readonly mail: MailDetail;
  readonly lastSeen: number;
  readonly reply: MailReply;
}

export type BundleReplyBuildResult =
  | { readonly ok: true; readonly entries: ReadonlyArray<BuiltBundleReplyEntry> }
  | {
      readonly ok: false;
      readonly reason: "empty_row" | "invalid_row";
      readonly mailId: MailId;
      readonly rowIndex: number;
      readonly problem: string;
    };

export function buildBundleReplyEntries(
  rows: ReadonlyArray<BundleRowReplySource>,
  extraAnswersByMailId?: ReadonlyMap<MailId, MailReply["answers"]>,
): BundleReplyBuildResult {
  const entries: Array<BuiltBundleReplyEntry> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (
      row.mail.status.state !== "open" ||
      mailIsMoney(row.mail) ||
      row.mail.origin.claimed.origin === "t3"
    ) {
      return {
        ok: false,
        reason: "invalid_row",
        mailId: row.mail.id,
        rowIndex: index,
        problem: "this mail can only be answered on its own",
      };
    }
    const cleaned = openMailReply(row.draft, row.openQuestions);
    const extra = extraAnswersByMailId?.get(row.mail.id);
    const { actions } = mailOpenAsks(row.shownMessages);
    const action =
      cleaned.action !== undefined &&
      actions.some(({ id, label }) => id === cleaned.action?.id && label === cleaned.action.label)
        ? cleaned.action
        : undefined;
    const comments = cleaned.comments
      .map((comment) => ({ ...comment, text: comment.text.trim() }))
      .filter((comment) => comment.text !== "");
    const reply: MailReply = {
      text: cleaned.text,
      ...(action === undefined ? {} : { action }),
      answers: extra === undefined ? cleaned.answers : { ...cleaned.answers, ...extra },
      comments,
      files: cleaned.files,
    };
    if (isMailReplyEmpty(reply)) {
      return {
        ok: false,
        reason: "empty_row",
        mailId: row.mail.id,
        rowIndex: index,
        problem: "nothing to send for this row",
      };
    }
    const problem = mailReplyProblem(row.shownMessages, reply);
    if (problem !== null) {
      return {
        ok: false,
        reason: "invalid_row",
        mailId: row.mail.id,
        rowIndex: index,
        problem,
      };
    }
    entries.push({ mail: row.mail, lastSeen: row.lastSeen, reply });
  }
  return { ok: true, entries };
}

export function initialBundleComposerText(drafts: ReadonlyArray<MailReply>): string {
  return splitBundleDraftTexts(drafts.map(({ text }) => text)).shared;
}
