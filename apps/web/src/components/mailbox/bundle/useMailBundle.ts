import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { filesWithoutMarkedCopies } from "@t3tools/client-runtime/mail-pins";
import { mailAgentName } from "@t3tools/client-runtime/state/mailbox";
import {
  EMPTY_MAIL_REPLY,
  isMailReplyEmpty,
  isUsersTurn,
  mailDraftReply,
  type MailMessages,
  mailTakesDone,
  newestAgentSeq,
  nextShownSeq,
  openMailReply,
  shownMailMessages,
  waitingAgentMessages,
  withMailAnswer,
} from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  MAIL_REPLY_MAX_FILES,
  type MailAnswer,
  type MailComment,
  type MailCommentTarget,
  type MailDetail,
  type MailFile,
  type MailId,
  mailOpenAsks,
  type MailReply,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { useContext, useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { mailboxEnvironment } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import {
  changeMailDraft,
  resumeMailDraft,
  useLocalMailDrafts,
} from "../mailDraft";
import { MAIL_SURFACE } from "../mailSend";
import { mailKey } from "../mailStorage";
import {
  addMailFiles,
  type MailUpload,
  stopMailUpload,
  useMailUploadsByMail,
} from "../mailUploads";
import { useMailboxAway } from "../useMailboxAway";
import {
  buildBundleReplyEntries,
  type BundleRowReplySource,
  bundleYesAllPlan,
  type BundleYesAllPlan,
  initialBundleComposerText,
  type OpenMailBundleSummary,
  withRowComment,
} from "./mailBundle.logic";
import {
  type BundleSendResult,
  finishMailBundle,
  isBundleSending,
  sendMailBundleReply,
  useBundleUndoRevision,
  useIsBundleSending,
} from "./mailBundleSend";

export interface BundleRowState {
  readonly index: number;
  readonly summary: OpenMailBundleSummary["mails"][number];
  readonly agent: string;
  readonly detail: MailDetail | null;
  readonly isLoading: boolean;
  readonly hasError: boolean;
  readonly shownMessages: MailMessages;
  readonly waitingCount: number;
  readonly seen: number;
  readonly openQuestions: ReadonlyArray<OpenMailQuestion>;
  readonly draft: MailReply;
  readonly uploads: ReadonlyArray<MailUpload>;
  readonly usersTurn: boolean;
}

export interface BundleCommentEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly mailTitle: string;
  readonly messages: MailMessages;
  readonly comment: MailComment;
}

export interface BundleFileEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly file: MailFile;
}

export interface BundleUploadEntry {
  readonly mailId: MailId;
  readonly rowIndex: number;
  readonly agent: string;
  readonly upload: MailUpload;
}

export interface BundleBlocker {
  readonly kind: "moved_on" | "refused" | "empty_row";
  readonly mailId: MailId | null;
  readonly rowIndex: number | null;
  readonly title: string;
  readonly description: string;
}

export interface BundleRowBridge {
  readonly settleBeforeSend: () => boolean;
  readonly hasPendingComment: () => boolean;
  readonly openTextComment: (commentId: string) => void;
  readonly openPicturePin: (seq: number, file: string, commentId: string) => void;
}

const EMPTY_MAILS_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof mailboxEnvironment.mail>>>
>([]).pipe(Atom.withLabel("web-mailbox:bundle-mails:empty"));

const bundleMailsAtom = Atom.family((key: string) => {
  const [environmentId, mailIds] = JSON.parse(key) as [EnvironmentId, ReadonlyArray<MailId>];
  const atoms = mailIds.map((mailId) =>
    mailboxEnvironment.mail({ environmentId, input: { mailId } }),
  );
  return Atom.make((get) => atoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web-mailbox:bundle-mails:${key}`),
  );
});

export type MailBundleControl = ReturnType<typeof useMailBundle>;

export function useMailBundle(
  environmentId: EnvironmentId,
  bundle: OpenMailBundleSummary,
  { onSent }: { readonly onSent: () => void },
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const mailIds = bundle.mails.map(({ id }) => id);
  const mailIdsKey = JSON.stringify([environmentId, mailIds]);
  const detailResults = useAtomValue(
    mailIds.length === 0 ? EMPTY_MAILS_ATOM : bundleMailsAtom(mailIdsKey),
  );
  const localDrafts = useLocalMailDrafts();
  const uploadsByMail = useMailUploadsByMail();
  const sending = useIsBundleSending(environmentId, bundle.id);
  const undoRevision = useBundleUndoRevision(environmentId, bundle.id);
  const canReply = useAtomValue(mailboxEnvironment.reply.permissionAtom(environmentId));
  const awayReason = useMailboxAway()?.says ?? null;

  const [shownSeqByMail, setShownSeqByMail] = useState<Readonly<Record<string, number>>>({});
  const [composerText, setComposerTextState] = useState("");
  const [hydratedForRevision, setHydratedForRevision] = useState<number | null>(null);
  const [blocker, setBlocker] = useState<BundleBlocker | null>(null);
  const [expandedMailIds, setExpandedMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [commentingMailIds, setCommentingMailIds] = useState<ReadonlySet<MailId>>(() => new Set());
  const [commentQuestionByMail, setCommentQuestionByMail] = useState<
    Readonly<Record<string, string | undefined>>
  >({});
  const [pendingRowComment, setPendingRowComment] = useState<{
    readonly mailId: MailId;
    readonly comment: MailComment;
  } | null>(null);
  const [hasPendingRowComment, setHasPendingRowComment] = useState(false);
  const rowBridgesRef = useRef<Map<MailId, BundleRowBridge>>(new Map());

  const resumeAll = useStableCallback(() => {
    for (const mailId of mailIds) resumeMailDraft({ environmentId, mailId });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes locally stored per-mail drafts once the bundle opens or new mails join
  useEffect(resumeAll, [mailIdsKey, resumeAll]);

  useTellBundleMailsOpen(environmentId, mailIds, canReply);

  const details = bundle.mails.map((_, index) => {
    const result = detailResults[index];
    return result === undefined ? null : AsyncResult.getOrElse(result, () => null);
  });

  const allLoaded = details.every((detail) => detail !== null);

  if (allLoaded && hydratedForRevision !== undoRevision) {
    const initial = initialBundleComposerText(
      details.map((detail) =>
        mailDraftReply(localDrafts[mailKey({ environmentId, mailId: detail!.id })], detail!),
      ),
    );
    setHydratedForRevision(undoRevision);
    if (hydratedForRevision === null ? composerText === "" && initial !== "" : true) {
      setComposerTextState(initial);
    }
  }

  let seqUpdates: Record<string, number> | null = null;
  const rows: Array<BundleRowState> = bundle.mails.map((summary, index) => {
    const result = detailResults[index];
    const detail = details[index] ?? null;
    const key = mailKey({ environmentId, mailId: summary.id });
    const uploads = uploadsByMail[key] ?? [];
    const draft = detail === null ? EMPTY_MAIL_REPLY : mailDraftReply(localDrafts[key], detail);
    const hasError = result !== undefined && result._tag === "Failure" && !result.waiting;
    const isLoading = detail === null && !hasError;
    const agent = mailAgentName(summary.origin);

    if (detail === null) {
      return {
        index,
        summary,
        agent,
        detail: null,
        isLoading,
        hasError,
        shownMessages: [],
        waitingCount: 0,
        seen: 0,
        openQuestions: [],
        draft,
        uploads,
        usersTurn: true,
      };
    }

    const newest = newestAgentSeq(detail.messages);
    const knownSeq = shownSeqByMail[summary.id];
    const baseSeq = knownSeq ?? newest;
    const computedSeq = nextShownSeq(
      detail.messages,
      baseSeq,
      composerText.trim() === "" && isMailReplyEmpty(draft) && uploads.length === 0,
    );
    if (knownSeq === undefined || computedSeq !== knownSeq) {
      seqUpdates = { ...(seqUpdates ?? shownSeqByMail), [summary.id]: computedSeq };
    }

    const shownMessages = shownMailMessages(detail.messages, computedSeq);
    const waiting = waitingAgentMessages(detail.messages, computedSeq);
    const usersTurn = isUsersTurn(detail);
    const openQuestions = usersTurn ? mailOpenAsks(shownMessages).questions : [];
    const cleanedDraft = openMailReply(draft, openQuestions);
    return {
      index,
      summary,
      agent,
      detail,
      isLoading: false,
      hasError: false,
      shownMessages,
      waitingCount: waiting.length,
      seen: newestAgentSeq(shownMessages),
      openQuestions,
      draft: cleanedDraft,
      uploads,
      usersTurn,
    };
  });
  if (seqUpdates !== null) setShownSeqByMail(seqUpdates);

  const sources: ReadonlyArray<BundleRowReplySource> = allLoaded
    ? rows.map((row) => ({
        mail: row.detail!,
        shownMessages: row.shownMessages,
        lastSeen: row.seen,
        draft: row.draft,
        openQuestions: row.openQuestions,
      }))
    : [];

  const yesAllPlan: BundleYesAllPlan | null =
    allLoaded && canReply && rows.every((row) => row.usersTurn)
      ? bundleYesAllPlan(sources, composerText)
      : null;

  const comments: ReadonlyArray<BundleCommentEntry> = rows.flatMap((row) =>
    row.draft.comments
      .filter((comment) => comment.text.trim() !== "")
      .map((comment) => ({
        mailId: row.summary.id,
        rowIndex: row.index,
        agent: row.agent,
        mailTitle: row.detail?.title ?? row.summary.title,
        messages: row.shownMessages,
        comment,
      })),
  );

  const files: ReadonlyArray<BundleFileEntry> = rows.flatMap((row) =>
    filesWithoutMarkedCopies(row.draft).map((file) => ({
      mailId: row.summary.id,
      rowIndex: row.index,
      agent: row.agent,
      file,
    })),
  );

  const uploads: ReadonlyArray<BundleUploadEntry> = rows.flatMap((row) =>
    row.uploads.map((upload) => ({
      mailId: row.summary.id,
      rowIndex: row.index,
      agent: row.agent,
      upload,
    })),
  );

  const totalQuestions = rows.reduce((sum, row) => sum + row.openQuestions.length, 0);
  const answeredQuestions = rows.reduce(
    (sum, row) => sum + row.openQuestions.filter((q) => row.draft.answers[q.id] !== undefined).length,
    0,
  );
  const isAllEmpty =
    composerText.trim() === "" &&
    rows.every((row) => isMailReplyEmpty({ ...row.draft, text: "" })) &&
    uploads.length === 0;
  const takesDone =
    allLoaded &&
    isAllEmpty &&
    rows.length >= 2 &&
    rows.every(
      (row) =>
        row.detail !== null &&
        mailTakesDone({ status: row.detail.status, messages: row.shownMessages }),
    );

  const refreshMail = (mailId: MailId) => {
    registry.refresh(mailboxEnvironment.mail({ environmentId, input: { mailId } }));
  };

  const setComposerText = (text: string) => {
    setComposerTextState(text);
    if (blocker?.kind === "empty_row") setBlocker(null);
    for (const mailId of mailIds) {
      changeMailDraft({ environmentId, mailId }, (before) => ({ ...before, text }));
    }
  };

  const changeRowDraft = (mailId: MailId, update: (reply: MailReply) => MailReply): boolean => {
    if (isBundleSending(environmentId, bundle.id)) return false;
    changeMailDraft({ environmentId, mailId }, update);
    if (blocker !== null && (blocker.mailId === mailId || blocker.kind === "empty_row")) {
      setBlocker(null);
    }
    return true;
  };

  const setRowAnswer = (mailId: MailId, questionId: string, answer: MailAnswer | null) => {
    changeRowDraft(mailId, (before) => withMailAnswer(before, questionId, answer));
  };

  const setRowAction = (
    mailId: MailId,
    action: MailReply["action"] | undefined,
  ) => {
    changeRowDraft(mailId, ({ action: _prev, ...rest }) =>
      action === undefined ? rest : { ...rest, action },
    );
  };

  const setRowComment = (
    mailId: MailId,
    target: { readonly seq: number; readonly on: MailCommentTarget },
    text: string,
  ) => {
    changeRowDraft(mailId, (before) => withRowComment(before, target, text, randomUUID()));
  };

  const removeRowComments = (entries: ReadonlyArray<{ readonly mailId: MailId; readonly id: string }>) => {
    const byMail = new Map<MailId, Array<string>>();
    for (const { mailId, id } of entries) {
      const list = byMail.get(mailId);
      if (list === undefined) byMail.set(mailId, [id]);
      else list.push(id);
    }
    for (const [mailId, ids] of byMail) {
      changeRowDraft(mailId, (before) => ({
        ...before,
        comments: before.comments.filter(({ id }) => !ids.includes(id)),
      }));
    }
  };

  const putBackRowComments = (
    entries: ReadonlyArray<{ readonly mailId: MailId; readonly comment: MailComment }>,
  ): boolean => {
    if (isBundleSending(environmentId, bundle.id)) return false;
    const byMail = new Map<MailId, Array<MailComment>>();
    for (const { mailId, comment } of entries) {
      const list = byMail.get(mailId);
      if (list === undefined) byMail.set(mailId, [comment]);
      else list.push(comment);
    }
    for (const [mailId, restored] of byMail) {
      changeRowDraft(mailId, (before) => {
        const present = new Set(before.comments.map(({ id }) => id));
        return {
          ...before,
          comments: [...restored.filter(({ id }) => !present.has(id)), ...before.comments],
        };
      });
    }
    return true;
  };

  const addRowFiles = (mailId: MailId, picked: ReadonlyArray<File>) => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (!canReply || sending || picked.length === 0 || row?.detail === null || row === undefined) {
      return;
    }
    if (row.draft.files.length + row.uploads.length + picked.length > MAIL_REPLY_MAX_FILES) {
      toastManager.add({
        type: "error",
        title: gt`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one mail.`,
      });
      return;
    }
    addMailFiles({ environmentId, mailId }, row.detail.messages, picked, (file, error) =>
      toastManager.add({
        type: "error",
        title: gt`"${{ name: file.name }}" couldn't be attached`,
        description: errorDisplayMessage(error, m) ?? undefined,
      }),
    );
  };

  const removeRowFile = (mailId: MailId, fileName: string) => {
    changeRowDraft(mailId, (before) => ({
      ...before,
      files: before.files.filter(({ name }) => name !== fileName),
    }));
  };

  const stopRowUpload = (mailId: MailId, upload: MailUpload) => {
    stopMailUpload({ environmentId, mailId }, upload);
  };

  const toggleExpanded = (mailId: MailId) => {
    setExpandedMailIds((before) => {
      const next = new Set(before);
      if (next.has(mailId)) next.delete(mailId);
      else next.add(mailId);
      return next;
    });
  };

  const setExpanded = (mailId: MailId, open: boolean) => {
    setExpandedMailIds((before) => {
      if (before.has(mailId) === open) return before;
      const next = new Set(before);
      if (open) next.add(mailId);
      else next.delete(mailId);
      return next;
    });
  };

  const setCommenting = (mailId: MailId, open: boolean, questionId?: string) => {
    if (open && questionId !== undefined) {
      setCommentQuestionByMail((before) => ({ ...before, [mailId]: questionId }));
    }
    setCommentingMailIds((before) => {
      if (before.has(mailId) === open) return before;
      const next = new Set(before);
      if (open) next.add(mailId);
      else next.delete(mailId);
      return next;
    });
  };

  const syncPendingRowComment = () => {
    const anyPending = [...rowBridgesRef.current.values()].some((bridge) =>
      bridge.hasPendingComment(),
    );
    setHasPendingRowComment(anyPending);
  };

  const registerRowBridge = (mailId: MailId, bridge: BundleRowBridge | null) => {
    if (bridge === null) rowBridgesRef.current.delete(mailId);
    else rowBridgesRef.current.set(mailId, bridge);
    syncPendingRowComment();
  };

  const settleRowComments = (): boolean => {
    for (const bridge of rowBridgesRef.current.values()) {
      if (!bridge.settleBeforeSend()) return false;
    }
    return true;
  };

  const openRowComment = (mailId: MailId, comment: MailComment) => {
    document
      .querySelector(`[data-mail-bundle-item="${CSS.escape(mailId)}"]`)
      ?.scrollIntoView({ block: "center", inline: "nearest" });
    if (comment.on.what === "question") {
      setCommenting(mailId, true, comment.on.question);
      return;
    }
    if (comment.on.what === "text" && comment.on.start === 0 && comment.on.end === 0) {
      setCommenting(mailId, true);
      return;
    }
    const bridge = rowBridgesRef.current.get(mailId);
    if (bridge !== undefined) {
      if (comment.on.what === "picture") {
        bridge.openPicturePin(comment.seq, comment.on.file, comment.id);
      } else if (comment.on.what === "text") {
        bridge.openTextComment(comment.id);
      }
      return;
    }
    setExpanded(mailId, true);
    setPendingRowComment({ mailId, comment });
  };

  const consumePendingRowComment = (mailId: MailId): MailComment | null => {
    if (pendingRowComment?.mailId !== mailId) return null;
    const found = pendingRowComment.comment;
    setPendingRowComment(null);
    return found;
  };

  const showRowWaiting = (mailId: MailId) => {
    const row = rows.find(({ summary }) => summary.id === mailId);
    if (row?.detail === null || row === undefined) return;
    const newest = newestAgentSeq(row.detail.messages);
    setShownSeqByMail((before) => ({ ...before, [mailId]: Math.max(before[mailId] ?? 0, newest) }));
    setExpanded(mailId, true);
    if (blocker?.mailId === mailId) setBlocker(null);
  };

  const rowInfoOf = (mailId: MailId | null) =>
    mailId === null ? undefined : rows.find(({ summary }) => summary.id === mailId);

  const reportMovedOn = (mailId: MailId, newest: number) => {
    const row = rowInfoOf(mailId);
    setShownSeqByMail((before) => ({ ...before, [mailId]: Math.max(before[mailId] ?? 0, newest) }));
    setExpanded(mailId, true);
    refreshMail(mailId);
    const mailTitle = row?.detail?.title ?? row?.summary.title ?? "";
    const agent = row?.agent ?? "";
    const rowNumber = row === undefined ? null : row.index + 1;
    setBlocker({
      kind: "moved_on",
      mailId,
      rowIndex: row?.index ?? null,
      title:
        row === undefined
          ? gt`Nothing was sent: a mail in this bundle has a new message`
          : gt`${{ agent }} wrote in "${{ mail: mailTitle }}"`,
      description:
        rowNumber === null
          ? gt`Nothing was sent. Read the new message, then send again.`
          : gt`Nothing was sent. Read the new message on row ${{ row: rowNumber }}, then send again.`,
    });
  };

  const settle = (result: BundleSendResult) => {
    if (result.state === "sent") {
      setBlocker(null);
      onSent();
      return;
    }
    if (result.state === "moved_on") {
      reportMovedOn(result.mailId, result.newest);
      return;
    }
    if (result.state === "unclear") {
      toastManager.add({
        type: "warning",
        title: gt`Lost the connection while sending`,
        description:
          result.what === "done"
            ? gt`These mails may be closed already.`
            : gt`Your reply may have gone already. If it's still in the composer, send it again: it won't go twice.`,
      });
      return;
    }
    if (result.state === "refused") {
      const row = rowInfoOf(result.mailId);
      if (result.mailId !== null) refreshMail(result.mailId);
      const mailTitle = row?.detail?.title ?? row?.summary.title;
      setBlocker({
        kind: "refused",
        mailId: result.mailId,
        rowIndex: row?.index ?? null,
        title:
          mailTitle === undefined
            ? gt`Nothing was sent`
            : gt`Nothing was sent: "${{ mail: mailTitle }}"`,
        description: m(result.why),
      });
    }
  };

  const send = useStableCallback(async (text: string, mode: "normal" | "yes_all" = "normal") => {
    if (!canReply || awayReason !== null || uploads.length > 0 || !allLoaded) return;
    if (!settleRowComments()) return;
    const plan = mode === "yes_all" ? bundleYesAllPlan(sources, text) : null;
    if (mode === "yes_all" && plan === null) return;

    const stale = rows.find(
      (row) => row.detail !== null && row.seen < newestAgentSeq(row.detail.messages),
    );
    if (stale?.detail !== null && stale !== undefined) {
      reportMovedOn(stale.summary.id, newestAgentSeq(stale.detail.messages));
      return;
    }

    const built = buildBundleReplyEntries(sources, text, plan?.answersByMailId);
    if (!built.ok) {
      const row = rows[built.rowIndex];
      const mailTitle = row?.detail?.title ?? row?.summary.title ?? "";
      setBlocker({
        kind: built.reason === "empty_row" ? "empty_row" : "refused",
        mailId: built.mailId,
        rowIndex: built.rowIndex,
        title:
          built.reason === "empty_row"
            ? gt`Row ${{ row: built.rowIndex + 1 }} ("${{ mail: mailTitle }}") has nothing to send`
            : gt`Nothing was sent: "${{ mail: mailTitle }}"`,
        description:
          built.reason === "empty_row"
            ? gt`Answer this row or add a note in the composer, then send again.`
            : gt`Check your answer on row ${{ row: built.rowIndex + 1 }} and try again.`,
      });
      return;
    }

    setBlocker(null);
    const chipLabel =
      plan === null
        ? text.trim() || null
        : plan.mode === "all"
          ? gt`Yes to all ${{ count: plan.count }}`
          : gt`Yes to remaining ${{ count: plan.count }}`;
    settle(
      await sendMailBundleReply({
        environmentId,
        bundleId: bundle.id,
        title: bundle.title,
        entries: built.entries,
        label: chipLabel,
      }),
    );
  });

  const finish = useStableCallback(async () => {
    if (!canReply || awayReason !== null || !takesDone) return;
    const stale = rows.find(
      (row) => row.detail !== null && row.seen < newestAgentSeq(row.detail.messages),
    );
    if (stale?.detail !== null && stale !== undefined) {
      reportMovedOn(stale.summary.id, newestAgentSeq(stale.detail.messages));
      return;
    }
    setBlocker(null);
    settle(
      await finishMailBundle({
        environmentId,
        bundleId: bundle.id,
        title: bundle.title,
        mails: rows.map((row) => ({ mailId: row.summary.id, lastSeen: row.seen })),
      }),
    );
  });

  return {
    environmentId,
    bundle,
    rows,
    allLoaded,
    canReply,
    sending,
    awayReason,
    composerText,
    setComposerText,
    yesAllPlan,
    takesDone,
    isAllEmpty,
    totalQuestions,
    answeredQuestions,
    comments,
    files,
    uploads,
    blocker,
    dismissBlocker: () => setBlocker(null),
    expandedMailIds,
    toggleExpanded,
    setExpanded,
    commentingMailIds,
    commentQuestionByMail,
    setCommenting,
    hasPendingRowComment,
    pendingRowComment,
    registerRowBridge,
    syncPendingRowComment,
    settleRowComments,
    openRowComment,
    consumePendingRowComment,
    changeRowDraft,
    setRowAnswer,
    setRowAction,
    setRowComment,
    removeRowComments,
    putBackRowComments,
    addRowFiles,
    removeRowFile,
    stopRowUpload,
    showRowWaiting,
    refreshMail,
    send,
    finish,
  };
}

function useTellBundleMailsOpen(
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
  canTell: boolean,
) {
  const opened = useAtomCommand(mailboxEnvironment.opened, { reportFailure: false });
  const left = useAtomCommand(mailboxEnvironment.left, { reportFailure: false });
  const reportedRef = useRef<Set<MailId>>(new Set());
  const mailIdsKey = JSON.stringify(mailIds);

  const sendOpened = useStableCallback(() => {
    if (!canTell) return;
    for (const mailId of mailIds) {
      if (reportedRef.current.has(mailId)) continue;
      reportedRef.current.add(mailId);
      void opened({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
    }
  });

  const sendLeftAll = useStableCallback(() => {
    for (const mailId of reportedRef.current) {
      void left({ environmentId, input: { mailId, surface: MAIL_SURFACE } });
    }
    reportedRef.current.clear();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the mailbox when each mail in the open bundle is opened
  useEffect(sendOpened, [canTell, mailIdsKey, sendOpened]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the mailbox when the user leaves the bundle or hides the page
  useEffect(() => {
    if (!canTell) return;
    window.addEventListener("pagehide", sendLeftAll);
    return () => {
      window.removeEventListener("pagehide", sendLeftAll);
      sendLeftAll();
    };
  }, [canTell, sendLeftAll]);
}
