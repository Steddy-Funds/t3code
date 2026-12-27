import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  isPolicyAgentQuestion,
  mailOptionDescription,
  mailOptionValue,
} from "@t3tools/client-runtime/state/mailQuestions";
import {
  isMailReplyEmpty,
  isUsersTurn,
  type MailMessages,
  newestAgentSeq,
  openMailReply,
} from "@t3tools/client-runtime/state/mailReply";
import {
  type ComposerAction,
  type EnvironmentId,
  type MailAnswer,
  type MailDetail,
  type MailId,
  mailIsMoney,
  mailNeedsAttention,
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
  mailNeedsAttention(mail) && !mailIsMoney(mail) && mail.origin.claimed.origin !== "t3"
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

export interface RememberedMailBundle {
  readonly routeMailId: MailId;
  readonly targetMailId: MailId;
  readonly bundleId: string;
}

export type MailRouteTarget =
  | {
      readonly kind: "bundle";
      readonly bundle: OpenMailBundleSummary;
      readonly mailId: MailId;
    }
  | {
      readonly kind: "mail";
      readonly mailId: MailId;
    };

export function resolveMailRouteTarget(
  queue: ReadonlyArray<MailSummary>,
  mailId: MailId,
  remembered: RememberedMailBundle | null = null,
): {
  readonly target: MailRouteTarget;
  readonly nextRemembered: RememberedMailBundle | null;
} {
  const opened = openBundleForMail(queue, mailId);
  if (opened !== null) {
    return {
      target: { kind: "bundle", bundle: opened, mailId },
      nextRemembered: { routeMailId: mailId, targetMailId: mailId, bundleId: opened.id },
    };
  }
  const shownBundleId =
    remembered?.routeMailId === mailId || remembered?.targetMailId === mailId
      ? remembered.bundleId
      : null;
  const stillOpen =
    shownBundleId === null ? undefined : queue.find((mail) => bundleIdOf(mail) === shownBundleId);
  if (shownBundleId === null || stillOpen === undefined || stillOpen.id === mailId) {
    return { target: { kind: "mail", mailId }, nextRemembered: null };
  }
  const bundle = openBundleForMail(queue, stillOpen.id);
  const target: MailRouteTarget =
    bundle === null
      ? { kind: "mail", mailId: stillOpen.id }
      : { kind: "bundle", bundle, mailId: bundle.leadMailId };
  return {
    target,
    nextRemembered: {
      routeMailId: mailId,
      targetMailId: target.mailId,
      bundleId: shownBundleId,
    },
  };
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
    !isPolicyAgentQuestion(question) &&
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

const optionIsWord = (option: OpenMailQuestion["options"][number], word: "yes" | "no"): boolean =>
  option.label.trim().toLowerCase() === word;

export const bundleVoiceOwnerKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify(["mail-bundle-reply", environmentId, bundleId]);

export function findYesOptionValue(question: OpenMailQuestion): string | null {
  if (
    isPolicyAgentQuestion(question) ||
    question.multiSelect === true ||
    question.allowCustomAnswer === true ||
    question.options.length !== 2
  ) {
    return null;
  }
  const [first, second] = question.options as [
    OpenMailQuestion["options"][number],
    OpenMailQuestion["options"][number],
  ];
  const firstYes = optionIsWord(first, "yes") && !optionIsWord(first, "no");
  const firstNo = optionIsWord(first, "no") && !optionIsWord(first, "yes");
  const secondYes = optionIsWord(second, "yes") && !optionIsWord(second, "no");
  const secondNo = optionIsWord(second, "no") && !optionIsWord(second, "yes");
  if (firstYes && secondNo) return mailOptionValue(first);
  if (secondYes && firstNo) return mailOptionValue(second);
  return null;
}

export interface BundleRowSnapshot {
  readonly mailId: MailId;
  readonly seen: number;
  readonly usersTurn: boolean;
  readonly questionSignature: string;
}

export interface BundleSendSnapshot {
  readonly rows: ReadonlyArray<BundleRowSnapshot>;
}

export type BundleSnapshotDrift =
  | { readonly kind: "joined"; readonly mailId: MailId; readonly title: string }
  | { readonly kind: "left"; readonly mailId: MailId }
  | { readonly kind: "moved_on"; readonly mailId: MailId; readonly newest: number }
  | { readonly kind: "changed"; readonly mailId: MailId; readonly title: string };

export interface BundleCurrentRowLike {
  readonly summary: Pick<MailSummary, "id" | "title">;
  readonly detail: MailDetail | null;
  readonly seen: number;
  readonly usersTurn: boolean;
  readonly openQuestions: ReadonlyArray<OpenMailQuestion>;
}

const questionSignatureOf = (questions: ReadonlyArray<OpenMailQuestion>): string =>
  JSON.stringify(
    questions.map(({ id, question, askedBy, multiSelect, allowCustomAnswer, options }) => [
      id,
      question,
      askedBy ?? "agent",
      multiSelect ?? false,
      allowCustomAnswer ?? false,
      options.map((option) => [option.label, mailOptionValue(option)]),
    ]),
  );

export function captureBundleSendSnapshot(
  rows: ReadonlyArray<BundleCurrentRowLike>,
): BundleSendSnapshot {
  return {
    rows: rows.map((row) => ({
      mailId: row.summary.id,
      seen: row.seen,
      usersTurn: row.usersTurn,
      questionSignature: questionSignatureOf(row.openQuestions),
    })),
  };
}

export function bundleSnapshotDrift(
  snapshot: BundleSendSnapshot,
  currentRows: ReadonlyArray<BundleCurrentRowLike>,
): BundleSnapshotDrift | null {
  const snapById = new Map(snapshot.rows.map((row) => [row.mailId, row] as const));
  for (const row of currentRows) {
    if (!snapById.has(row.summary.id)) {
      return {
        kind: "joined",
        mailId: row.summary.id,
        title: row.detail?.title ?? row.summary.title,
      };
    }
  }
  const currentById = new Map(currentRows.map((row) => [row.summary.id, row] as const));
  for (const snap of snapshot.rows) {
    const current = currentById.get(snap.mailId);
    if (current === undefined) {
      return { kind: "left", mailId: snap.mailId };
    }
    const newest =
      current.detail === null
        ? current.seen
        : Math.max(current.seen, newestAgentSeq(current.detail.messages));
    if (newest > snap.seen) {
      return { kind: "moved_on", mailId: snap.mailId, newest };
    }
    if (
      current.usersTurn !== snap.usersTurn ||
      questionSignatureOf(current.openQuestions) !== snap.questionSignature
    ) {
      return {
        kind: "changed",
        mailId: snap.mailId,
        title: current.detail?.title ?? current.summary.title,
      };
    }
  }
  return null;
}

export interface BundleRowReplySource {
  readonly mail: MailDetail;
  readonly shownMessages: MailMessages;
  readonly lastSeen: number;
  readonly draft: MailReply;
  readonly action?: MailReply["action"] | undefined;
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

export function draftCarriesSharedText(text: string, shared: string): boolean {
  return shared === "" || text === shared || text.endsWith(`\n\n${shared}`);
}

export function stripSharedSuffix(text: string, shared: string): string {
  if (shared === "") return text;
  if (text === shared) return "";
  const suffix = `\n\n${shared}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

export function splitBundleDraftTexts(texts: ReadonlyArray<string>): {
  readonly shared: string;
  readonly notes: ReadonlyArray<string>;
} {
  if (texts.length === 0) return { shared: "", notes: [] };
  const first = texts[0]!;
  if (texts.every((text) => text === first)) {
    return { shared: first, notes: texts.map(() => "") };
  }
  let shortest = first;
  for (const text of texts) {
    if (text.length < shortest.length) shortest = text;
  }
  if (shortest === "") return { shared: "", notes: [...texts] };
  const starts: Array<number> = [0];
  for (let index = 0; index + 1 < shortest.length; index += 1) {
    if (shortest[index] === "\n" && shortest[index + 1] === "\n") {
      starts.push(index + 2);
    }
  }
  for (const start of starts) {
    const candidate = shortest.slice(start);
    if (candidate === "") continue;
    const suffix = `\n\n${candidate}`;
    if (texts.every((text) => text === candidate || text.endsWith(suffix))) {
      return {
        shared: candidate,
        notes: texts.map((text) => (text === candidate ? "" : text.slice(0, -suffix.length))),
      };
    }
  }
  return { shared: "", notes: [...texts] };
}

export function bundleYesAllPlan(
  rows: ReadonlyArray<BundleRowReplySource>,
): BundleYesAllPlan | null {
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
    if (!rowHasQuestion && isMailReplyEmpty(cleaned) && row.action === undefined) {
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

export function offeredBundleRowActions(
  mail: Pick<MailDetail, "status">,
  messages: MailMessages,
  openQuestions: ReadonlyArray<OpenMailQuestion>,
): ReadonlyArray<ComposerAction> {
  if (!isUsersTurn(mail)) return [];
  if (openQuestions.some((question) => !isPolicyAgentQuestion(question))) return [];
  return mailOpenAsks(messages).actions;
}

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
    const offeredActions = offeredBundleRowActions(row.mail, row.shownMessages, row.openQuestions);
    const action =
      row.action !== undefined &&
      offeredActions.some(({ id, label }) => id === row.action?.id && label === row.action.label)
        ? row.action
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
